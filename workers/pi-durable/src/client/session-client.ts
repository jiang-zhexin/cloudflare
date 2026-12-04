import type { ModelRef } from "@earendil-works/pi-durable";

import type {
  ClientCommand,
  PromptImageInput,
  ServerEvent,
  ThinkingLevel,
} from "@/shared/protocol.ts";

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
  #state: SessionSnapshotState;
  #socket: WebSocket | null = null;
  #closed = false;
  #lifecycleController: AbortController | null = null;
  #reconnectTimer: number | null = null;
  #reconnectAttempt = 0;
  #pendingOpenConversationId: number | null = null;
  #pendingOpenRequestId: string | null = null;
  #awaitingNewRequestId: string | null = null;
  #awaitingNewPreviousId: number | null = null;

  constructor(projectId: string, initialConversationId: number | null = null) {
    super();
    this.#projectId = projectId;
    this.#pendingOpenConversationId = initialConversationId;
    this.#state = createInitialSessionState(initialConversationId);
  }

  get state(): SessionSnapshotState {
    return this.#state;
  }

  connect(): void {
    this.#closed = false;
    this.#bindLifecycleEvents();
    this.#openSocket();
  }

  disconnect(): void {
    this.#closed = true;
    this.#lifecycleController?.abort();
    this.#lifecycleController = null;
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

  #bindLifecycleEvents(): void {
    this.#lifecycleController?.abort();
    const controller = new AbortController();
    this.#lifecycleController = controller;
    const { signal } = controller;

    document.addEventListener(
      "visibilitychange",
      () => {
        if (document.visibilityState === "visible") {
          this.#reconnectNowIfNeeded();
        }
      },
      { signal },
    );
    window.addEventListener("online", () => this.#reconnectNowIfNeeded(), { signal });
    window.addEventListener(
      "pageshow",
      (event) => {
        if (event.persisted) {
          this.#reconnectNowIfNeeded();
        }
      },
      { signal },
    );
  }

  #reconnectNowIfNeeded(): void {
    if (this.#closed || this.#state.connection === "closed") return;
    if (
      this.#socket !== null &&
      (this.#socket.readyState === WebSocket.OPEN ||
        this.#socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    if (this.#reconnectTimer !== null) {
      window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#socket = null;
    this.#reconnectAttempt = Math.max(this.#reconnectAttempt, 1);
    this.#openSocket();
  }

  openConversation(conversationId: number): boolean {
    if (this.#closed || this.#state.connection === "closed") {
      this.#setState({ ...this.#state, error: "当前未连接到实时会话，请稍候重试。" });
      return false;
    }
    this.#awaitingNewRequestId = null;
    this.#awaitingNewPreviousId = null;
    this.#pendingOpenConversationId = conversationId;
    this.#pendingOpenRequestId = null;

    if (this.#socket?.readyState === WebSocket.OPEN) {
      const requestId = crypto.randomUUID();
      this.#pendingOpenRequestId = requestId;
      this.#setState({ ...this.#state, pendingConversationId: conversationId, error: null });
      this.#socket.send(
        JSON.stringify({
          type: "conversation.open",
          requestId,
          conversationId,
        } satisfies ClientCommand),
      );
      return true;
    }

    this.#setState({ ...this.#state, pendingConversationId: conversationId, error: null });
    return true;
  }

  startDraft(): void {
    const wasWatching =
      this.#state.activeConversationId !== null || this.#pendingOpenConversationId !== null;
    this.#awaitingNewRequestId = null;
    this.#awaitingNewPreviousId = null;
    this.#pendingOpenConversationId = null;
    this.#pendingOpenRequestId = null;
    this.#setState({
      ...this.#state,
      activeConversationId: null,
      pendingConversationId: null,
      view: null,
      olderEntries: [],
      oldestLoadedId: null,
      hasOlder: false,
      loadingOlder: false,
      tree: null,
      treeLoading: false,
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

  submitPrompt(
    content: string,
    model?: ModelRef,
    thinkingLevel?: ThinkingLevel,
    images?: readonly PromptImageInput[],
  ): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const conversationId = this.#state.activeConversationId;
    const trimmed = content.trim();
    const imageList = images && images.length > 0 ? [...images] : undefined;
    if (trimmed.length === 0 && imageList === undefined) return false;
    if (conversationId === null) {
      const requestId = crypto.randomUUID();
      this.#awaitingNewRequestId = requestId;
      this.#awaitingNewPreviousId = null;
      const sent = this.#send({
        type: "prompt.submit",
        requestId,
        ...(model === undefined ? {} : { model }),
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        ...(trimmed.length > 0 ? { content: trimmed } : {}),
        ...(imageList === undefined ? {} : { images: imageList }),
      });
      if (!sent) {
        this.#awaitingNewRequestId = null;
      }
      return sent;
    }
    return this.#send({
      type: "prompt.submit",
      requestId: crypto.randomUUID(),
      conversationId,
      ...(trimmed.length > 0 ? { content: trimmed } : {}),
      ...(imageList === undefined ? {} : { images: imageList }),
    });
  }

  createTavernConversation(options: {
    readonly cardJson: string;
    readonly greetingIndex?: number;
    readonly model?: ModelRef;
    readonly thinkingLevel?: ThinkingLevel;
  }): boolean {
    if (this.#state.activeConversationId !== null || this.#pendingOpenConversationId !== null) {
      return false;
    }
    const requestId = crypto.randomUUID();
    this.#awaitingNewRequestId = requestId;
    this.#awaitingNewPreviousId = null;
    const sent = this.#send({
      type: "tavern.create",
      requestId,
      cardJson: options.cardJson,
      ...(options.greetingIndex === undefined ? {} : { greetingIndex: options.greetingIndex }),
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
    });
    if (!sent) {
      this.#awaitingNewRequestId = null;
    }
    return sent;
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

  deleteConversation(conversationId: number, cascade = false): boolean {
    if (this.#pendingOpenConversationId === conversationId) {
      this.#pendingOpenConversationId = null;
      this.#pendingOpenRequestId = null;
      if (this.#state.pendingConversationId === conversationId) {
        this.#setState({ ...this.#state, pendingConversationId: null });
      }
    }
    return this.#send({
      type: "conversation.delete",
      requestId: crypto.randomUUID(),
      conversationId,
      ...(cascade ? { cascade: true } : {}),
    });
  }

  forkConversation(options: {
    readonly conversationId: number;
    readonly atEntryId?: number;
    readonly beforeEntryId?: number;
    readonly mode: "branch" | "fork";
    readonly title?: string;
    readonly initialPrompt?: string;
    readonly initialImages?: readonly PromptImageInput[];
  }): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const initialImages =
      options.initialImages && options.initialImages.length > 0
        ? [...options.initialImages]
        : undefined;
    const requestId = crypto.randomUUID();
    this.#awaitingNewRequestId = requestId;
    this.#awaitingNewPreviousId = this.#state.activeConversationId;
    const sent = this.#send({
      type: "conversation.fork",
      requestId,
      conversationId: options.conversationId,
      ...(options.atEntryId === undefined ? {} : { atEntryId: options.atEntryId }),
      ...(options.beforeEntryId === undefined ? {} : { beforeEntryId: options.beforeEntryId }),
      mode: options.mode,
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.initialPrompt === undefined ? {} : { initialPrompt: options.initialPrompt }),
      ...(initialImages === undefined ? {} : { initialImages }),
    });
    if (!sent) {
      this.#awaitingNewRequestId = null;
      this.#awaitingNewPreviousId = null;
    }
    return sent;
  }

  requestTree(conversationId: number): boolean {
    if (this.#socket?.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.#setState({ ...this.#state, treeLoading: true });
    return this.#send({
      type: "conversation.tree",
      requestId: crypto.randomUUID(),
      conversationId,
    });
  }

  setModel(model: ModelRef): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) return false;
    return this.#send({
      type: "conversation.model",
      requestId: crypto.randomUUID(),
      conversationId,
      model,
    });
  }

  setThinkingLevel(thinkingLevel: ThinkingLevel): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) return false;
    return this.#send({
      type: "conversation.thinking",
      requestId: crypto.randomUUID(),
      conversationId,
      thinkingLevel,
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
      const targetConversation =
        this.#pendingOpenConversationId ?? this.#state.activeConversationId;
      if (targetConversation !== null) {
        const requestId = crypto.randomUUID();
        this.#pendingOpenConversationId = targetConversation;
        this.#pendingOpenRequestId = requestId;
        this.#setState({
          ...this.#state,
          connection: "connected",
          pendingConversationId: targetConversation,
          error: null,
        });
        socket.send(
          JSON.stringify({
            type: "conversation.open",
            requestId,
            conversationId: targetConversation,
          } satisfies ClientCommand),
        );
      } else {
        this.#setState({ ...this.#state, connection: "connected", error: null });
      }
    });

    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || typeof event.data !== "string") return;
      try {
        const parsed = JSON.parse(event.data) as ServerEvent;
        if (parsed.type === "conversation.view") {
          const awaitingNew = this.#awaitingNewRequestId !== null;
          const isNewConversationView =
            awaitingNew && parsed.conversationId !== this.#awaitingNewPreviousId;
          const matchesPending = this.#pendingOpenConversationId === parsed.conversationId;
          const matchesRestoredActive =
            this.#pendingOpenConversationId === null &&
            this.#state.activeConversationId === parsed.conversationId;
          if (!isNewConversationView && !matchesPending && !matchesRestoredActive) {
            return;
          }
          // Only clear awaiting-new state once the NEW conversation's view arrives.
          // A #restoreViews() refresh for the previous conversation after DO wake-up must NOT clear it.
          if (isNewConversationView) {
            this.#awaitingNewRequestId = null;
            this.#awaitingNewPreviousId = null;
          }
          if (matchesPending || isNewConversationView) {
            this.#pendingOpenConversationId = null;
            this.#pendingOpenRequestId = null;
          }
        } else if (parsed.type === "conversation.deleted") {
          if (this.#pendingOpenConversationId === parsed.conversationId) {
            this.#pendingOpenConversationId = null;
            this.#pendingOpenRequestId = null;
          }
        } else if (parsed.type === "command.result") {
          if (parsed.command === "conversation.open") {
            if (parsed.requestId !== this.#pendingOpenRequestId) {
              return;
            }
            const failedConversationId = this.#pendingOpenConversationId;
            this.#pendingOpenRequestId = null;
            if (!parsed.ok) {
              this.#pendingOpenConversationId = null;
              const activeFailed =
                failedConversationId !== null &&
                this.#state.activeConversationId === failedConversationId;
              const nextState = applyServerEvent(this.#state, parsed);
              this.#setState({
                ...nextState,
                pendingConversationId: null,
                ...(activeFailed
                  ? {
                      activeConversationId: null,
                      view: null,
                      olderEntries: [],
                      oldestLoadedId: null,
                      hasOlder: false,
                      loadingOlder: false,
                    }
                  : {}),
              });
              return;
            }
          } else if (
            parsed.command === "prompt.submit" ||
            parsed.command === "conversation.fork" ||
            parsed.command === "tavern.create"
          ) {
            const matchesAwaiting = parsed.requestId === this.#awaitingNewRequestId;
            if (matchesAwaiting) {
              this.#awaitingNewRequestId = null;
              this.#awaitingNewPreviousId = null;
            }
            if (
              parsed.ok &&
              parsed.conversationId !== undefined &&
              (matchesAwaiting || parsed.command === "conversation.fork") &&
              this.#state.activeConversationId !== parsed.conversationId &&
              this.#pendingOpenConversationId !== parsed.conversationId
            ) {
              this.#setState(applyServerEvent(this.#state, parsed));
              this.openConversation(parsed.conversationId);
              return;
            }
          }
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
