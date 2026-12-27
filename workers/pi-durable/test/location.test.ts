import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { test, expect } from "vitest";

import { EnvPromptDoc } from "@/server/agent/remote-context.ts";
import { createConversationTreeBuilder } from "@/server/agent/tree.ts";
import { assertMovable, assertRevision, recordMove } from "@/server/env/location.ts";
import { ScheduleDoc } from "@/server/tools/schedule/runtime.ts";
import { EnvironmentEntry } from "@/shared/entries.ts";

import { openHarness } from "./harness.ts";

test("idle history does not lock a conversation; moves are visible to the model and readers", async () => {
  const h = await openHarness();
  const { id } = await h.root(ctx);
  const author = { id: "a", name: "A" };
  const before = { id: "source", cwd: "/old" },
    after = { id: "destination", cwd: "/new" };
  await h.commit((tx) => recordMove(tx, id, author, before, after), ctx);
  await h.commit((tx) => assertMovable(tx, id, false), ctx);
  await expect(h.commit((tx) => assertMovable(tx, id, true), ctx)).rejects.toThrow("排队");
  const { items } = await h.commit((tx) => tx.scanEntries({ conversationId: id }, 10), ctx);
  expect(items.filter(EnvironmentEntry.is).map((item) => item.data)).toEqual([
    { author, from: "source · /old", to: "destination · /new" },
  ]);
  expect(items[0]?.model?.[0]?.content).toContain("/new");
  const tree = createConversationTreeBuilder(id, new Set());
  for (const entry of items) tree.append(entry);
  expect(tree.finish().nodes).toMatchObject([{ role: "system", preview: "destination · /new" }]);
  expect(() => assertRevision(2, 1)).toThrow("环境");
  expect(() => assertRevision(1, undefined)).toThrow("环境");
  expect(() => assertRevision(undefined, 0)).not.toThrow();
});

test("a paused schedule blocks relocation but is not inherited by a fork", async () => {
  const h = await openHarness();
  const { id } = await h.root(ctx);
  const at = await h.commit(async (tx) => {
    const prompt = await tx.doc(EnvPromptDoc, id);
    prompt.snapshot = { envId: "original", cwd: "/old", skills: [], contextFiles: [] };
    const doc = await tx.doc(ScheduleDoc, id);
    doc.schedules.job = {
      id: "job",
      name: "test",
      delivery: "wake",
      mode: "once",
      pauseOnTrigger: false,
      store: {},
      status: "paused",
      createdAt: 1,
      updatedAt: 1,
      lastRunSeq: 0,
      checkCount: 0,
      triggerCount: 0,
      consecutiveErrors: 0,
      recentLogs: [],
    };
    return tx.appendEntry(id, { kind: "test" });
  }, ctx);
  await expect(h.commit((tx) => assertMovable(tx, id, false), ctx)).rejects.toThrow("计划任务");
  const fork = await h.commit(
    (tx) => tx.forkConversation(id, at.id, { ownership: { kind: "ownerless" } }),
    ctx,
  );
  await h.commit((tx) => assertMovable(tx, fork.id, false), ctx);
  expect((await h.snapshot(EnvPromptDoc, fork.id, ctx))?.snapshot).toBeUndefined();
  expect((await h.snapshot(EnvPromptDoc, id, ctx))?.snapshot?.cwd).toBe("/old");
});
