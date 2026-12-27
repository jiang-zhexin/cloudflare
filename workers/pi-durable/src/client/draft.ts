import { MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS } from "@/shared/protocol.ts";

import type { PendingPromptImage } from "./image-compress.ts";

type Draft = { text: string; images: PendingPromptImage[]; attachmentError?: string };
type Pending = Draft & { id: string; command: string };
export class DraftStore {
  readonly #drafts = new Map<string, Draft>();
  readonly #sending = new Map<string, Pending>();
  readonly #retry = new Map<string, Pending>();
  readonly #prefix: string;
  constructor(user: string, project: string) {
    this.#prefix = "pi:draft:" + JSON.stringify([user, project]) + ":";
  }
  get(scope: string): Draft {
    const draft = this.#drafts.get(scope);
    if (draft) return draft;
    let text = "";
    try {
      text = sessionStorage.getItem(this.#prefix + scope) ?? "";
    } catch {
      /* Storage is optional. */
    }
    const initial = { text, images: [] };
    this.#drafts.set(scope, initial);
    return initial;
  }
  set(scope: string, draft: Draft) {
    this.#drafts.set(scope, draft);
    // Keep in-flight text recoverable on reload. Never persist image bytes.
    const text = [this.#sending.get(scope)?.text, draft.text].filter(Boolean).join("\n");
    try {
      if (text) sessionStorage.setItem(this.#prefix + scope, text);
      else sessionStorage.removeItem(this.#prefix + scope);
    } catch {
      /* Retain the in-memory draft if storage is unavailable. */
    }
  }
  // A return, rejected send, or another attachment can replace the draft while I/O is pending.
  appendImage(scope: string, image: PendingPromptImage) {
    const draft = this.get(scope);
    const total = draft.images.reduce((sum, item) => sum + item.data.length, image.data.length);
    if (total > MAX_PROMPT_IMAGES_TOTAL_BASE64_CHARACTERS) {
      draft.attachmentError ??= "部分图片未添加：图片总大小超限，请减少图片数量。";
      return;
    }
    draft.images.push(image);
  }
  appendMention(scope: string, mention: string) {
    const draft = this.get(scope);
    const addition = draft.text && !/\s$/.test(draft.text) ? " " + mention : mention;
    this.set(scope, { ...draft, text: draft.text + addition });
    return addition;
  }
  prepend(scope: string, content: Draft) {
    const draft = this.get(scope);
    this.set(scope, {
      ...draft,
      text: [content.text, draft.text].filter(Boolean).join("\n"),
      images: [...content.images, ...draft.images],
    });
  }
  busy(scope: string) {
    return this.#sending.has(scope);
  }
  begin(scope: string, command: string) {
    const retry = this.#retry.get(scope);
    const id = retry?.command === command ? retry.id : crypto.randomUUID();
    this.#retry.delete(scope);
    this.#sending.set(scope, { ...this.get(scope), command, id });
    this.set(scope, { text: "", images: [] });
    return id;
  }
  finish(scope: string, status: "accepted" | "unknown" | "rejected") {
    const sent = this.#sending.get(scope);
    if (!sent) return;
    this.#sending.delete(scope);
    if (status === "unknown") this.#retry.set(scope, sent);
    if (status !== "accepted") this.prepend(scope, sent);
    else this.set(scope, this.get(scope));
  }
}
