import type { PendingPromptImage } from "./image-compress.ts";

type Draft = { text: string; images: PendingPromptImage[] };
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
    return { text, images: [] };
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
  prepend(scope: string, content: Draft) {
    const draft = this.get(scope);
    this.set(scope, {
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
