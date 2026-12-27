import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { AgentDoc, InboxDoc, type SubmissionId } from "@earendil-works/pi-durable";
import { test, expect } from "vitest";

import { EnvPromptDoc } from "@/server/agent/remote-context.ts";
import { ConversationEnvDoc, moveConversation } from "@/server/env/location.ts";
import { ScheduleDoc } from "@/server/tools/schedule/runtime.ts";
import { EnvironmentEntry, environmentChange } from "@/shared/entries.ts";

import { openHarness } from "./harness.ts";

async function setup() {
  const h = await openHarness();
  const { id } = await h.root(ctx);
  const at = await h.commit(async (tx) => {
    (await tx.doc(ConversationEnvDoc, id)).grantId = "source";
    (await tx.doc(AgentDoc, id)).cwd = "/old";
    (await tx.doc(EnvPromptDoc, id)).snapshot = {
      envId: "source",
      cwd: "/old",
      skills: [],
      contextFiles: [],
    };
    return tx.appendEntry(id, { kind: "test" });
  }, ctx);
  const move = ({ conversationId = id, bash = false, cwd = "/new" } = {}) =>
    h.commit(
      (tx) =>
        moveConversation(tx, conversationId, {
          target: { id: "destination", cwd },
          author: { id: "a", name: "A" },
          names: [{ id: "destination", alias: "armbian" }],
          revision: 0,
          bash,
        }),
      ctx,
    );
  return { h, id, at, move };
}

test("only one switch from the same revision commits, replacing cwd and invalidating the old prompt", async () => {
  const { h, id, move } = await setup();
  const paths = ["/first", "/second"];
  const results = await Promise.allSettled(paths.map((cwd) => move({ cwd })));
  const committed = paths.filter((_, i) => results[i]?.status === "fulfilled");
  expect(committed).toHaveLength(1);
  expect(await h.snapshot(ConversationEnvDoc, id, ctx)).toMatchObject({
    grantId: "destination",
    revision: 1,
  });
  expect((await h.snapshot(AgentDoc, id, ctx))?.cwd).toBe(committed[0]);
  expect((await h.snapshot(EnvPromptDoc, id, ctx))?.snapshot).toBeUndefined();
  const { items } = await h.commit((tx) => tx.scanEntries({ conversationId: id }, 10), ctx);
  const moves = items.filter(EnvironmentEntry.is);
  expect(moves).toHaveLength(1);
  expect(moves[0]?.model?.[0]?.content).toContain(committed[0]);
  expect(environmentChange(moves[0]!.data, [])).toContain("armbian");
});

test("bash and a queued input each block a switch without an active generation", async () => {
  const { h, id, move } = await setup();
  await expect(move({ bash: true })).rejects.toThrow();
  await h.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, id);
    inbox.items.push({ id: 1 as SubmissionId, mode: "followUp", content: "pending" });
  }, ctx);
  await expect(move()).rejects.toThrow();
  expect((await h.snapshot(ConversationEnvDoc, id, ctx))?.grantId).toBe("source");
  expect((await h.snapshot(EnvPromptDoc, id, ctx))?.snapshot?.cwd).toBe("/old");
});

test("a paused schedule blocks relocation but is not inherited by a fork", async () => {
  const { h, id, at, move } = await setup();
  await h.commit(async (tx) => {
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
  }, ctx);
  await expect(move()).rejects.toThrow();
  const fork = await h.commit(
    (tx) => tx.forkConversation(id, at.id, { ownership: { kind: "ownerless" } }),
    ctx,
  );
  expect((await h.snapshot(EnvPromptDoc, fork.id, ctx))?.snapshot).toBeUndefined();
  await move({ conversationId: fork.id });
  expect((await h.snapshot(EnvPromptDoc, id, ctx))?.snapshot?.cwd).toBe("/old");
});
