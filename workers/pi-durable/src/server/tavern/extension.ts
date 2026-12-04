import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import {
  defineDoc,
  defineEntry,
  defineExtension,
  GenerationTask,
  hook,
  section,
  type Extension,
} from "@earendil-works/pi-durable";

import {
  TAVERN_DOC_KIND,
  TAVERN_GREETING_ENTRY_KIND,
  type TavernDocState,
  type TavernGreetingEntryData,
} from "../../shared/tavern.ts";
import { renderTavernSystemPrompt } from "./parser.ts";
import type { TavernAssetStore } from "./store.ts";

export const TAVERN_EXTENSION_NAME = "tavern";

export const TavernDoc = defineDoc<TavernDocState>({
  kind: TAVERN_DOC_KIND,
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ enabled: false }),
  checkpointWhen: () => false,
});

export const TavernGreetingEntry = defineEntry<TavernGreetingEntryData>(TAVERN_GREETING_ENTRY_KIND);

/**
 * Builds a valid pi-ai AssistantMessage representing the character card's opening greeting
 * so every provider accepts it cleanly in the transcript.
 */
export function createGreetingAssistantMessage(text: string, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "tavern",
    model: "character-greeting",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "stop",
    timestamp,
  };
}

/**
 * Ensures providers that require the first non-system message to have role "user"
 * (such as Anthropic Messages and Gemini) accept conversations starting with a greeting.
 */
function ensureUserBeforeLeadingAssistant(
  messages: readonly Message[],
): readonly Message[] | undefined {
  let firstNonSystemIndex = -1;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg !== undefined && msg.role !== "system") {
      firstNonSystemIndex = i;
      break;
    }
  }
  if (firstNonSystemIndex === -1) return undefined;
  const firstNonSystem = messages[firstNonSystemIndex];
  if (firstNonSystem?.role !== "assistant") return undefined;

  const opener: UserMessage = {
    role: "user",
    content: "[Roleplay session begins]",
    timestamp: 0,
  };

  return [
    ...messages.slice(0, firstNonSystemIndex),
    opener,
    ...messages.slice(firstNonSystemIndex),
  ];
}

export function createTavernExtension(assetStore: TavernAssetStore): Extension {
  return defineExtension({
    name: TAVERN_EXTENSION_NAME,
    sections: [
      section(
        "tavern",
        async (input, context) => {
          const tavern = await input.read.snapshot(TavernDoc, input.conversationId, context);
          if (!tavern?.enabled || !tavern.cardAssetId) return undefined;

          const card = await assetStore.getCard(tavern.cardAssetId);
          if (card === undefined) return undefined;

          return renderTavernSystemPrompt(card);
        },
        { tag: false },
      ),
    ],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async ({ messages }, api, context) => {
          const tavern = await api.snapshot(TavernDoc, api.conversationId, context);
          if (!tavern?.enabled) return undefined;
          const patched = ensureUserBeforeLeadingAssistant(messages);
          return patched === undefined ? undefined : { messages: patched };
        },
      }),
    ],
  });
}
