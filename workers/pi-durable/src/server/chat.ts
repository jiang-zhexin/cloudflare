import type { Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type ConversationId,
  type EnvTarget,
  type HarnessOptions,
  type ModelRef,
  type PromptInput,
  type Registry,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createCloudflarePiImages } from "@earendil-works/pi-durable/images/pi-images/cloudflare";

import { normalizeScopedModelType, type ScopedModelRef } from "../shared/protocol.ts";
import type { BuiltinToolSettingsMap } from "./builtin-tools.ts";
import {
  CODING_TOOLS_EXTENSION_NAME,
  ConversationEnvDoc,
  createProjectCodingToolsExtension,
  createProjectPowerShellToolExtension,
  isBuiltinSandboxEnvId,
  POWERSHELL_TOOL_EXTENSION_NAME,
  type ResolvedConversationEnv,
} from "./env-client.ts";
import { MCP_EXTENSION_PREFIX } from "./mcp.ts";
import { loadRemotePromptContext, type LockedEnvPromptContext } from "./remote-context.ts";
import {
  createScheduleRuntimeExtension,
  createScheduleWorkflowExtension,
  SCHEDULE_WORKFLOW_EXTENSION_NAME,
  type ScheduleBranchCreatedInfo,
} from "./schedule.ts";
import {
  buildPreamble,
  buildRulesSection,
  buildToolsSection,
  formatCwdSection,
  renderProjectContextSection,
  renderSkillsSection,
  type ConversationEnvContextStore,
  type PromptEnvKind,
} from "./system-prompt.ts";

export interface ProjectAgentSettings {
  readonly defaultModel?: ModelRef;
  readonly defaultThinkingLevel?: ModelThinkingLevel;
  /** When omitted or empty, all models from authorized providers are enabled. When non-empty, only listed models (matched by type ?? "chat", provider, modelId) are allowed. */
  readonly enabledModels?: readonly ScopedModelRef[];
  /** Per-project overrides for built-in tools; omitted tools inherit their catalog defaults. */
  readonly builtinTools?: BuiltinToolSettingsMap;
  /** Optional default project_env_grant.id pre-selected for newly created blank conversations. */
  readonly defaultEnvGrantId?: string;
}

