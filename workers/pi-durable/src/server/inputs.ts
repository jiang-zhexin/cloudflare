import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  defineDocFamily,
  InboxDoc,
  type ConversationId,
  type Harness,
  type SubmissionId,
  type UserInput,
  type InboxItem,
} from "@earendil-works/pi-durable";

import { AppUserEntry, authorOf, userMessage, type Author } from "@/shared/entries.ts";
import type { AttachmentRef, ReturnedInput } from "@/shared/protocol.ts";

export function requestKey(userId: string, command: { type: string; requestId: string }) {
  return JSON.stringify([userId, command.type, command.requestId]);
}

export function attributedInput(
  author: Author,
  text: string,
  attachments: AttachmentRef[],
  expansion?: { context: string; images: ImageContent[]; imageAttachmentIndices?: number[] },
) {
  const content: UserInput = [
    { type: "text", text: `[${author.name}]\n${expansion?.context ?? ""}` },
    ...(text ? [{ type: "text" as const, text }] : []),
    ...(expansion?.images ?? []),
  ];
  return {
    entry: {
      kind: AppUserEntry.kind,
      data: {
        author,
        ...(attachments.length ? { attachments } : {}),
        ...(expansion?.imageAttachmentIndices?.length
          ? { imageAttachmentIndices: expansion.imageAttachmentIndices }
          : {}),
      },
    },
    content,
  };
}

const returns = {
  scope: "conversation",
  family: true,
  version: 1,
  history: "latest",
  fork: "initial",
  checkpointWhen: () => false,
} as const;
const ReturnsDoc = defineDocFamily<{ ids: number[] }, null>({
  ...returns,
  kind: "app.returns",
  initial: () => ({ ids: [] }),
});
// Return references, not model-expanded bytes.
const Body = defineDocFamily<{ value?: ReturnedInput }, null>({
  ...returns,
  kind: "app.return-body",
  initial: () => ({}),
});

export async function saveReturns(h: Harness, cid: ConversationId, items: readonly InboxItem[]) {
  const owners = new Set<string>();
  if (!items.length) return owners;
  await h.commit(async (tx) => {
    for (const item of items) {
      if (item.mode === "write") continue;
      const { author, text, attachments = [] } = userMessage(item.entry, item.content);
      if (!author) continue;
      const index = await tx.doc(ReturnsDoc, cid, author.id, null);
      const body = await tx.doc(Body, cid, String(item.id), null);
      body.value = { text, attachments: attachments.map((ref) => ({ ...ref })) };
      index.ids.push(item.id);
      owners.add(author.id);
    }
  }, ctx);
  return owners;
}

export async function takeReturn(h: Harness, cid: ConversationId, user: string) {
  const index = await h.snapshot(ReturnsDoc, cid, user, ctx);
  if (!index?.ids.length) return;
  return h.commit(async (tx) => {
    const doc = await tx.doc(ReturnsDoc, cid, user, null);
    // The composer prepends each item. Return the newest first to restore original order.
    const id = doc.ids.pop();
    if (id === undefined) return;
    const body = await tx.doc(Body, cid, String(id), null);
    const value = body.value && (copyJson(body.value) as ReturnedInput);
    await tx.retireDoc(Body, cid, String(id));
    return value;
  }, ctx);
}

export async function withdraw(h: Harness, cid: ConversationId, user: string, id: SubmissionId) {
  const inbox = await h.snapshot(InboxDoc, cid, ctx);
  const item = inbox?.items.find((i) => i.id === id);
  if (!item || item.mode === "write" || authorOf(item.entry)?.id !== user)
    throw new Error("无法撤回这条消息。");
  const submission = await h.submission(id, ctx);
  if ((await submission?.abort(ctx)) !== "aborted") throw new Error("消息已处理，无法撤回。");
  return saveReturns(h, cid, [item]);
}
