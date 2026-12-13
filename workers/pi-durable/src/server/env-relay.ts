import { DurableObject } from "cloudflare:workers";

export const ENV_HOST_SUBPROTOCOL = "pi-server.host.v5";
export const ENV_CHANNEL_SUBPROTOCOL = "pi-server.channel.v1";

export const INTERNAL_ENV_RELAY_ROLE_HEADER = "x-pi-env-relay-role";
export const INTERNAL_ENV_CHANNEL_ID_HEADER = "x-pi-env-channel-id";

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
  readonly #pendingChannels = new Map<string, PromiseWithResolvers<WebSocket>>();
  readonly #activeBridges = new Set<(code: number, reason: string) => void>();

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

  /** The external agent connects back over WebSocket; the session only sees stdio. */
  async openChannel(principalId: string, token: string, stdin: ReadableStream<Uint8Array>) {
    if (!principalId.trim() || !/^[a-f0-9]{32}$/.test(token))
      throw new Error("Invalid pi-env channel");
    const host = this.#getActiveHostSocket();
    if (!host) throw new Error("执行机器当前离线，请确认远端 pi-env agent 正在运行。");

    const connectionId = crypto.randomUUID();
    const reader = stdin.getReader();
    const pending = Promise.withResolvers<WebSocket>();
    this.#pendingChannels.set(connectionId, pending);
    const timer = setTimeout(() => {
      pending.reject(new Error("连接远端执行机器超时，请检查机器是否在线。"));
    }, CHANNEL_OPEN_TIMEOUT_MS);

    // Pull immediately: a transferred stream won't report EOF until read.
    // Keep the first chunk in case it arrives before the reverse connection.
    const first = reader.read();
    void first.then(({ done }) => {
      if (done) pending.reject(new Error("连接远端执行机器已取消。"));
    }, pending.reject);

    try {
      host.send(
        JSON.stringify({
          version: PROTOCOL_VERSION,
          type: "connection_open",
          connection_id: connectionId,
          kind: "ws",
          principal: { kind: "user", id: principalId, organization_id: principalId },
        }),
      );
    } catch {
      pending.reject(new Error("向执行机器发送建连指令失败，请稍后重试。"));
    }

    let socket: WebSocket;
    try {
      socket = await pending.promise;
    } catch (error) {
      void reader.cancel().catch(() => undefined);
      throw error;
    } finally {
      this.#pendingChannels.delete(connectionId);
      clearTimeout(timer);
    }

    const output = new IdentityTransformStream();
    const writer = output.writable.getWriter();
    const close = (code = 1000, reason = "") => {
      if (!this.#activeBridges.delete(close)) return;
      safeCloseWebSocket(socket, code, reason);
      void reader.cancel().catch(() => undefined);
      void writer.close().catch(() => undefined);
    };
    this.#activeBridges.add(close);
    const fail = () => close(1011, "Channel relay error");
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => {
      if (!(data instanceof ArrayBuffer)) return fail();
      void writer.write(data).catch(fail);
    });
    socket.addEventListener("close", ({ code, reason }) => close(code, reason));
    socket.addEventListener("error", fail);
    socket.accept();

    const forward = async () => {
      socket.send(JSON.stringify({ type: "pi-env", token }));
      for (let chunk = await first; !chunk.done; chunk = await reader.read()) {
        socket.send(chunk.value);
      }
    };
    this.ctx.waitUntil(forward().then(() => close(), fail));
    return { stdout: output.readable, stderr: null };
  }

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
    const { 0: hostClient, 1: hostServer } = new WebSocketPair();
    pending.resolve(hostServer);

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
    this.#rejectPending(1008);
    for (const close of this.#activeBridges) close(1008, reason);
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
      this.#pendingChannels.get(connectionId)?.reject(new Error(formatHostRejectMessage(code)));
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

    this.#rejectPending(1006);
  }

  #rejectPending(code: number): void {
    for (const pending of this.#pendingChannels.values()) {
      pending.reject(new Error(formatHostRejectMessage(code)));
    }
    this.#pendingChannels.clear();
  }
}
