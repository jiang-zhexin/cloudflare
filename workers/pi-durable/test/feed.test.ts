import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { applyImmutable } from "@earendil-works/chord/delta";
import { SystemEntry, type Conversation, type ConversationView } from "@earendil-works/pi-durable";
import { test, expect, vi, assert } from "vitest";

import { ConversationFeed } from "@/server/conversation-feed.ts";
import type { ServerEvent } from "@/shared/protocol.ts";

import { openHarness } from "./harness.ts";

// The feed only uses the socket as an identity and to signal a lost watch.
function reader() {
  const socket = new EventTarget() as WebSocket;
  socket.close = vi.fn();
  const messages: ServerEvent[] = [];
  const updated = Promise.withResolvers<void>();
  return {
    socket,
    messages,
    updated: updated.promise,
    send(event: ServerEvent) {
      messages.push(event);
      if (event.type === "conversation.ops") updated.resolve();
    },
  };
}

test("ten readers share one watch, including a late join during projection", async () => {
  const harness = await openHarness();
  const root = await harness.root(ctx);
  const watch = vi.spyOn(root, "watch");
  const projecting = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const project = vi.fn(async (view: ConversationView) => {
    if (view.entries.length) {
      projecting.resolve();
      await gate.promise;
    }
    return view;
  });
  const feed = new ConversationFeed(Promise.resolve(root), project);
  const readers = Array.from({ length: 10 }, reader);
  const join = ({ socket, send }: ReturnType<typeof reader>, id: number) =>
    feed.subscribe(socket, id, send);
  await Promise.all(readers.slice(0, 9).map(join));
  await harness.commit(
    (tx) =>
      tx.appendEntry(SystemEntry, root.id, {
        model: [{ role: "system", content: "update", timestamp: 1 }],
      }),
    ctx,
  );
  await projecting.promise;
  await join(readers[9]!, 9);
  gate.resolve();
  await Promise.all(readers.map((r) => r.updated));
  expect(watch).toHaveBeenCalledOnce();
  expect(project).toHaveBeenCalledTimes(2);
  const next = project.mock.calls[1]?.[0];
  for (const [id, { socket, messages }] of readers.entries()) {
    const [base, delta] = messages;
    assert(base?.type === "conversation.view" && delta?.type === "conversation.ops");
    expect(base.watchId).toBe(id);
    expect(delta.watchId).toBe(id);
    expect(applyImmutable(base.view, delta.ops)).toEqual(next);
    feed.remove(socket);
  }
  expect(feed.size).toBe(0);
  const handle = await watch.mock.results[0]?.value;
  assert(handle);
  await feed.stop();
  await handle.closed;
});

test("leaving during initialization cannot resurrect a subscription", async () => {
  const harness = await openHarness();
  const gate = Promise.withResolvers<Conversation>();
  const { socket, send, messages } = reader();
  const feed = new ConversationFeed(gate.promise, async (v) => v);
  const joined = feed.subscribe(socket, 2, send);
  feed.remove(socket);
  gate.resolve(harness.root(ctx));
  await joined;
  await feed.stop();
  expect(messages).toHaveLength(0);
});
