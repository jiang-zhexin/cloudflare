export const TAVERN_DOC_KIND = "app.tavern";
export const TAVERN_GREETING_ENTRY_KIND = "app.tavern-greeting";

/** Max character length of the raw JSON extracted from a PNG character card. */
export const MAX_TAVERN_CARD_JSON_CHARACTERS = 2 * 1024 * 1024;
/** Upper bound on the card + embedded lorebook prompt text stored for one conversation. */
export const MAX_TAVERN_TOTAL_PROMPT_CHARACTERS = 600_000;
/** Safe upper bound per DO SQLite KV value (well below the 8 MiB limit). */
export const MAX_TAVERN_ASSET_BYTES = 6 * 1024 * 1024;

/** Lightweight conversation-scoped document synced via pi-durable ConversationView. */
export type TavernDocState = {
  enabled: boolean;
  cardAssetId?: string;
  characterName?: string;
  lorebookEntryCount?: number;
  greetingIndex?: number;
};

export type TavernGreetingEntryData = {
  characterName: string;
  greetingIndex: number;
};
