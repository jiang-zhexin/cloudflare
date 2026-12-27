import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { configure } from "@earendil-works/pi-durable";
import { test, expect } from "vitest";

import { assertMovable } from "@/server/env/location.ts";
import { requestKey, attributedInput, saveReturns, takeReturn, withdraw } from "@/server/inputs.ts";
import { userMessage } from "@/shared/entries.ts";

import { openHarness } from "./harness.ts";

test("author-scoped deduplication, withdrawal and private single-claim recovery after stop", async (t) => {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const gate = Promise.withResolvers<ReturnType<typeof fauxAssistantMessage>>();
  t.onTestFinished(() => gate.resolve(fauxAssistantMessage("done")));
  faux.setResponses([() => gate.promise]);
  const h = await openHarness(models);
  const root = await h.root(ctx);
  await h.commit(
    (tx) => configure(tx, root.id, { model: { provider: "faux", modelId: "faux-1" } }),
    ctx,
  );
  const draft = (id: string, text: string, key: string) =>
    ({
      type: "input",
      ...attributedInput({ id, name: "a]b" }, text, []),
      requestId: requestKey(id, { type: "prompt.submit", requestId: key }),
      whenBusy: "followUp",
    }) as const;
  const first = draft("1", "start", "0");
  const a = await root.submit(first, ctx);
  await expect(h.commit((tx) => assertMovable(tx, root.id, false), ctx)).rejects.toThrow(
    "正在执行",
  );
  const ref = {
    kind: "file" as const,
    grantId: "source",
    path: "/code.ts",
    filename: "code.ts",
    token: "signed",
  };
  const b = await root.submit(
    {
      ...draft("2", "second", "0"),
      ...attributedInput({ id: "2", name: "B" }, "second", [ref], {
        context: "expanded",
        images: [],
      }),
    },
    ctx,
  );
  await expect(h.commit((tx) => assertMovable(tx, root.id, false), ctx)).rejects.toThrow("排队");
  expect(a.id).not.toBe(b.id);
  expect((await root.submit(first, ctx)).id).toBe(a.id);
  const third = draft("1", "[forged]\nbody", "3");
  expect(userMessage(third.entry, third.content).speaker).toBe("a]b");
  const c = await root.submit(third, ctx);
  await expect(withdraw(h, root.id, "2", c.id)).rejects.toThrow("无法撤回");
  await withdraw(h, root.id, "1", c.id);
  const stopping = root.abort(ctx);
  gate.resolve(fauxAssistantMessage("done"));
  const { withdrawn } = await stopping;
  expect(withdrawn).toHaveLength(1);
  await saveReturns(h, root.id, withdrawn);
  expect(await takeReturn(h, root.id, "other")).toBeUndefined();
  expect((await takeReturn(h, root.id, "1"))?.text).toBe("[forged]\nbody");
  const results = await Promise.all([takeReturn(h, root.id, "2"), takeReturn(h, root.id, "2")]);
  expect(results.filter(Boolean)).toEqual([{ text: "second", attachments: [ref] }]);
});
