import { DurableObject } from "cloudflare:workers";

export const ENV_HOST_SUBPROTOCOL = "pi-server.host.v5";
export const ENV_CHANNEL_SUBPROTOCOL = "pi-server.channel.v1";

export const INTERNAL_ENV_RELAY_ROLE_HEADER = "x-pi-env-relay-role";
export const INTERNAL_ENV_CHANNEL_ID_HEADER = "x-pi-env-channel-id";
export const INTERNAL_ENV_PRINCIPAL_ID_HEADER = "x-pi-env-principal-id";

export type EnvRelayRole = "host-control" | "host-channel" | "session-channel";

const HOST_SOCKET_TAG = "host";
const PROTOCOL_VERSION = 2;
const CHANNEL_OPEN_TIMEOUT_MS = 20_000;

const PING_REQUEST = JSON.stringify({ type: "ping", version: PROTOCOL_VERSION });
const PONG_RESPONSE = JSON.stringify({ version: PROTOCOL_VERSION, type: "pong" });

export interface EnvHostLiveStatus {
  readonly online: boolean;
  readonly connectedAt?: number;
  readonly name?: string;
}

interface HostSocketAttachment {
  readonly connectedAt: number;
  readonly name?: string;
}

interface ChannelOpenFailure {
  readonly status: number;
  readonly message: string;
}

interface PendingChannelBridge {
  readonly sessionServer: WebSocket;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: () => void;
  readonly reject: (failure: ChannelOpenFailure) => void;
}

interface ActiveBridge {
  readonly close: (code?: number, reason?: string) => void;
}

function setArrayBufferBinaryType(socket: WebSocket): void {
  // Under compatibilityDate >= 2026-12-01 workerd defaults WebSocket.binaryType to "blob";
  // pi-env frames are raw binary streams and must arrive synchronously as ArrayBuffer.
  if ("binaryType" in socket) {
    (socket as WebSocket & { binaryType: string }).binaryType = "arraybuffer";
  }
}

function safeCloseWebSocket(socket: WebSocket, code?: number, reason = ""): void {
  const truncatedReason = reason.slice(0, 120);
  try {
    if (
      code !== undefined &&
      code !== 1005 &&
      code !== 1006 &&
      code !== 1015 &&
      (code === 1000 || (code >= 3000 && code <= 4999))
    ) {
      socket.close(code, truncatedReason);
    } else if (code === 1001 || code === 1008 || code === 1011 || code === 1012) {
      socket.close(code, truncatedReason);
    } else {
      socket.close();
    }
  } catch {
    try {
      socket.close();
    } catch {
      // Socket may already be closed.
    }
  }
}

function formatHostRejectMessage(code?: number): string {
  return code === 1008
    ? "远端执行机器拒绝了连接（权限或策略校验未通过）。"
    : `远端执行机器关闭了通道连接${code === undefined ? "" : ` (${code})`}。`;
}

function isHostSocketAttachment(value: unknown): value is HostSocketAttachment {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.connectedAt === "number" &&
    (record.name === undefined || typeof record.name === "string")
  );
}

function getAttachment(socket: WebSocket): HostSocketAttachment | null {
  try {
    const raw: unknown = socket.deserializeAttachment();
    return isHostSocketAttachment(raw) ? raw : null;
  } catch {
    return null;
  }
}

function hasSubprotocol(request: Request, target: string): boolean {
  const raw = request.headers.get("Sec-WebSocket-Protocol");
  if (!raw) return false;
  return raw
    .split(",")
    .map((part) => part.trim())
    .includes(target);
}

