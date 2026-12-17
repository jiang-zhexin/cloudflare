import type { ModelRef } from "@earendil-works/pi-durable";

import {
  DEFAULT_INITIAL_WINDOW_ENTRIES,
  MAX_ENTRY_PAGE,
  type ClientCommand,
  type FileSearchResultPayload,
  type PromptImageInput,
  type PromptWhenBusy,
  type ServerEvent,
  type ThinkingLevel,
} from "@/shared/protocol.ts";

import {
  applyServerEvent,
  computeNewestEntryId,
  createInitialSessionState,
  mergeEntryLists,
  type CachedConversationEntries,
  type ConnectionStatus,
  type SessionSnapshotState,
} from "./session-state.ts";

const PERMANENT_CLOSE_CODES = new Set([1002, 1008, 1009, 4003, 4004]);
const MAX_BACKOFF_MS = 10_000;
const HISTORY_PAGE_SIZE = 30;
const MAX_CACHED_CONVERSATIONS = 20;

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
  #activeWatchId: number | null = null;
  readonly #conversationCache = new Map<number, CachedConversationEntries>();
  readonly #pendingFileSearches = new Map<
    string,
    { readonly resolve: (result: FileSearchResultPayload | null) => void; readonly timer: number }
  >();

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
    this.#rejectAllFileSearches();
    this.#setState({ ...this.#state, connection: "closed", activeBash: null });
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
    this.#saveActiveToCache();
    this.#awaitingNewRequestId = null;
    this.#awaitingNewPreviousId = null;
    this.#pendingOpenConversationId = conversationId;
    this.#pendingOpenRequestId = null;

    if (this.#socket?.readyState === WebSocket.OPEN) {
      const requestId = crypto.randomUUID();
      this.#pendingOpenRequestId = requestId;
      this.#setState({ ...this.#state, pendingConversationId: conversationId, error: null });
      this.#socket.send(JSON.stringify(this.#buildOpenCommand(conversationId, requestId)));
      return true;
    }

    this.#setState({ ...this.#state, pendingConversationId: conversationId, error: null });
    return true;
  }

  startDraft(): void {
    const wasWatching =
      this.#state.activeConversationId !== null || this.#pendingOpenConversationId !== null;
    this.#saveActiveToCache();
    this.#awaitingNewRequestId = null;
    this.#awaitingNewPreviousId = null;
    this.#pendingOpenConversationId = null;
    this.#pendingOpenRequestId = null;
    this.#activeWatchId = null;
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
      activeBash: null,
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
    env?: { readonly grantId: string | null; readonly cwd?: string | null },
    whenBusy: PromptWhenBusy = "steer",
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
        whenBusy,
        ...(model === undefined ? {} : { model }),
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        ...(env === undefined ? {} : { envGrantId: env.grantId }),
        ...(env?.cwd === undefined ? {} : { envCwd: env.cwd }),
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
      whenBusy,
      conversationId,
      ...(trimmed.length > 0 ? { content: trimmed } : {}),
      ...(imageList === undefined ? {} : { images: imageList }),
    });
  }

  setConversationEnv(envGrantId: string | null, envCwd?: string | null): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) return false;
    return this.#send({
      type: "conversation.env",
      requestId: crypto.randomUUID(),
      conversationId,
      envGrantId,
      ...(envCwd === undefined ? {} : { envCwd }),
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
    readonly clearEnv?: boolean;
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
      ...(options.clearEnv ? { clearEnv: true } : {}),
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

  execBash(
    command: string,
    excludeFromContext: boolean,
    model?: ModelRef,
    thinkingLevel?: ThinkingLevel,
    env?: { readonly grantId: string | null; readonly cwd?: string | null },
  ): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const trimmed = command.trim();
    if (trimmed.length === 0) return false;
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) {
      const requestId = crypto.randomUUID();
      this.#awaitingNewRequestId = requestId;
      this.#awaitingNewPreviousId = null;
      const sent = this.#send({
        type: "bash.exec",
        requestId,
        ...(model === undefined ? {} : { model }),
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        ...(env === undefined ? {} : { envGrantId: env.grantId }),
        ...(env?.cwd === undefined ? {} : { envCwd: env.cwd }),
        command: trimmed,
        excludeFromContext,
      });
      if (!sent) {
        this.#awaitingNewRequestId = null;
      }
      return sent;
    }
    return this.#send({
      type: "bash.exec",
      requestId: crypto.randomUUID(),
      conversationId,
      command: trimmed,
      excludeFromContext,
    });
  }

  abortBash(): boolean {
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) return false;
    return this.#send({
      type: "bash.abort",
      requestId: crypto.randomUUID(),
      conversationId,
    });
  }

  searchFiles(options: {
    readonly query: string;
    readonly limit?: number;
    readonly envGrantId?: string;
    readonly envCwd?: string | null;
  }): Promise<FileSearchResultPayload | null> {
    if (this.#socket?.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null && !options.envGrantId) {
      return Promise.resolve(null);
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        if (this.#pendingFileSearches.delete(requestId)) {
          resolve(null);
        }
      }, 5_000);
      this.#pendingFileSearches.set(requestId, { resolve, timer });
      const payload: ClientCommand = {
        type: "env.fileSearch",
        requestId,
        ...(conversationId === null
          ? {
              ...(options.envGrantId === undefined ? {} : { envGrantId: options.envGrantId }),
              ...(options.envCwd === undefined ? {} : { envCwd: options.envCwd }),
            }
          : { conversationId }),
        query: options.query,
        ...(options.limit === undefined ? {} : { limit: options.limit }),
      };
      try {
        this.#socket?.send(JSON.stringify(payload));
      } catch {
        window.clearTimeout(timer);
        this.#pendingFileSearches.delete(requestId);
        resolve(null);
      }
    });
  }

  compactConversation(): boolean {
    if (
      this.#pendingOpenConversationId !== null &&
      this.#state.activeConversationId !== this.#pendingOpenConversationId
    ) {
      return false;
    }
    const conversationId = this.#state.activeConversationId;
    if (conversationId === null) return false;
    return this.#send({
      type: "conversation.compact",
      requestId: crypto.randomUUID(),
      conversationId,
    });
  }

  loadOlderEntries(limit: number = HISTORY_PAGE_SIZE): boolean {
    const conversationId = this.#state.activeConversationId;
    if (
      conversationId === null ||
      this.#state.loadingOlder ||
      !this.#state.hasOlder ||
      this.#socket?.readyState !== WebSocket.OPEN
    ) {
      return false;
    }
    const beforeId = this.#state.oldestLoadedId ?? this.#state.view?.entries[0]?.id;
    if (beforeId === undefined || beforeId <= 1) {
      this.#setState({ ...this.#state, hasOlder: false });
      return false;
    }
    const clampedLimit = Math.max(1, Math.min(MAX_ENTRY_PAGE, Math.trunc(limit)));
    this.#setState({ ...this.#state, loadingOlder: true });
    const sent = this.#send({
      type: "conversation.entries",
      requestId: crypto.randomUUID(),
      conversationId,
      maxEntryId: beforeId - 1,
      order: "descending",
      limit: clampedLimit,
    });
    if (!sent) {
      this.#setState({ ...this.#state, loadingOlder: false });
      return false;
    }
    return true;
  }

  #openSocket(): void {
    if (this.#closed) return;
    const status: ConnectionStatus = this.#reconnectAttempt === 0 ? "connecting" : "reconnecting";
    this.#setState({ ...this.#state, connection: status });

    const socket = new WebSocket(`/api/projects/${encodeURIComponent(this.#projectId)}/ws`);
    this.#socket = socket;

    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#reconnectAttempt = 0;
      this.#saveActiveToCache();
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
        socket.send(JSON.stringify(this.#buildOpenCommand(targetConversation, requestId)));
      } else {
        this.#setState({ ...this.#state, connection: "connected", error: null });
      }
    });

    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || typeof event.data !== "string") return;
      try {
        const parsed = JSON.parse(event.data) as ServerEvent;
        if (parsed.type === "conversation.ops") {
          if (
            this.#activeWatchId === null ||
            parsed.watchId !== this.#activeWatchId ||
            this.#state.activeConversationId !== parsed.conversationId
          ) {
            return;
          }
          const prevViewEntries = this.#state.view?.entries;
          const prevOlderEntries = this.#state.olderEntries;
          const nextState = applyServerEvent(this.#state, parsed);
          this.#setState(nextState);
          if (
            nextState.view?.entries !== prevViewEntries ||
            nextState.olderEntries !== prevOlderEntries
          ) {
            this.#saveActiveToCache();
          }
          return;
        }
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
          if (
            this.#state.activeConversationId !== null &&
            this.#state.activeConversationId !== parsed.conversationId
          ) {
            this.#saveActiveToCache();
          }
          if (isNewConversationView) {
            this.#awaitingNewRequestId = null;
            this.#awaitingNewPreviousId = null;
          }
          if (matchesPending || isNewConversationView) {
            this.#pendingOpenConversationId = null;
            this.#pendingOpenRequestId = null;
          }
          this.#activeWatchId = parsed.watchId;
          const cached = this.#getCachedConversation(parsed.conversationId);
          this.#setState(applyServerEvent(this.#state, parsed, cached));
          this.#saveActiveToCache();
          return;
        } else if (parsed.type === "conversation.deleted") {
          this.#conversationCache.delete(parsed.conversationId);
          if (this.#pendingOpenConversationId === parsed.conversationId) {
            this.#pendingOpenConversationId = null;
            this.#pendingOpenRequestId = null;
          }
          if (this.#state.activeConversationId === parsed.conversationId) {
            this.#activeWatchId = null;
          }
        } else if (parsed.type === "command.result") {
          if (parsed.command === "env.fileSearch") {
            const pending = this.#pendingFileSearches.get(parsed.requestId);
            if (pending !== undefined) {
              window.clearTimeout(pending.timer);
              this.#pendingFileSearches.delete(parsed.requestId);
              pending.resolve(parsed.ok ? (parsed.fileSearch ?? null) : null);
            }
            return;
          }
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
              if (activeFailed) {
                this.#activeWatchId = null;
              }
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
            parsed.command === "bash.exec"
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
        const nextState = applyServerEvent(this.#state, parsed);
        this.#setState(nextState);
        if (
          parsed.type === "command.result" &&
          parsed.ok &&
          parsed.command === "conversation.entries"
        ) {
          this.#saveActiveToCache();
        }
      } catch {
        this.#setState({ ...this.#state, error: "收到无法解析的服务端消息。" });
      }
    });

    socket.addEventListener("close", (event) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#rejectAllFileSearches();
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

  #buildOpenCommand(conversationId: number, requestId: string): ClientCommand {
    const cached = this.#getCachedConversation(conversationId);
    const afterEntryId = cached?.newestEntryId ?? undefined;
    return {
      type: "conversation.open",
      requestId,
      conversationId,
      windowMin: DEFAULT_INITIAL_WINDOW_ENTRIES,
      ...(afterEntryId === undefined ? {} : { afterEntryId }),
    };
  }

  #getCachedConversation(conversationId: number): CachedConversationEntries | undefined {
    const entry = this.#conversationCache.get(conversationId);
    if (entry === undefined) return undefined;
    // Touch LRU order.
    this.#conversationCache.delete(conversationId);
    this.#conversationCache.set(conversationId, entry);
    return entry;
  }

  #saveActiveToCache(): void {
    const convId = this.#state.activeConversationId;
    const view = this.#state.view;
    if (convId === null || view === null) return;

    const entries = mergeEntryLists(this.#state.olderEntries, view.entries);
    const newestEntryId = computeNewestEntryId(view, this.#state.olderEntries);
    const oldestLoadedId = entries[0]?.id ?? this.#state.oldestLoadedId;

    this.#conversationCache.delete(convId);
    this.#conversationCache.set(convId, {
      entries,
      oldestLoadedId,
      newestEntryId,
      hasOlder: this.#state.hasOlder,
    });

    while (this.#conversationCache.size > MAX_CACHED_CONVERSATIONS) {
      const oldestKey = this.#conversationCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.#conversationCache.delete(oldestKey);
    }
  }

  #rejectAllFileSearches(): void {
    for (const pending of this.#pendingFileSearches.values()) {
      window.clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.#pendingFileSearches.clear();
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
