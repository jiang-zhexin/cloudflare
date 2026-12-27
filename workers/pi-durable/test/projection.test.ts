import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { diffRevisions, applyImmutable } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  ROOT_CONVERSATION_ID,
  SystemEntry,
  type ConversationView,
  type EntryId,
  type EntryRecord,
} from "@earendil-works/pi-durable";
import { test, assert, expect, vi } from "vitest";

import { attributedInput } from "@/server/inputs.ts";
import { fileReference } from "@/server/media/attachments.ts";
import {
  createViewProjector,
  extractEntryImage,
  extractUserInputImage,
  listEntryMediaBlocks,
  signEntryImageToken,
  signInboxImageToken,
  projectEntryRecord,
  importMediaSecretKey,
} from "@/server/media/core.ts";

import { openHarness } from "./harness.ts";

vi.mock("cloudflare:workers", () => ({ env: {} }));
const key = await importMediaSecretKey("ab".repeat(32));

test("initial view, updates and pages strip model-only instructions without changing the stored entry", async () => {
  const h = await openHarness();
  const root = await h.root(ctx);
  const say = () =>
    h.commit(
      (tx) =>
        tx.appendEntry(SystemEntry, root.id, {
          model: [
            {
              role: "system",
              content: "PRIVATE",
              sections: { project_context: "PRIVATE" },
              timestamp: 1,
            },
          ],
        }),
      ctx,
    );
  await say();
  const watch = await root.watch(ctx);
  const project = createViewProjector(root.id, key);
  const first = await project(watch.value);
  const changed = Promise.withResolvers<ConversationView>();
  watch.start(async (call) => {
    if (call.kind === "value") changed.resolve(await project(call.value));
    else changed.reject(call);
  });
  await say();
  const next = await changed.promise;
  const ops = diffRevisions(first as unknown as JsonValue, next as unknown as JsonValue);
  const raw = (await root.entries({}, 10, undefined, ctx)).items[0];
  assert(raw);
  expect(JSON.stringify(raw)).toContain("PRIVATE");
  expect(JSON.stringify([first, ops, next, await projectEntryRecord(raw, key)])).not.toContain(
    "PRIVATE",
  );
  expect(applyImmutable(first, ops)).toEqual(next);
  expect(first.entries[0]).toBe(next.entries[0]);
  await watch.stop();
});

test("entry and inbox expose the user text and attachment reference, not expanded files", async () => {
  const ref = await fileReference(key, "grant", "/work/code.ts", "code.ts");
  const { entry, content } = attributedInput({ id: "a", name: "A" }, "visible", [ref], {
    context: "PRIVATE",
    images: [],
  });
  const raw = {
    ...entry,
    id: 1,
    conversationId: ROOT_CONVERSATION_ID,
    model: [{ role: "user", timestamp: 1, content }],
  };
  const view = await createViewProjector(
    ROOT_CONVERSATION_ID,
    key,
  )({
    entries: [raw],
    docs: { "pi.inbox": { items: [{ id: 2, mode: "steer", entry, content }] } },
  } as unknown as ConversationView);
  for (const projected of [view.entries[0], view.docs["pi.inbox"]]) {
    const json = JSON.stringify(projected);
    expect(json).toContain("visible");
    expect(json).toContain(ref.token);
    expect(json).not.toContain("PRIVATE");
  }
  expect(JSON.stringify(raw)).toContain("PRIVATE");
});

test("entry, page and inbox indices skip empty images; nested tool metadata never carries raw bytes", async () => {
  const a = { type: "image", mimeType: "image/png", data: "QUJD" } as const;
  const b = { ...a, data: "REVG" };
  const empty = { ...a, data: "" };
  const tools = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "c",
    timestamp: 2,
    isError: false,
    content: [b],
    details: { nested: [a, { ...b, child: a }] },
  } as const;
  const entry: EntryRecord = {
    id: 4 as EntryId,
    conversationId: ROOT_CONVERSATION_ID,
    kind: "pi.tool-result",
    model: [
      { role: "user", timestamp: 1, content: [empty, a] },
      { ...tools, content: [b] },
    ],
  };
  const view: ConversationView = {
    conversation: { id: ROOT_CONVERSATION_ID },
    entries: [entry],
    docs: {
      "pi.inbox": { items: [{ id: 6, mode: "steer", content: [empty, a, b] }] },
      "pi.live": { nested: [a] },
    },
  };
  const project = createViewProjector(1, key);
  const first = await project({ ...view, entries: [], docs: {} });
  const next = await project(view);
  const page = await projectEntryRecord(entry, key);
  const privateResult = await projectEntryRecord(
    { ...entry, model: [{ ...tools, toolName: "codemode", content: [a] }] },
    key,
  );
  expect(privateResult.model?.[0]?.content).toEqual([{ ...a, data: "" }]);
  const ops = diffRevisions(first as unknown as JsonValue, next as unknown as JsonValue);
  expect(JSON.stringify([next, page, ops])).not.toMatch(/QUJD|REVG/);
  expect(next.entries[0]).toEqual(page);
  expect(page).not.toHaveProperty("model.0.content.0.mediaRef");
  expect(page).toHaveProperty("model.1.content.0.mediaRef", {
    kind: "entry",
    entryId: 4,
    index: 1,
    token: await signEntryImageToken(key, 4, 1),
  });
  expect(next.docs["pi.inbox"]).toHaveProperty(
    "items.0.content.2.mediaRef.token",
    await signInboxImageToken(key, 1, 6, 1),
  );
  expect(listEntryMediaBlocks(entry)).toMatchObject([
    { index: 0, data: a.data },
    { index: 1, data: b.data },
  ]);
  expect(extractEntryImage(entry, 1)?.bytes).toEqual(new Uint8Array([68, 69, 70]));
  expect(extractUserInputImage([empty, a, b], 1)).toEqual(extractEntryImage(entry, 1));
  expect(extractEntryImage(entry, 2)).toBeNull();
  expect(entry).toHaveProperty("model.1.details.nested.1.child.data", a.data);
});

test("projection signs images once and does not expose internal docs or queued model writes", async () => {
  const image = { type: "image" as const, data: "PRIVATE", mimeType: "image/png" };
  const raw: ConversationView = {
    conversation: { id: ROOT_CONVERSATION_ID },
    entries: [
      {
        id: 2 as EntryId,
        conversationId: ROOT_CONVERSATION_ID,
        kind: "pi.user",
        model: [{ role: "user", timestamp: 1, content: [image] }],
      },
    ],
    docs: {
      "app.private": { message: "PRIVATE" },
      "pi.inbox": {
        items: [
          { id: 3, mode: "write", entry: { model: ["PRIVATE"] } },
          { id: 4, mode: "followUp", content: [image] },
        ],
      },
    },
  };
  const project = createViewProjector(1, key);
  const first = await project(raw);
  const next = await project({ ...raw, docs: { ...raw.docs, "pi.live": {} } });
  expect(JSON.stringify(first)).not.toContain("PRIVATE");
  expect(first.entries[0]).toHaveProperty("model.0.content.0.mediaRef.kind", "entry");
  expect(first.docs["pi.inbox"]).toHaveProperty("items.1.content.0.mediaRef.kind", "inbox");
  expect(first.entries).toBe(next.entries);
});
