import type { Models } from "@earendil-works/pi-ai";
import {
  configure,
  createRegistry,
  defineExtension,
  section,
  type HarnessOptions,
  type ModelRef,
} from "@earendil-works/pi-durable";

export interface ProjectAgentSettings {
  readonly defaultModel?: ModelRef;
  readonly systemPrompt?: string;
}

const DEFAULT_SYSTEM_PROMPT =
  "You are a concise, helpful assistant. User messages may begin with a display name in brackets; treat it as speaker attribution.";

/** Application-owned, platform-independent minimal chat composition (no tools or background tasks). */
export function createChatHarnessOptions(options: {
  readonly models: Models;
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

  const registry = createRegistry();
  registry.install(chatExtension);

  return {
    models: options.models,
    registry,
    settings: { extensions: [chatExtension] },
    conversationCreated: (tx, conversation) => {
      if (conversation.owner !== undefined || conversation.parent !== undefined) return undefined;
      const defaultModel = options.getSettings().defaultModel;
      return configure(tx, conversation.id, {
        ...(defaultModel === undefined ? {} : { model: defaultModel }),
        thinkingLevel: "off",
        tools: [],
      });
    },
  };
}