/** Application-owned, platform-independent chat composition with durable codemode, coding tools, and dynamic MCP extensions. */
export function createChatHarnessOptions(options: {
  readonly models: Models;
  readonly sandbox: CodemodeSandboxBase;
  readonly registry?: Registry;
  readonly getSettings: () => ProjectAgentSettings;
  readonly resolveEnv: (target: EnvTarget, context: Context) => Promise<ExecutionEnv | undefined>;
  readonly getEnvMeta: (env: ExecutionEnv) => ResolvedConversationEnv | undefined;
  readonly envContextStore: ConversationEnvContextStore;
  readonly onScheduleBranchCreated?: (info: ScheduleBranchCreatedInfo) => void;
}): {
  readonly harnessOptions: HarnessOptions;
  readonly codingToolsExtension: ReturnType<typeof createProjectCodingToolsExtension>;
  readonly powershellToolExtension: ReturnType<typeof createProjectPowerShellToolExtension>;
  readonly scheduleRunnerTask: ReturnType<typeof createScheduleRuntimeExtension>["runnerTask"];
} {
  const inFlightEnvContext = new Map<ConversationId, Promise<LockedEnvPromptContext | undefined>>();

  const getBoundEnvGrantId = async (input: PromptInput, context: Context) => {
    const envDoc = await input.read.snapshot(ConversationEnvDoc, input.conversationId, context);
    return envDoc?.grantId;
  };

  const getBoundEnvKind = async (input: PromptInput, context: Context): Promise<PromptEnvKind> => {
    const grantId = await getBoundEnvGrantId(input, context);
    if (!grantId) return "none";
    return isBuiltinSandboxEnvId(grantId) ? "sandbox" : "remote";
  };

  const resolveLockedEnvContext = async (
    input: PromptInput,
    context: Context,
  ): Promise<LockedEnvPromptContext | undefined> => {
    const grantId = await getBoundEnvGrantId(input, context);
    if (!grantId) return undefined;

    // Temporarily skip context discovery to avoid booting the built-in sandbox during prompt assembly.
    // Built-in sandboxes may opt into context discovery in the future.
    if (isBuiltinSandboxEnvId(grantId)) {
      return input.env === undefined
        ? undefined
        : { cwd: input.env.cwd, contextFiles: [], skills: [] };
    }

    const existing = await options.envContextStore.get(input.conversationId);
    const env = input.env;
    if (env === undefined || existing?.cwd === env.cwd) {
      return existing;
    }

    const inflight = inFlightEnvContext.get(input.conversationId);
    if (inflight !== undefined) {
      return inflight;
    }

    const meta = options.getEnvMeta(env);
    if (meta === undefined) {
      return {
        cwd: env.cwd,
        contextFiles: [],
        skills: [],
      };
    }

    const loadPromise = (async (): Promise<LockedEnvPromptContext> => {
      const locked = await loadRemotePromptContext(env, meta.remoteInfo, context);
      await options.envContextStore.set(input.conversationId, locked);
      return locked;
    })().finally(() => {
      if (inFlightEnvContext.get(input.conversationId) === loadPromise) {
        inFlightEnvContext.delete(input.conversationId);
      }
    });

    inFlightEnvContext.set(input.conversationId, loadPromise);
    return loadPromise;
  };

  const chatExtension = defineExtension({
    name: "chat",
    sections: [
      section(
        "preamble",
        async (input, context) => buildPreamble(await getBoundEnvKind(input, context)),
        {
          tag: false,
        },
      ),
      section("tools", (input) => buildToolsSection(input.agent.tools), { tag: true }),
      section(
        "rules",
        async (input, context) => {
          const envKind = await getBoundEnvKind(input, context);
          const hasMcp = input.agent.extensions.some((ext) =>
            ext.name.startsWith(MCP_EXTENSION_PREFIX),
          );
          return buildRulesSection({
            declaredTools: input.agent.tools,
            envKind,
            hasMcp,
          });
        },
        { tag: true },
      ),
      section(
        "project_context",
        async (input, context) => {
          const locked = await resolveLockedEnvContext(input, context);
          return locked === undefined
            ? undefined
            : renderProjectContextSection(locked.contextFiles);
        },
        { tag: true },
      ),
      section(
        "skills",
        async (input, context) => {
          const locked = await resolveLockedEnvContext(input, context);
          if (locked === undefined) return undefined;
          return renderSkillsSection(locked.skills, {
            declaredTools: input.agent.tools,
            callableTools: input.agent.callable,
          });
        },
        { tag: true },
      ),
      section(
        "cwd",
        async (input, context) => {
          const locked = await resolveLockedEnvContext(input, context);
          return locked === undefined ? undefined : formatCwdSection(locked.cwd);
        },
        { tag: true },
      ),
    ],
  });

  const codemodeExtension = createCodemodeExtension({
    sandbox: options.sandbox,
  });
  const fitImagesExtension = createFitImagesExtension(createCloudflarePiImages());

  const codingToolsExtension = createProjectCodingToolsExtension();
  const powershellToolExtension = createProjectPowerShellToolExtension();
  const { extension: scheduleRuntimeExtension, runnerTask: scheduleRunnerTask } =
    createScheduleRuntimeExtension(
      options.sandbox,
      options.onScheduleBranchCreated === undefined
        ? undefined
        : { onBranchCreated: options.onScheduleBranchCreated },
    );
  const scheduleWorkflowExtension = createScheduleWorkflowExtension({
    sandbox: options.sandbox,
    runnerTask: scheduleRunnerTask,
  });

  const registry = options.registry ?? createRegistry();
  registry.install(chatExtension);
  registry.install(codemodeExtension);
  registry.install(fitImagesExtension);
  registry.install(codingToolsExtension);
  registry.install(powershellToolExtension);
  registry.install(scheduleRuntimeExtension);
  registry.install(scheduleWorkflowExtension);

  const harnessOptions: HarnessOptions = {
    models: options.models,
    registry,
    // Dynamically include every installed extension except opt-in extensions by default;
    // env-bound conversations and schedule worker branches opt in via AgentDoc.extensions.
    settings: () => ({
      // Stream progress to watchers immediately, but persist it at commit boundaries or close.
      progress: { persistWithinMs: Infinity },
      extensions: registry
        .snapshot()
        .installed()
        .filter(
          (ext) =>
            ext.name !== CODING_TOOLS_EXTENSION_NAME &&
            ext.name !== POWERSHELL_TOOL_EXTENSION_NAME &&
            ext.name !== SCHEDULE_WORKFLOW_EXTENSION_NAME,
        ),
    }),
    env: (target, context) => options.resolveEnv(target, context),
    conversationCreated: (tx, conversation) => {
      if (conversation.owner !== undefined || conversation.parent !== undefined) return undefined;
      const settings = options.getSettings();
      const rawDefaultModel = settings.defaultModel;
      const defaultModel =
        rawDefaultModel !== undefined &&
        (settings.enabledModels === undefined ||
          settings.enabledModels.length === 0 ||
          settings.enabledModels.some(
            (item) =>
              normalizeScopedModelType(item.type) === "chat" &&
              item.provider === rawDefaultModel.provider &&
              item.modelId === rawDefaultModel.modelId,
          ))
          ? rawDefaultModel
          : undefined;
      const resolvedDefault =
        defaultModel === undefined
          ? undefined
          : options.models.getModel(defaultModel.provider, defaultModel.modelId);
      const requestedThinking = settings.defaultThinkingLevel ?? "off";
      const thinkingLevel =
        resolvedDefault === undefined
          ? requestedThinking
          : clampThinkingLevel(resolvedDefault, requestedThinking);
      return configure(tx, conversation.id, {
        ...(defaultModel === undefined ? {} : { model: defaultModel }),
        thinkingLevel,
      });
    },
  };

  return {
    harnessOptions,
    codingToolsExtension,
    powershellToolExtension,
    scheduleRunnerTask,
  };
}
