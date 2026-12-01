import type { ModelRef } from "@earendil-works/pi-durable";

import type { ClientCommand, ServerEvent } from "@/shared/protocol.ts";

import {
  applyServerEvent,
  createInitialSessionState,
  type ConnectionStatus,
  type SessionSnapshotState,
} from "./session-state.ts";

const PERMANENT_CLOSE_CODES = new Set([1002, 1008, 1009, 4003, 4004]);
const MAX_BACKOFF_MS = 10_000;
const HISTORY_PAGE_SIZE = 40;

export class PiSessionClient extends EventTarget {
  readonly #projectId: string;
  #state: SessionSnapshotState = createInitialSessionState();
  #socket: WebSocket | null = null;
  #closed = false;
  #reconnectTimer: number | null = null;
  #reconnectAttempt = 0;
  #pendingOpenConversationId: number | null = null;
  #awaitingNewConversation = false;

  constructor(projectId: string) {
    super();
    this.#projectId = projectId;
  }

  get state(): SessionSnapshotState {
    return this.#state;
  }

  connect(): void {
    this.#closed = false;
    this.#openSocket();
  }

  disconnect(): void {
    this.#closed = true;
    if (this.#reconnectTimer !== null) {
      window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#socket !== null) {
      try {
        this.#socket.close(1000, "Client closed");
      } catch {
        // Ignore already-closed socket.
      }
      this.#socket = null;
    }
    this.#setState({ ...this.#state, connection: "closed" });
  }

  openConversation(conversationId: number): void {
    this.#awaitingNewConversation = false;
    this.#pendingOpenConversationId = conversationId;
    this.#send({
      type: "conversation.open",
      requestId: crypto.randomUUID(),
      conversationId,
    });
  }

  startDraft(): void {
    const wasWatching =
      this.#state.activeConversationId !== null || this.#pendingOpenConversationId !== null;
    this.#awaitingNewConversation = false;
    this.#pendingOpenConversationId = null;
    this.#setState({
      ...this.#state,
      activeConversationId: null,
      view: null,
      olderEntries: [],
      oldestLoadedId: null,
      hasOlder: false,
      loadingOlder: false,
      error: null,
    });
    if (wasWatching && this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(
        JSON.stringify({
          type: "conversation.detach",
          requestId: crypto.randomUUID(),
        } satisfies ClientCommand),
      );
    }
  }

  submitPrompt(content: string, model?: ModelRef): boolean {
    const conversationId = this.#state.activeConversationId;
    const trimmed = content.trim();
    if (trimmed.length === 0) return false;
    if (conversationId === null) {
      this.#awaitingNewConversation = true;
      return this.#send({
        type: "prompt.submit",
        requestId: crypto.randomUUID(),
        ...(model === undefined ? {} : { model }),
        content: trimmed,
      });
    }
    return this.#send({
      type: "prompt.submit",
      requestId: crypto.randomUUID(),
      conversationId,
      content: trimmed,
    });
  }

  renameConversation(conversationId: number, title: string): boolean {
    const trimmed = title.trim();
    if (trimmed.length === 0) return false;
    return this.#send({
      type: "conversation.rename",
      requestId: crypto.randomUUID(),
      conversationId,
      title: trimmed,
    });
  }

  deleteConversation(conversationId: number): boolean {
    if (this.#pendingOpenConversationId === conversationId) {
      this.#pendingOpenConversationId = null;
    }
    return this.#send({
      type: "conversation.delete",
      requestId: crypto.randomUUID(),
      conversationId,
    });
  }

  abort(): void {
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) return;
    this.#send({
      type: "conversation.abort",
      requestId: crypto.randomUUID(),
      conversationId,
    });
  }

  loadOlderEntries(): void {
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null || this.#state.loadingOlder || !this.#state.hasOlder) return;
    const beforeId = this.#state.oldestLoadedId ?? this.#state.view?.entries[0]?.id;
    if (beforeId === undefined || beforeId <= 1) {
      this.#setState({ ...this.#state, hasOlder: false });
      return;
    }
    this.#setState({ ...this.#state, loadingOlder: true });
    this.#send({
      type: "conversation.entries",
      requestId: crypto.randomUUID(),
      conversationId,
      maxEntryId: beforeId - 1,
      order: "descending",
      limit: HISTORY_PAGE_SIZE,
    });
  }

  #wsUrl(): string {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}/api/projects/${encodeURIComponent(this.#projectId)}/ws`;
  }

  #openSocket(): void {
    if (this.#closed) return;
    const status: ConnectionStatus = this.#reconnectAttempt === 0 ? "connecting" : "reconnecting";
    this.#setState({ ...this.#state, connection: status });

    const socket = new WebSocket(this.#wsUrl());
    this.#socket = socket;

    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#reconnectAttempt = 0;
      this.#setState({ ...this.#state, connection: "connected", error: null });
      const targetConversation =
        this.#pendingOpenConversationId ?? this.#state.activeConversationId;
      if (targetConversation !== null) {
        this.openConversation(targetConversation);
      }
    });

    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || typeof event.data !== "string") return;
      try {
        const parsed = JSON.parse(event.data) as ServerEvent;
        if (parsed.type === "conversation.view") {
          if (this.#pendingOpenConversationId === null && !this.#awaitingNewConversation) {
            return;
          }
          this.#awaitingNewConversation = false;
          this.#pendingOpenConversationId = parsed.conversationId;
        } else if (parsed.type === "conversation.deleted") {
          if (this.#pendingOpenConversationId === parsed.conversationId) {
            this.#pendingOpenConversationId = null;
          }
        } else if (
          parsed.type === "command.result" &&
          parsed.command === "prompt.submit" &&
          !parsed.ok
        ) {
          this.#awaitingNewConversation = false;
        }
        this.#setState(applyServerEvent(this.#state, parsed));
      } catch {
        this.#setState({ ...this.#state, error: "收到无法解析的服务端消息。" });
      }
    });

    socket.addEventListener("close", (event) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      if (this.#closed) return;

      if (PERMANENT_CLOSE_CODES.has(event.code)) {
        const reason =
          event.code === 4003
            ? "你已被移出该项目。"
            : event.code === 4004
              ? "该项目已被删除。"
              : event.reason || "连接已关闭。";
        this.#setState({ ...this.#state, connection: "closed", error: reason });
        return;
      }

      const delay = Math.min(1000 * 2 ** this.#reconnectAttempt, MAX_BACKOFF_MS);
      this.#reconnectAttempt++;
      this.#setState({ ...this.#state, connection: "reconnecting" });
      this.#reconnectTimer = window.setTimeout(() => {
        this.#reconnectTimer = null;
        this.#openSocket();
      }, delay);
    });

    socket.addEventListener("error", () => {
      // The close handler manages reconnection.
    });
  }

  #send(command: ClientCommand): boolean {
    if (this.#socket?.readyState !== WebSocket.OPEN) {
      this.#setState({ ...this.#state, error: "当前未连接到实时会话，请稍候重试。" });
      return false;
    }
    this.#socket.send(JSON.stringify(command));
    return true;
  }

  #setState(next: SessionSnapshotState): void {
    this.#state = next;
    this.dispatchEvent(new Event("change"));
  }
}
