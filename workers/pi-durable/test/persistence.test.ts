import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  Harness,
  createRegistry,
  SystemEntry,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { test, expect } from "vitest";

import { saveReturns, takeReturn, attributedInput } from "@/server/inputs.ts";

test("private returns survive SQLite reopen, do not fork, and stay consumed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-returns-"));
  const open = async () =>
    Harness.open(
      await openNodeSqliteStorage(join(directory, "test.sqlite")),
      { models: createModels(), registry: createRegistry() },
      ctx,
    );
  let h: Harness | undefined;
  try {
    h = await open();
    const root = await h.root(ctx);
    const image = {
      grantId: "a",
      path: "/a/image.png",
      filename: "image.png",
      digest: "abc",
      kind: "upload" as const,
      size: 3,
      token: "token",
    };
    const input = attributedInput({ id: "a", name: "A" }, "recover", [image]);
    await saveReturns(h, root.id, [
      { ...input, mode: "followUp", id: 101 as SubmissionId },
      {
        ...attributedInput({ id: "a", name: "A" }, "later", []),
        mode: "steer",
        id: 102 as SubmissionId,
      },
    ]);
    const at = await h.commit(
      (tx) =>
        tx.appendEntry(SystemEntry, root.id, {
          model: [{ role: "system", content: "test", timestamp: 1 }],
        }),
      ctx,
    );
    const fork = await h.commit(
      (tx) => tx.forkConversation(root.id, at.id, { ownership: { kind: "ownerless" } }),
      ctx,
    );
    await h.close(ctx);
    h = await open();
    expect(await takeReturn(h, fork.id, "a")).toBeUndefined();
    expect(await takeReturn(h, root.id, "b")).toBeUndefined();
    expect(await takeReturn(h, root.id, "a")).toEqual({ text: "later", attachments: [] });
    expect(await takeReturn(h, root.id, "a")).toEqual({ text: "recover", attachments: [image] });
    await h.close(ctx);
    h = await open();
    expect(await takeReturn(h, root.id, "a")).toBeUndefined();
  } finally {
    await h?.close(ctx);
    await rm(directory, { recursive: true, force: true });
  }
});
