import type { Context } from "@earendil-works/chord/context";
import { clampThinkingLevel, type Models, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type EnvTarget,
  type HarnessOptions,
  type ModelRef,
  type Registry,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

import type { BuiltinToolSettingsMap } from "./builtin-tools.ts";
import { CODING_TOOLS_EXTENSION_NAME, createProjectCodingToolsExtension } from "./env-client.ts";

export interface ProjectAgentSettings {
  readonly defaultModel?: ModelRef;
  readonly defaultThinkingLevel?: ModelThinkingLevel;
  readonly systemPrompt?: string;
  /** When omitted or empty, all models from authorized providers are enabled. When non-empty, only listed models are allowed. */
  readonly enabledModels?: readonly ModelRef[];
  /** Per-project overrides for built-in tools; omitted tools inherit their catalog defaults. */
  readonly builtinTools?: BuiltinToolSettingsMap;
  /** Optional default project_env_grant.id pre-selected for newly created blank conversations. */
  readonly defaultEnvGrantId?: string;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are a concise, helpful assistant. User messages may begin with a display name in brackets; treat it as speaker attribution. Authorized MCP servers are exposed to codemode under mcp__<server>_<user> namespaces; prefer the current speaker's namespace unless asked to use another member's server.";

/** Application-owned, platform-independent chat composition with durable codemode, coding tools, and dynamic MCP extensions. */
export function createChatHarnessOptions(options: {
  readonly models: Models;
  readonly sandbox: CodemodeSandboxBase;
  readonly registry?: Registry;
  readonly getSettings: () => ProjectAgentSettings;
  readonly resolveEnv: (target: EnvTarget, context: Context) => Promise<ExecutionEnv | undefined>;
}): {
  readonly harnessOptions: HarnessOptions;
  readonly codingToolsExtension: ReturnType<typeof createProjectCodingToolsExtension>;
} {
  const chatExtension = defineExtension({
    name: "chat",
    sections: [
      section(
        "preamble",
        () => options.getSettings().systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT,
        { tag: false },
      ),
      section(
        "environment",
        (input) => {
          if (input.env === undefined) return undefined;
          return `Remote execution environment is connected.\nWorking directory: ${input.env.cwd}\nYou can inspect files and run commands using read, write, edit, and bash.`;
        },
        { tag: true },
      ),
      section(
        "clock",
        // Minute precision avoids appending a system-prompt delta on every request.
        () => `Current time: ${new Date().toISOString().slice(0, 16)}Z.`,
        { tag: false },
      ),
    ],
  });

  const codemodeExtension = createCodemodeExtension({
    sandbox: options.sandbox,
    models: false,
  });

  const codingToolsExtension = createProjectCodingToolsExtension();

  const registry = options.registry ?? createRegistry();
  registry.install(chatExtension);
  registry.install(codemodeExtension);
  registry.install(codingToolsExtension);

  const harnessOptions: HarnessOptions = {
    models: options.models,
    registry,
    // Dynamically include every installed extension except coding-tools by default;
    // conversations bound to a remote execution environment opt in via AgentDoc.extensions = { add: [codingToolsExtension] }.
    settings: () => ({
      extensions: registry
        .snapshot()
        .installed()
        .filter((ext) => ext.name !== CODING_TOOLS_EXTENSION_NAME),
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

  return { harnessOptions, codingToolsExtension };
}
