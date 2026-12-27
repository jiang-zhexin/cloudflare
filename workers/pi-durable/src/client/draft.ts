import type { AttachmentRef } from "@/shared/protocol.ts";

export type PendingAttachment = { id: string; name: string; previewUrl?: string } & (
  | { file: File; ref?: AttachmentRef }
  | { file?: undefined; ref: AttachmentRef }
);
export function referencedAttachment(ref: AttachmentRef): PendingAttachment {
  return { id: crypto.randomUUID(), name: ref.filename, ref };
}
export function localAttachment(file: File): PendingAttachment {
  return {
    id: crypto.randomUUID(),
    file,
    name: file.name,
    previewUrl: file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined,
  };
}
function release(item: PendingAttachment) {
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
}

// Only local drafts can be re-uploaded. Restored references always name the original file.
export async function uploadPending(
  items: PendingAttachment[],
  grantId: string,
  upload: (file: File) => Promise<AttachmentRef>,
) {
  const refs: AttachmentRef[] = [];
  for (const item of items) {
    if (item.file && item.ref?.grantId !== grantId) item.ref = await upload(item.file);
    if (!item.ref) throw new Error("附件未上传。");
    refs.push(item.ref);
  }
  return refs;
}
type Draft = { text: string; attachments: PendingAttachment[]; attachmentError?: string };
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
    const initial: Draft = { text, attachments: [] };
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
  removeAttachment(scope: string, id: string) {
    const draft = this.get(scope);
    const index = draft.attachments.findIndex((item) => item.id === id);
    if (index >= 0) draft.attachments.splice(index, 1).forEach(release);
    delete draft.attachmentError;
  }
  dispose() {
    for (const draft of [...this.#sending.values(), ...this.#drafts.values()])
      draft.attachments.forEach(release);
  }
  prepend(scope: string, content: Draft) {
    const draft = this.get(scope);
    this.set(scope, {
      ...draft,
      text: [content.text, draft.text].filter(Boolean).join("\n"),
      attachments: [...content.attachments, ...draft.attachments],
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
    this.set(scope, { text: "", attachments: [] });
    return id;
  }
  finish(scope: string, status: "accepted" | "unknown" | "rejected") {
    const sent = this.#sending.get(scope);
    if (!sent) return;
    this.#sending.delete(scope);
    if (status === "unknown") this.#retry.set(scope, sent);
    if (status !== "accepted") this.prepend(scope, sent);
    else {
      sent.attachments.forEach(release);
      this.set(scope, this.get(scope));
    }
  }
}
