import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { diffRevisions } from "@earendil-works/chord/delta";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Conversation, ConversationView, WatchHandle } from "@earendil-works/pi-durable";

import {
  DEFAULT_INITIAL_WINDOW_ENTRIES,
  MAX_WINDOW_ENTRIES,
  type ServerEvent,
} from "@/shared/protocol.ts";

type Subscriber = { watchId: number; send?: (event: ServerEvent) => void; ready: Promise<void> };

export class ConversationFeed {
  readonly #subscribers = new Map<WebSocket, Subscriber>();
  readonly #ready: Promise<WatchHandle<ConversationView>>;
  #current!: ConversationView;

  constructor(
    conversation: Promise<Conversation>,
    project: (raw: ConversationView) => Promise<ConversationView>,
  ) {
    this.#ready = conversation.then(async (c) => {
      const watch = await c.watch(BACKGROUND_CONTEXT, {
        min: DEFAULT_INITIAL_WINDOW_ENTRIES,
        max: MAX_WINDOW_ENTRIES,
      });
      try {
        this.#current = await project(watch.value);
        watch.start(async (call) => {
          if (call.kind !== "value") return;
          const next = await project(call.value);
          const ops = diffRevisions(
            this.#current as unknown as JsonValue,
            next as unknown as JsonValue,
          );
          this.#current = next;
          if (!ops.length) return;
          for (const { watchId, send } of this.#subscribers.values())
            send?.({ type: "conversation.ops", conversationId: c.id, watchId, ops });
        });
        void watch.closed.then(() => {
          // A lost watch invalidates every subscriber's delta base. Reconnect for a new baseline.
          for (const socket of this.#subscribers.keys())
            socket.close(1011, "Conversation feed closed");
        });
        return watch;
      } catch (error) {
        await watch.stop();
        throw error;
      }
    });
  }

  get size() {
    return this.#subscribers.size;
  }
  pending(socket: WebSocket) {
    return this.#subscribers.get(socket)?.ready;
  }
  subscribe(socket: WebSocket, watchId: number, send: (event: ServerEvent) => void) {
    const ready = this.#ready.then(() => {
      if (this.#subscribers.get(socket) !== subscriber) return;
      send({
        type: "conversation.view",
        conversationId: this.#current.conversation.id,
        watchId,
        view: this.#current,
      });
      subscriber.send = send;
    });
    const subscriber: Subscriber = { watchId, ready };
    this.#subscribers.set(socket, subscriber);
    return ready;
  }
  remove(socket: WebSocket) {
    this.#subscribers.delete(socket);
  }
  async stop() {
    const watch = await this.#ready.catch(() => undefined);
    await watch?.stop();
  }
}
