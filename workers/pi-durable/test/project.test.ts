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
  const update = (change: ProjectChange) => model.update(change, source);
  const change = { id: 42, patch: { title: "new title" } };
  const cold = await update(change);
  expect(cold).toMatchObject({ type: "session.ops", conversationId: 42 });
  expect(conversations).not.toHaveBeenCalled();
  expect(environments).not.toHaveBeenCalled();

  const connect = async () => {
    const view = await update("connect");
    assert(view.type === "session.snapshot");
    return view;
  };
  const initial = await connect();
  expect(await connect()).toBe(initial);
  const rename = await update(change);
  assert(rename.type === "session.ops");
  const renamed = await connect();
  expect(renamed.conversations[0]).toBe(initial.conversations[0]);
  expect(applyImmutable(initial.conversations[1], rename.ops)).toEqual(renamed.conversations[1]);
  expect(conversations).toHaveBeenCalledTimes(1);
  expect(environments).toHaveBeenCalledTimes(1);

  environments.mockResolvedValueOnce([{ ...grant, online: false }]);
  const env = await update("environments");
  assert(env.type === "session.ops");
  const offline = await connect();
  expect(applyImmutable(renamed, env.ops)).toEqual(offline);
  expect(conversations).toHaveBeenCalledTimes(1);
  const topology = await update("topology");
  assert(topology.type === "session.ops");
  expect(applyImmutable(offline, topology.ops)).toEqual(await connect());
  expect(conversations).toHaveBeenCalledTimes(2);
  expect(environments).toHaveBeenCalledTimes(2);
});