export class EnvRelay extends DurableObject<Env> {
  readonly #pendingChannels = new Map<string, PendingChannelBridge>();
  readonly #activeBridges = new Set<ActiveBridge>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(PING_REQUEST, PONG_RESPONSE),
    );
  }

  #getActiveHostSocket(): WebSocket | null {
    const sockets = this.ctx.getWebSockets(HOST_SOCKET_TAG);
    for (let i = sockets.length - 1; i >= 0; i--) {
      const socket = sockets[i];
      if (socket && socket.readyState === WebSocket.OPEN) {
        return socket;
      }
    }
    return null;
  }

  #rejectPending(connectionId: string, failure: ChannelOpenFailure): void {
    const pending = this.#pendingChannels.get(connectionId);
    if (pending === undefined) return;
    this.#pendingChannels.delete(connectionId);
    clearTimeout(pending.timer);
    pending.reject(failure);
  }

  #bridgeSockets(sessionServer: WebSocket, hostServer: WebSocket): void {
    let closed = false;
    let sessionBlobQueue: Promise<void> = Promise.resolve();
    let hostBlobQueue: Promise<void> = Promise.resolve();

    const closeBoth = (code?: number, reason?: string) => {
      if (closed) return;
      closed = true;
      this.#activeBridges.delete(bridge);
      safeCloseWebSocket(sessionServer, code, reason);
      safeCloseWebSocket(hostServer, code, reason);
    };

    const bridge: ActiveBridge = { close: closeBoth };
    this.#activeBridges.add(bridge);

    const forwardPayload = (
      target: WebSocket,
      payload: unknown,
      enqueueBlob: (task: () => Promise<void>) => void,
    ) => {
      if (closed) return;
      if (payload instanceof Blob) {
        enqueueBlob(async () => {
          if (closed) return;
          try {
            const buffer = await payload.arrayBuffer();
            if (!closed) target.send(buffer);
          } catch {
            closeBoth(1011, "Channel relay error");
          }
        });
        return;
      }
      try {
        if (
          typeof payload === "string" ||
          payload instanceof ArrayBuffer ||
          ArrayBuffer.isView(payload)
        ) {
          target.send(payload);
        }
      } catch {
        closeBoth(1011, "Channel relay error");
      }
    };

    sessionServer.addEventListener("message", (event) => {
      forwardPayload(hostServer, event.data, (task) => {
        sessionBlobQueue = sessionBlobQueue.then(task);
      });
    });

    hostServer.addEventListener("message", (event) => {
      forwardPayload(sessionServer, event.data, (task) => {
        hostBlobQueue = hostBlobQueue.then(task);
      });
    });

    sessionServer.addEventListener("close", (event) => {
      closeBoth(event.code, event.reason);
    });

    hostServer.addEventListener("close", (event) => {
      closeBoth(event.code, event.reason);
    });

    sessionServer.addEventListener("error", () => {
      closeBoth(1011, "Session channel error");
    });

    hostServer.addEventListener("error", () => {
      closeBoth(1011, "Host channel error");
    });
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: "WebSocket upgrade required" },
        { status: 426, headers: { Upgrade: "websocket" } },
      );
    }

    const role = request.headers.get(INTERNAL_ENV_RELAY_ROLE_HEADER);
    if (role === "session-channel") {
      return this.#handleSessionChannel(request);
    }
    if (role === "host-channel") {
      return this.#handleHostChannel(request);
    }
    if (role === "host-control" || role === null) {
      return this.#handleHostControl(request);
    }
    return Response.json({ error: "Invalid relay role" }, { status: 400 });
  }

  #handleHostControl(request: Request): Response {
    if (!hasSubprotocol(request, ENV_HOST_SUBPROTOCOL)) {
      return Response.json(
        { error: `Missing required WebSocket subprotocol: ${ENV_HOST_SUBPROTOCOL}` },
        { status: 400 },
      );
    }

    const url = new URL(request.url);
    const replace = url.searchParams.get("replace") === "1";
    const nameParam = url.searchParams.get("name")?.trim();

    const existing = this.ctx
      .getWebSockets(HOST_SOCKET_TAG)
      .filter((ws) => ws.readyState === WebSocket.OPEN);

    if (existing.length > 0 && !replace) {
      return Response.json({ error: "Host is already connected" }, { status: 409 });
    }
    for (const oldSocket of existing) {
      try {
        oldSocket.close(1012, "Replaced by newer connection");
      } catch {
        // Ignore already-closed sockets.
      }
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [HOST_SOCKET_TAG]);
    const attachment: HostSocketAttachment = {
      connectedAt: Date.now(),
      ...(nameParam && nameParam.length > 0 ? { name: nameParam.slice(0, 128) } : {}),
    };
    server.serializeAttachment(attachment);

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: {
        "Sec-WebSocket-Protocol": ENV_HOST_SUBPROTOCOL,
      },
    });
  }

  /**
   * Handle an outbound WebSocket upgrade initiated by Session DO.
   * Sends `connection_open` to the remote pi-env host and waits for the host's reverse
   * channel to connect to EnvRelay, bridging the two sockets here so Session DO never
   * receives an inbound eyeball request.
   */
  async #handleSessionChannel(request: Request): Promise<Response> {
    const connectionId = request.headers.get(INTERNAL_ENV_CHANNEL_ID_HEADER)?.trim();
    const principalId = request.headers.get(INTERNAL_ENV_PRINCIPAL_ID_HEADER)?.trim();
    if (!connectionId || !principalId) {
      return Response.json({ error: "Missing channel headers" }, { status: 400 });
    }

    const hostControl = this.#getActiveHostSocket();
    if (hostControl === null) {
      return Response.json(
        { error: "执行机器当前离线，请确认远端 pi-env agent 正在运行。" },
        { status: 503 },
      );
    }

    if (this.#pendingChannels.has(connectionId)) {
      return Response.json({ error: "Duplicate channel request" }, { status: 409 });
    }

    const sessionPair = new WebSocketPair();
    const sessionClient = sessionPair[0];
    const sessionServer = sessionPair[1];

    const hostReady = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingChannels.delete(connectionId);
        reject({
          status: 504,
          message: "连接远端执行机器超时，请检查机器是否在线。",
        } satisfies ChannelOpenFailure);
      }, CHANNEL_OPEN_TIMEOUT_MS);

      this.#pendingChannels.set(connectionId, {
        sessionServer,
        timer,
        resolve,
        reject,
      });
    });

    const controlFrame = JSON.stringify({
      version: PROTOCOL_VERSION,
      type: "connection_open",
      connection_id: connectionId,
      kind: "ws",
      principal: {
        kind: "user",
        id: principalId,
        organization_id: principalId,
      },
    });

    const onAbort = () => {
      this.#rejectPending(connectionId, {
        status: 499,
        message: "连接远端执行机器已取消。",
      });
    };
    request.signal.addEventListener("abort", onAbort, { once: true });

    try {
      hostControl.send(controlFrame);
    } catch {
      request.signal.removeEventListener("abort", onAbort);
      const pending = this.#pendingChannels.get(connectionId);
      if (pending !== undefined) {
        this.#pendingChannels.delete(connectionId);
        clearTimeout(pending.timer);
      }
      void hostReady.catch(() => undefined);
      return Response.json({ error: "向执行机器发送建连指令失败，请稍后重试。" }, { status: 502 });
    }

    try {
      await hostReady;
    } catch (error) {
      const failure =
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        "message" in error &&
        typeof (error as { status: unknown }).status === "number" &&
        typeof (error as { message: unknown }).message === "string"
          ? (error as ChannelOpenFailure)
          : { status: 502, message: "建立远端执行环境通道失败。" };
      return Response.json({ error: failure.message }, { status: failure.status });
    } finally {
      request.signal.removeEventListener("abort", onAbort);
    }

    return new Response(null, {
      status: 101,
      webSocket: sessionClient,
    });
  }

  /** Accept the remote pi-env host's reverse channel WebSocket and bridge it to the waiting Session socket. */
  #handleHostChannel(request: Request): Response {
    const connectionId = request.headers.get(INTERNAL_ENV_CHANNEL_ID_HEADER)?.trim();
    if (!connectionId) {
      return Response.json({ error: "Missing connection_id" }, { status: 400 });
    }

    const pending = this.#pendingChannels.get(connectionId);
    if (pending === undefined) {
      return Response.json({ error: "Unknown or expired channel" }, { status: 404 });
    }
    this.#pendingChannels.delete(connectionId);
    clearTimeout(pending.timer);

    const hostPair = new WebSocketPair();
    const hostClient = hostPair[0];
    const hostServer = hostPair[1];

    setArrayBufferBinaryType(hostServer);
    setArrayBufferBinaryType(pending.sessionServer);

    this.#bridgeSockets(pending.sessionServer, hostServer);

    hostServer.accept();
    pending.sessionServer.accept();
    pending.resolve();

    return new Response(null, {
      status: 101,
      webSocket: hostClient,
      headers: {
        "Sec-WebSocket-Protocol": ENV_CHANNEL_SUBPROTOCOL,
      },
    });
  }

  getStatus(): EnvHostLiveStatus {
    const socket = this.#getActiveHostSocket();
    if (socket === null) {
      return { online: false };
    }
    const attachment = getAttachment(socket);
    return {
      online: true,
      ...(attachment?.connectedAt === undefined ? {} : { connectedAt: attachment.connectedAt }),
      ...(attachment?.name === undefined ? {} : { name: attachment.name }),
    };
  }

  disconnect(reason = "Host revoked"): void {
    for (const connectionId of this.#pendingChannels.keys()) {
      this.#rejectPending(connectionId, {
        status: 502,
        message: formatHostRejectMessage(1008),
      });
    }
    for (const bridge of this.#activeBridges) {
      bridge.close(1008, reason);
    }
    for (const socket of this.ctx.getWebSockets(HOST_SOCKET_TAG)) {
      try {
        socket.close(1008, reason);
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    let payload: unknown;
    try {
      payload = JSON.parse(message);
    } catch {
      return;
    }
    if (typeof payload !== "object" || payload === null) return;
    const record = payload as Record<string, unknown>;
    const type = record.type;

    if (type === "ping") {
      try {
        socket.send(PONG_RESPONSE);
      } catch {
        // Ignore closed socket.
      }
      return;
    }

    if (type === "connection_close" && typeof record.connection_id === "string") {
      const connectionId = record.connection_id;
      const code = typeof record.code === "number" ? record.code : undefined;
      this.#rejectPending(connectionId, {
        status: 502,
        message: formatHostRejectMessage(code),
      });
    }
  }

  override async webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    this.#rejectAllPendingIfOffline(socket);
    if (code !== 1005 && code !== 1006 && code !== 1015) {
      try {
        socket.close(code, reason);
      } catch {
        // Ignore already-closed sockets.
      }
    }
  }

  override async webSocketError(socket: WebSocket, _error: unknown): Promise<void> {
    this.#rejectAllPendingIfOffline(socket);
  }

  #rejectAllPendingIfOffline(closedSocket: WebSocket): void {
    const remaining = this.ctx
      .getWebSockets(HOST_SOCKET_TAG)
      .filter((ws) => ws !== closedSocket && ws.readyState === WebSocket.OPEN);
    if (remaining.length > 0) return;

    for (const connectionId of this.#pendingChannels.keys()) {
      this.#rejectPending(connectionId, {
        status: 502,
        message: formatHostRejectMessage(1006),
      });
    }
  }
}
