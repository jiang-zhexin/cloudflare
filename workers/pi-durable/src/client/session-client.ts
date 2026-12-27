import { applyImmutable } from "@earendil-works/chord/delta";
import type { ModelRef } from "@earendil-works/pi-durable";

import {
  type ClientCommand,
  type CommandResult,
  type ReturnedInput,
  type FileSearchResultPayload,
  type ServerEvent,
  type ThinkingLevel,
} from "@/shared/protocol.ts";

import { ConversationModel, type Gap } from "./conversation-model.ts";
import {
  createInitialSessionState,
  isCompacting,
  type SessionSnapshotState,
} from "./session-state.ts";

const PERMANENT_CLOSE_CODES = new Set([1002, 1008, 1009, 4003, 4004]);
const MAX_BACKOFF_MS = 10_000;
// Bound retained histories; active streams only own the current model.
const MAX_CACHED_CONVERSATIONS = 20;

type Input<T extends ClientCommand = ClientCommand> = T extends ClientCommand
  ? Omit<T, "requestId">
  : never;
type Of<K extends ClientCommand["type"]> = Extract<Input, { type: K }>;
type Success = Extract<CommandResult, { ok: true }>;
type Outputs = {
  "conversation.entries": "page";
  "conversation.tree": "tree";
  "env.fileSearch": "fileSearch";
  "prompt.submit": "conversationId";
  "conversation.fork": "conversationId";
  "bash.exec": "conversationId";
};
type Result<K> = K extends keyof Outputs ? Success & Required<Pick<Success, Outputs[K]>> : Success;
export class Disconnected extends Error {
  constructor() {
    super("连接中断，未收到确认。请核对对话后再决定是否重试。");
  }
}

export class PiSessionClient extends EventTarget {
  readonly #projectId: string;
  #state: SessionSnapshotState;
  #socket: WebSocket | null = null;
  #closed = false;
  #lifecycleController: AbortController | null = null;
  #reconnectTimer: number | null = null;
  #reconnectAttempt = 0;
  #watchId: number | undefined;
  #navigation = 0;
  #treeRequest = 0;
  #model: ConversationModel | undefined;
  readonly #models = new Map<number, ConversationModel>();
  readonly #pending = new Map<
    string,
    { command: string; resolve: (result: Success) => void; reject: (error: Error) => void }
  >();

  constructor(projectId: string, initialConversationId: number | null = null) {
    super();
    this.#projectId = projectId;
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
    this.#rejectPending();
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
    this.#rejectPending();
    this.#reconnectAttempt = Math.max(this.#reconnectAttempt, 1);
    this.#openSocket();
  }

