import type { UserMessage } from "@earendil-works/pi-ai";

export const USER_ENTRY = "app.user";
export type Author = { id: string; name: string };
type Entry = { kind: string; data?: unknown };

export function authorOf(entry?: Entry): Author | undefined {
  if (entry?.kind !== USER_ENTRY) return;
  const author = (entry.data as { author?: Partial<Author> } | undefined)?.author;
  if (typeof author?.id === "string" && typeof author.name === "string")
    return { id: author.id, name: author.name };
}

/** app.user reserves the first block for model attribution. Never infer identity from legacy text. */
export function userMessage(entry: Entry | undefined, content: UserMessage["content"]) {
  const author = authorOf(entry);
  const body = typeof content === "string" ? content : author ? content.slice(1) : content;
  const raw =
    typeof body === "string"
      ? body
      : body.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  const legacy = author ? null : /^\[([^\]\n]+)\](?:\n([\s\S]*))?$/.exec(raw);
  return {
    author,
    speaker: author?.name ?? legacy?.[1] ?? "用户",
    text: legacy ? (legacy[2] ?? "") : raw,
  };
}
