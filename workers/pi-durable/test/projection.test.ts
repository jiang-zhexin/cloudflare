import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { diffRevisions, applyImmutable } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  ROOT_CONVERSATION_ID,
  SystemEntry,
  type ConversationView,
  type EntryId,
} from "@earendil-works/pi-durable";
import { test, assert, expect, vi } from "vitest";

import {
  createViewProjector,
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
