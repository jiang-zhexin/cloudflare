import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type Extension,
  type HarnessOptions,
  type ModelRef,
  type Registry,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

import type { BuiltinToolSettingsMap } from "./builtin-tools.ts";

export interface ProjectAgentSettings {
  readonly defaultModel?: ModelRef;
  readonly systemPrompt?: string;
  /** When omitted or empty, all models from authorized providers are enabled. When non-empty, only listed models are allowed. */
  readonly enabledModels?: readonly ModelRef[];
  /** Per-project overrides for built-in tools; omitted tools inherit their catalog defaults. */
  readonly builtinTools?: BuiltinToolSettingsMap;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are a concise, helpful assistant. User messages may begin with a display name in brackets; treat it as speaker attribution. Authorized MCP servers are exposed to codemode under mcp__<server>_<user> namespaces; prefer the current speaker's namespace unless asked to use another member's server.";

/** Application-owned, platform-independent chat composition with durable codemode and dynamic MCP extensions. */
export function createChatHarnessOptions(options: {
  readonly models: Models;
  readonly sandbox: CodemodeSandboxBase;
  readonly registry?: Registry;
  readonly tavernExtension?: Extension;
  readonly getSettings: () => ProjectAgentSettings;
}): HarnessOptions {
  const chatExtension = defineExtension({
    name: "chat",
    sections: [
      section(
        "preamble",
        () => options.getSettings().systemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT,
        { tag: false },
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

  const registry = options.registry ?? createRegistry();
  registry.install(chatExtension);
  registry.install(codemodeExtension);
  if (options.tavernExtension !== undefined) {
    registry.install(options.tavernExtension);
  }

  return {
    models: options.models,
    registry,
    // Omit settings.extensions so dynamically installed/uninstalled MCP extensions take effect immediately.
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
      const thinkingLevel =
        resolvedDefault === undefined ? "off" : clampThinkingLevel(resolvedDefault, "off");
      return configure(tx, conversation.id, {
        ...(defaultModel === undefined ? {} : { model: defaultModel }),
        thinkingLevel,
      });
    },
  };
}
