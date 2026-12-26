import { applyImmutable } from "@earendil-works/chord/delta";
import { assert, test, expect, vi } from "vitest";

import { ProjectView, type ProjectChange } from "@/server/project-view.ts";

test("rename is ID-relative even after hibernation; environment and topology invalidate separately", async () => {
  const model = new ProjectView();
  const conversations = vi.fn(async () => [
    { id: 21, rootId: 21, envGrantId: "local", title: "A", envCwd: undefined },
    { id: 42, rootId: 42, envGrantId: "local", title: "B" },
  ]);
  const grant = {
    id: "local",
    hostId: "host",
    alias: "Local",
    hostName: "localhost",
    defaultCwd: "/",
    grantedBy: "a",
    grantedByName: "A",
    online: true,
  };
  const environments = vi.fn(async () => [grant]);
  const source = {
    conversations,
    environments,
    defaults: () => ({ defaultEnvGrantId: "local", defaultThinkingLevel: "off" as const }),
  };
  const update = (change: ProjectChange) => model.update(change, source, true);
  const change = { id: 42, patch: { title: "new title" } };
  const cold = await update(change);
  expect(cold.delta?.conversationId).toBe(42);
  expect(conversations).not.toHaveBeenCalled();
  expect(environments).not.toHaveBeenCalled();
  const { snapshot } = await update("connect");
  await update("connect");
  const renamed = await update(change);
  assert(snapshot && renamed.snapshot && renamed.delta);
  expect(renamed.snapshot.conversations[0]).toBe(snapshot.conversations[0]);
  expect(applyImmutable(snapshot.conversations[1], renamed.delta.ops)).toEqual(
    renamed.snapshot.conversations[1],
  );
  expect(conversations).toHaveBeenCalledTimes(1);
  expect(environments).toHaveBeenCalledTimes(1);
  environments.mockResolvedValueOnce([{ ...grant, online: false }]);
  const env = await update("environments");
  expect(conversations).toHaveBeenCalledTimes(1);
  assert(env.snapshot && env.delta);
  expect(applyImmutable(renamed.snapshot, env.delta.ops)).toEqual(env.snapshot);
  const topology = await update("topology");
  assert(topology.snapshot && topology.delta);
  expect(applyImmutable(env.snapshot, topology.delta.ops)).toEqual(topology.snapshot);
  expect(environments).toHaveBeenCalledTimes(2);
});
