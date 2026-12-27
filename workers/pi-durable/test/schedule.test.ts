import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createRegistry, AssistantEntry } from "@earendil-works/pi-durable";
import { assert, expect, onTestFinished, test, vi } from "vitest";

import {
  createScheduleRuntimeExtension,
  ScheduleDoc,
  type ScheduleDelivery,
} from "@/server/tools/schedule/runtime.ts";
import { ensureRunnerTask } from "@/server/tools/schedule/tool.ts";
import { ScheduleReportEntry, ScheduleTriggerEntry, scheduleTrigger } from "@/shared/entries.ts";

import { openHarness } from "./harness.ts";

async function setup(delivery: ScheduleDelivery, script?: string, replace = false) {
  const sandbox = new CodemodeSandbox();
  onTestFinished(() => sandbox.close());
  const { extension, runnerTask } = createScheduleRuntimeExtension(sandbox, {
    watchdog: async () => {
      if (replace)
        await h.commit(async (tx) => {
          const rec = (await tx.doc(ScheduleDoc, root.id)).schedules.a!;
          delete rec.script;
          rec.prompt = "replacement";
          await ensureRunnerTask(tx, runnerTask, rec);
        }, ctx);
      return undefined;
    },
  });
  const registry = createRegistry();
  registry.install(extension);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("done")]);
  const h = await openHarness(models, registry);
  const root = await h.root(ctx);
  await root.configure({ model: { provider: "faux", modelId: "faux-1" } }, ctx);
  const id = await h.commit(async (tx) => {
    const doc = await tx.doc(ScheduleDoc, root.id);
    const taskId = await tx.createTask(
      runnerTask,
      { scheduleId: "a" },
      { conversationId: root.id, ownership: { kind: "conversation" }, background: true },
    );
    doc.schedules.a = {
      id: "a",
      name: "job\nname",
      prompt: "check\nsecond line",
      delivery,
      mode: "once",
      pauseOnTrigger: false,
      store: {},
      status: "paused",
      taskId,
      createdAt: 1,
      updatedAt: 1,
      lastRunSeq: 0,
      checkCount: 0,
      triggerCount: 0,
      consecutiveErrors: 0,
      recentLogs: [],
      ...(script ? { script } : {}),
    };
    return taskId;
  }, ctx);
  const read = async () => (await h.snapshot(ScheduleDoc, root.id, ctx))?.schedules.a;
  h.resume();
  await vi.waitFor(async () => expect((await read())?.wakeKey).toBeDefined());
  await h.commit(async (tx) => {
    const rec = (await tx.doc(ScheduleDoc, root.id)).schedules.a!;
    rec.status = "active";
    rec.nextRunAt = 1;
    await ensureRunnerTask(tx, runnerTask, rec);
  }, ctx);
  const { state } = await h.waitForTask(id, ctx);
  expect(state.outcome.status).toBe("completed");
  await root.waitForIdle(ctx);
  const { items } = await root.entries({}, 10, undefined, ctx);
  return { items, record: await read() };
}

test("replacing a running watchdog discards its stale notification and store writes", async () => {
  const { items, record } = await setup(
    "notify",
    'store("key", 42); return { notify: "stale" }',
    true,
  );
  expect(items.filter(ScheduleReportEntry.is).map((entry) => entry.data.message)).toEqual([
    "replacement",
  ]);
  expect(record).toMatchObject({ store: {}, lastRunSeq: 2, checkCount: 1, triggerCount: 1 });
  expect(record?.store.key).toBeUndefined();
});

test("a wake preserves multiline prompt text separately from the schedule attribution", async () => {
  const { items, record } = await setup("wake");
  const entry = items.find(ScheduleTriggerEntry.is);
  const first = entry?.model?.[0];
  assert(entry && first?.role === "user");
  expect(scheduleTrigger(entry.data, first.content)).toMatchObject({
    name: "job\nname",
    text: "check\nsecond line",
  });
  expect(items.some(AssistantEntry.is)).toBe(true);
  expect(record).toMatchObject({ status: "completed", checkCount: 1, triggerCount: 1 });
});

test("watchdog notify overrides wake, persists store writes and never generates a reply", async () => {
  const { items, record } = await setup("wake", 'store("key", 42); return { notify: "ready" }');
  expect(items.find(ScheduleReportEntry.is)?.data).toMatchObject({ message: "ready", runSeq: 1 });
  expect(items.some(AssistantEntry.is)).toBe(false);
  expect(record).toMatchObject({ status: "completed", store: { key: 42 }, triggerCount: 1 });
});
