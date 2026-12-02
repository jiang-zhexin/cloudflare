import type { Models } from "@earendil-works/pi-ai";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type HarnessOptions,
  type ModelRef,
  type Registry,
} from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

export interface ProjectAgentSettings {
  readonly defaultModel?: ModelRef;
  readonly systemPrompt?: string;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are a concise, helpful assistant. User messages may begin with a display name in brackets; treat it as speaker attribution. When multiple members authorize MCP servers, each authorization has its own namespace (<serverSlug>_<userSlug>); prefer the current speaker's namespace unless asked to use another member's server.";

/** Application-owned, platform-independent chat composition with durable codemode and dynamic MCP extensions. */
export function createChatHarnessOptions(options: {
  readonly models: Models;
  readonly sandbox: CodemodeSandboxBase;
  readonly registry?: Registry;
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

  return {
    models: options.models,
    registry,
    // Omit settings.extensions so dynamically installed/uninstalled MCP extensions take effect immediately.
    conversationCreated: (tx, conversation) => {
      if (conversation.owner !== undefined || conversation.parent !== undefined) return undefined;
      const defaultModel = options.getSettings().defaultModel;
      return configure(tx, conversation.id, {
        ...(defaultModel === undefined ? {} : { model: defaultModel }),
        thinkingLevel: "off",
      });
    },
  };
}