  #request<C extends Input>(
    command: C,
    requestId = crypto.randomUUID() as string,
  ): Promise<Result<C["type"]>> {
    const socket = this.#socket;
    if (socket?.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error("未连接到实时对话，请稍后重试。"));
    if (this.#pending.has(requestId)) return Promise.reject(new Error("消息正在发送。"));
    const pending = Promise.withResolvers<Success>();
    this.#pending.set(requestId, { command: command.type, ...pending });
    try {
      socket.send(JSON.stringify({ ...command, requestId }));
    } catch {
      this.#pending.delete(requestId);
      pending.reject(new Disconnected());
    }
    return pending.promise as Promise<Result<C["type"]>>;
  }

  #rejectPending() {
    for (const p of this.#pending.values()) p.reject(new Disconnected());
    this.#pending.clear();
  }

  #command(command: Input) {
    const nav = this.#navigation;
    void this.#request(command).then(
      () => {
        if (nav === this.#navigation && this.#state.error) this.#update({ error: null });
      },
      (e: Error) => {
        if (nav === this.#navigation) this.#update({ error: e.message });
      },
    );
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  openConversation(conversationId: number) {
    if (this.#closed || this.#state.connection === "closed") return;
    const nav = ++this.#navigation;
    this.#update({
      pendingConversationId: conversationId,
      error: null,
      treeLoading: false,
      compactPending: false,
    });
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    void this.#request({ type: "conversation.open", conversationId }).catch((e: Error) => {
      if (nav !== this.#navigation || e instanceof Disconnected) return;
      if (this.#state.activeConversationId === conversationId) this.startDraft();
      this.#update({ pendingConversationId: null, error: e.message });
    });
  }

  startDraft() {
    const watching = this.#model || this.#state.pendingConversationId !== null;
    this.#navigation++;
    this.#watchId = undefined;
    this.#model = undefined;
    this.#update({
      activeConversationId: null,
      pendingConversationId: null,
      view: null,
      items: [],
      hasOlder: false,
      loadingOlder: false,
      tree: null,
      treeLoading: false,
      compactPending: false,
      activeBash: null,
      error: null,
    });
    if (watching && this.#socket?.readyState === WebSocket.OPEN)
      this.#command({ type: "conversation.detach" });
  }

  /** An acknowledgment, not a successful socket write, finishes a send. */
  async submit(
    command: Of<"prompt.submit" | "conversation.fork" | "bash.exec">,
    requestId: string,
  ) {
    const nav = this.#navigation;
    const result = await this.#request(command, requestId);
    if (
      nav === this.#navigation &&
      (command.type === "conversation.fork" || command.conversationId === undefined)
    )
      this.openConversation(result.conversationId);
    else if (nav === this.#navigation && this.#state.error) this.#update({ error: null });
  }

  envRevision(id: number | null | undefined) {
    return this.#state.conversations.find((row) => row.id === id)?.envRevision ?? 0;
  }
  forkConversation(options: Omit<Of<"conversation.fork">, "type">) {
    const nav = this.#navigation;
    void this.submit(
      {
        type: "conversation.fork",
        envRevision: this.envRevision(options.conversationId),
        ...options,
      },
      crypto.randomUUID(),
    ).catch((e: Error) => {
      if (nav === this.#navigation) this.#update({ error: e.message });
    });
  }

  renameConversation(conversationId: number, title: string) {
    return this.#command({ type: "conversation.rename", conversationId, title: title.trim() });
  }
  deleteConversation(conversationId: number, cascade = false) {
    return this.#command({ type: "conversation.delete", conversationId, cascade });
  }
  #active() {
    return this.#state.pendingConversationId === null ? this.#state.activeConversationId : null;
  }
  setConversationEnv(envGrantId: string, envCwd?: string | null) {
    const conversationId = this.#active();
    return (
      conversationId !== null &&
      this.#command({
        type: "conversation.env",
        conversationId,
        envGrantId,
        envCwd,
        envRevision: this.envRevision(conversationId),
      })
    );
  }
  setModel(model: ModelRef) {
    const conversationId = this.#active();
    return (
      conversationId !== null &&
      this.#command({ type: "conversation.model", conversationId, model })
    );
  }
  setThinkingLevel(thinkingLevel: ThinkingLevel) {
    const conversationId = this.#active();
    return (
      conversationId !== null &&
      this.#command({ type: "conversation.thinking", conversationId, thinkingLevel })
    );
  }
  abort() {
    const conversationId = this.#active();
    if (conversationId !== null) this.#command({ type: "conversation.abort", conversationId });
  }
  abortBash() {
    const conversationId = this.#active();
    if (conversationId !== null) this.#command({ type: "bash.abort", conversationId });
  }
  async compactConversation() {
    const conversationId = this.#active();
    if (conversationId === null || isCompacting(this.#state)) return;
    const nav = this.#navigation;
    this.#update({ compactPending: true, error: null });
    try {
      await this.#request({ type: "conversation.compact", conversationId });
      if (nav === this.#navigation) this.#update({ compactPending: false });
    } catch (e) {
      if (nav === this.#navigation)
        this.#update({
          compactPending: false,
          error: e instanceof Disconnected ? this.#state.error : (e as Error).message,
        });
    }
  }

  async requestTree(conversationId: number) {
    if (this.#socket?.readyState !== WebSocket.OPEN) return;
    const seq = ++this.#treeRequest;
    const nav = this.#navigation;
    this.#update({ treeLoading: true });
    try {
      const { tree } = await this.#request({ type: "conversation.tree", conversationId });
      if (seq === this.#treeRequest && nav === this.#navigation)
        this.#update({ tree, treeLoading: false });
    } catch (e) {
      if (seq === this.#treeRequest && nav === this.#navigation)
        this.#update({ treeLoading: false, error: (e as Error).message });
    }
  }

  async searchFiles(
    options: Omit<Of<"env.fileSearch">, "type" | "conversationId">,
  ): Promise<FileSearchResultPayload | null> {
    const conversationId = this.#active();
    const requestId = crypto.randomUUID();
    // The environment request times out on the server first.
    const timer = window.setTimeout(() => {
      this.#pending.get(requestId)?.reject(new Error("搜索超时"));
      this.#pending.delete(requestId);
    }, 5000);
    try {
      const result = await this.#request(
        { type: "env.fileSearch", ...options, conversationId: conversationId ?? undefined },
        requestId,
      );
      return result.fileSearch;
    } catch {
      return null;
    } finally {
      window.clearTimeout(timer);
    }
  }

  loadOlderEntries(gap?: Gap) {
    return this.#load((model) => model.load(gap));
  }
  reveal(entry: number) {
    return this.#load((model) => model.reveal(entry));
  }
  async #load(load: (model: ConversationModel) => Promise<void>) {
    const model = this.#model;
    if (!model) return;
    this.#update({ loadingOlder: true, error: null });
    try {
      await load(model);
      if (this.#model === model) this.#update({ ...model.current(), loadingOlder: false });
    } catch (e) {
      if (this.#model === model) this.#update({ loadingOlder: false, error: (e as Error).message });
    }
  }

  withdraw(submissionId: number) {
    const conversationId = this.#active();
    if (conversationId !== null)
      this.#command({ type: "conversation.withdraw", conversationId, submissionId });
  }

  onReturn?: (conversationId: number, input: ReturnedInput) => void;
  async #takeReturns(conversationId: number) {
    try {
      while (this.onReturn && this.#active() === conversationId) {
        const { returned } = await this.#request({
          type: "conversation.takeReturn",
          conversationId,
        });
        if (!returned) return;
        this.onReturn(conversationId, returned);
      }
    } catch (e) {
      if (!(e instanceof Disconnected)) this.#update({ error: (e as Error).message });
    }
  }

  #receive(event: ServerEvent) {
    const state = this.#state;
    switch (event.type) {
      case "command.result": {
        const pending = this.#pending.get(event.requestId);
        if (pending?.command !== event.command) return;
        this.#pending.delete(event.requestId);
        if (event.ok) pending.resolve(event);
        else pending.reject(new Error(event.error.message));
        return;
      }
      case "session.ops": {
        const { conversationId, ops } = event;
        if (conversationId !== undefined) {
          const index = state.conversations.findIndex((c) => c.id === conversationId);
          const summary = state.conversations[index];
          if (summary)
            this.#update({
              conversations: state.conversations.with(index, applyImmutable(summary, ops)),
            });
        } else {
          const { conversations, envGrants, defaultEnvGrantId, defaultThinkingLevel } = state;
          this.#update(
            applyImmutable(
              { conversations, envGrants, defaultEnvGrantId, defaultThinkingLevel },
              ops,
            ),
          );
        }
        return;
      }
      case "session.snapshot": {
        const { conversations, envGrants, defaultEnvGrantId, defaultThinkingLevel } = event;
        this.#update({ conversations, envGrants, defaultEnvGrantId, defaultThinkingLevel });
        return;
      }
      case "returns.available":
        void this.#takeReturns(event.conversationId);
        return;
      case "conversation.view": {
        const id = event.conversationId;
        if ((state.pendingConversationId ?? state.activeConversationId) !== id) return;
        if (this.#watchId !== undefined && event.watchId <= this.#watchId) return;
        this.#watchId = event.watchId;
        const model =
          this.#models.get(id) ??
          new ConversationModel(async (query, limit) => {
            const { page } = await this.#request({
              type: "conversation.entries",
              conversationId: id,
              ...query,
              limit,
            });
            return page;
          });
        this.#models.delete(id);
        this.#models.set(id, model);
        if (this.#models.size > MAX_CACHED_CONVERSATIONS)
          this.#models.delete(this.#models.keys().next().value!);
        this.#model = model;
        const root = state.conversations.find((c) => c.id === id)?.rootId;
        this.#update({
          ...model.receive(event.view),
          activeConversationId: id,
          pendingConversationId: null,
          activeBash: null,
          tree: root === state.tree?.rootId ? state.tree : null,
          loadingOlder: false,
          error: null,
        });
        void this.#takeReturns(id);
        return;
      }
      case "conversation.ops":
        if (
          this.#model &&
          event.watchId === this.#watchId &&
          event.conversationId === state.activeConversationId
        ) {
          const next = this.#model.apply(event.ops);
          if (
            event.ops.every(
              (op) =>
                op[0] !== "r" &&
                op[1][0] === "docs" &&
                op[1][1] === "pi.live" &&
                ((op[1][2] === "generation" && op[1].length > 3) ||
                  op[1][2] === "tools" ||
                  op[1][2] === "nestedTools"),
            )
          ) {
            this.#state = { ...state, ...next };
            this.dispatchEvent(new Event("stream"));
          } else this.#update(next);
        }
        return;
      case "conversation.deleted":
        this.#models.delete(event.conversationId);
        if (event.conversationId === (state.pendingConversationId ?? state.activeConversationId))
          this.startDraft();
        return;
      case "bash.status":
        if (event.conversationId === state.activeConversationId)
          this.#update({ activeBash: event.active });
        return;
      case "error":
        this.#update({ error: event.error.message });
    }
  }

  #openSocket() {
    if (this.#closed) return;
    this.#update({ connection: this.#reconnectAttempt === 0 ? "connecting" : "reconnecting" });
    const socket = new WebSocket(`/api/projects/${encodeURIComponent(this.#projectId)}/ws`);
    this.#socket = socket;
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      this.#reconnectAttempt = 0;
      this.#watchId = undefined;
      const target = this.#state.pendingConversationId ?? this.#state.activeConversationId;
      this.#update({ connection: "connected", error: null });
      if (target !== null) this.openConversation(target);
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || typeof event.data !== "string") return;
      try {
        this.#receive(JSON.parse(event.data) as ServerEvent);
      } catch (e) {
        console.error(e);
        socket.close(4000, "Invalid view");
      }
    });

    socket.addEventListener("close", (event) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#rejectPending();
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

  #update(patch: Partial<SessionSnapshotState>) {
    this.#setState({ ...this.#state, ...patch });
  }
  #setState(next: SessionSnapshotState): void {
    this.#state = next;
    this.dispatchEvent(new Event("change"));
  }
}
