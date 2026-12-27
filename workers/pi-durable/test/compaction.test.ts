import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, UserEntry } from "@earendil-works/pi-durable";
import { expect, test } from "vitest";

import { startCompaction } from "@/server/agent/compaction.ts";
import { compactionSummary } from "@/shared/entries.ts";

import { openHarness } from "./harness.ts";

const model = { provider: "faux", modelId: "faux-1" };

async function setup() {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const harness = await openHarness(models);
  const root = await harness.root(ctx);
  for (const content of ["old", "recent"]) {
    await root.submit(
      {
        type: "write",
        entry: { kind: UserEntry.kind, model: [{ role: "user", content, timestamp: 1 }] },
      },
      ctx,
    );
  }
  return { root, faux, start: () => startCompaction(harness, root) };
}

test("manual compaction distinguishes an unavailable model from a successful no-op", async () => {
  const { root, start } = await setup();
  await expect((await start()).completion).rejects.toThrow("可用模型");
  await root.configure({ model }, ctx);
  await expect((await start()).completion).rejects.toThrow("暂无可压缩");
  expect((await root.context(ctx)).entries.some(CompactionEntry.is)).toBe(false);
});

test("stopping an in-flight compaction is not reported as an empty context", async (t) => {
  const { root, faux, start } = await setup();
  await root.configure({ model, compaction: { keepRecentTokens: 1 } }, ctx);
  const gate = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const release = () => gate.resolve(fauxAssistantMessage("unused"));
  t.onTestFinished(release);
  faux.setResponses([() => gate.promise]);
  const { completion } = await start();
  const cancelled = expect(completion).rejects.toThrow("已取消");
  const abort = root.abort(ctx);
  release();
  await Promise.all([cancelled, abort]);
});

test("the Harness selects the cut with the model override and admits a single summary", async (t) => {
  const { root, faux, start } = await setup();
  await root.configure(
    { model, compaction: { modelOverrides: { "faux/faux-1": { keepRecentTokens: 1 } } } },
    ctx,
  );
  const gate = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  const answer = fauxAssistantMessage("condensed");
  t.onTestFinished(() => gate.resolve(answer));
  faux.setResponses([() => gate.promise]);
  const { completion } = await start();
  await expect(start()).rejects.toThrow("正在压缩");
  gate.resolve(answer);
  await completion;
  const { entries } = await root.context(ctx);
  expect(entries.filter(CompactionEntry.is).map(compactionSummary)).toEqual(["condensed"]);
});
