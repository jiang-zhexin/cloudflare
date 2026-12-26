import type { Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  configure,
  createRegistry,
  defineExtension,
  GenerationTask,
  hook,
  section,
  wrapSection,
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

import {
  ConversationEnvDoc,
  createProjectCodingToolsExtension,
  createProjectPowerShellToolExtension,
  isBuiltinSandboxEnvId,
  POWERSHELL_TOOL_EXTENSION_NAME,
  type ResolvedConversationEnv,
} from "@/server/env/client.ts";
import { MCP_EXTENSION_PREFIX } from "@/server/mcp.ts";
import { ENV_MCP_PREFIX, selectEnvMcp, type EnvMcpManager } from "@/server/mcp/env.ts";
import type { BuiltinToolSettingsMap } from "@/server/tools/index.ts";
import { createScheduleRuntimeExtension } from "@/server/tools/schedule/index.ts";
import {
  BUILTIN_SANDBOX_DEFAULT_CWD,
  BUILTIN_SANDBOX_ENV_ID,
  normalizeScopedModelType,
  type ScopedModelRef,
} from "@/shared/protocol.ts";

import { loadRemotePromptContext, type LockedEnvPromptContext } from "./remote-context.ts";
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
  /** Optional default project_env_grant.id pre-selected for newly created blank conversations; defaults to the built-in sandbox when omitted. */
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
  readonly envMcp: EnvMcpManager;
}): {
  readonly harnessOptions: HarnessOptions;
  readonly powershellToolExtension: ReturnType<typeof createProjectPowerShellToolExtension>;
  readonly scheduleRunnerTask: ReturnType<typeof createScheduleRuntimeExtension>["runnerTask"];
} {
  const inFlightEnvContext = new Map<ConversationId, Promise<LockedEnvPromptContext | undefined>>();

  const getBoundEnvGrantId = async (input: PromptInput, context: Context): Promise<string> => {
    const envDoc = await input.read.snapshot(ConversationEnvDoc, input.conversationId, context);
    return envDoc?.grantId ?? BUILTIN_SANDBOX_ENV_ID;
  };

  const getBoundEnvKind = async (input: PromptInput, context: Context): Promise<PromptEnvKind> => {
    const grantId = await getBoundEnvGrantId(input, context);
    return isBuiltinSandboxEnvId(grantId) ? "sandbox" : "remote";
  };

  const resolveLockedEnvContext = async (
    input: PromptInput,
    context: Context,
  ): Promise<LockedEnvPromptContext | undefined> => {
    const grantId = await getBoundEnvGrantId(input, context);

    // Temporarily skip context discovery to avoid booting the built-in sandbox during prompt assembly.
    // Built-in sandboxes may opt into context discovery in the future.
    if (isBuiltinSandboxEnvId(grantId)) {
      return {
        envId: input.env?.id ?? BUILTIN_SANDBOX_ENV_ID,
        cwd: input.env?.cwd ?? BUILTIN_SANDBOX_DEFAULT_CWD,
        contextFiles: [],
        skills: [],
      };
    }

    const existing = await options.envContextStore.get(input.conversationId);
    const env = input.env;
    // Snapshots without a file namespace predate machine-scoped discovery.
    if (env === undefined) return existing?.envId ? existing : undefined;
    if (existing?.envId === env.id && existing.cwd === env.cwd) return existing;

    const inflight = inFlightEnvContext.get(input.conversationId);
    if (inflight !== undefined) {
      return inflight;
    }

    const meta = options.getEnvMeta(env);
    if (meta === undefined) {
      return {
        envId: env.id,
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
    hooks: [
      hook(GenerationTask, { onRunEnd: (_end, api) => options.envMcp.end(api.conversationId) }),
    ],
    wraps: [
      wrapSection("codemode", (base) => ({
        ...base,
        async render(input, context) {
          // Generation resolves its immutable Agent before building the remote environment.
          // Show this run's namespaces in the first request too; nested calls use the live registry.
          const target = input.env && options.getEnvMeta(input.env);
          const current =
            target && (await options.envMcp.prepare(input.conversationId, target, context));
          const extensions = input.agent.extensions.filter(
            (ext) => !ext.name.startsWith(ENV_MCP_PREFIX),
          );
          if (current) extensions.push(current);
          return base.render({ ...input, agent: { ...input.agent, extensions } }, context);
        },
      })),
    ],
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
            callableTools: input.agent.callable,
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
    createScheduleRuntimeExtension(options.sandbox, options.envMcp);

  const registry = options.registry ?? createRegistry();
  registry.install(chatExtension);
  registry.install(codemodeExtension);
  registry.install(fitImagesExtension);
  registry.install(codingToolsExtension);
  registry.install(powershellToolExtension);
  registry.install(scheduleRuntimeExtension);

  const harnessOptions: HarnessOptions = {
    models: options.models,
    registry,
    // Conversation-specific tools are selected by AgentDoc, never by the project default.
    settings: () => ({
      // Stream progress to watchers immediately, but persist it at commit boundaries or close.
      progress: { persistWithinMs: Infinity },
      extensions: registry
        .snapshot()
        .installed()
        .filter(
          (ext) =>
            ext.name !== POWERSHELL_TOOL_EXTENSION_NAME && !ext.name.startsWith(ENV_MCP_PREFIX),
        ),
    }),
    env: (target, context) => options.resolveEnv(target, context),
    conversationCreated: (tx, conversation) => {
      if (conversation.owner !== undefined || conversation.parent !== undefined)
        return selectEnvMcp(tx, conversation.id, false);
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
        model: defaultModel,
        thinkingLevel,
      });
    },
  };

  return {
    harnessOptions,
    powershellToolExtension,
    scheduleRunnerTask,
  };
}
