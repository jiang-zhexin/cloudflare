import { DurableObject } from "cloudflare:workers";

export const ENV_HOST_SUBPROTOCOL = "pi-server.host.v5";
export const ENV_CHANNEL_SUBPROTOCOL = "pi-server.channel.v1";

export const INTERNAL_ENV_CHANNEL_ID_HEADER = "x-pi-env-channel-id";
export const INTERNAL_ENV_HOST_ID_HEADER = "x-pi-env-host-id";

const HOST_SOCKET_TAG = "host";
const PROTOCOL_VERSION = 2;
const PENDING_ROUTE_TTL_MS = 25_000;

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

interface PendingChannelRoute {
  readonly projectId: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function formatHostRejectMessage(code?: number): string {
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
  readonly #pendingRoutes = new Map<string, PendingChannelRoute>();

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

  /** Signal the connected host agent to open a reverse channel directly to the requesting Session. */
  requestChannelOpen(principalId: string, projectId: string, connectionId: string): void {
    if (!principalId.trim() || !projectId.trim() || !connectionId.trim()) {
      throw new Error("Invalid pi-env channel");
    }
    const host = this.#getActiveHostSocket();
    if (!host) {
      throw new Error("执行机器当前离线，请确认远端 pi-env agent 正在运行。");
    }

    const existing = this.#pendingRoutes.get(connectionId);
    if (existing !== undefined) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(() => {
      this.#pendingRoutes.delete(connectionId);
    }, PENDING_ROUTE_TTL_MS);
    this.#pendingRoutes.set(connectionId, { projectId, timer });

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
      this.#takePendingRoute(connectionId);
      throw new Error("向执行机器发送建连指令失败，请稍后重试。");
    }
  }

  /** One-time consume-on-read route lookup used by env-gateway to hand off the channel to Session. */
  claimChannel(connectionId: string): { readonly projectId: string } | null {
    const pending = this.#takePendingRoute(connectionId);
    return pending === null ? null : { projectId: pending.projectId };
  }

  cancelChannelOpen(connectionId: string): void {
    this.#takePendingRoute(connectionId);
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
    this.#rejectAllPending(1008);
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
      const code = typeof record.code === "number" ? record.code : null;
      const pending = this.#takePendingRoute(connectionId);
      if (pending !== null) {
        this.ctx.waitUntil(this.#notifyRejected(pending.projectId, connectionId, code));
      }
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

  #takePendingRoute(connectionId: string): PendingChannelRoute | null {
    const pending = this.#pendingRoutes.get(connectionId);
    if (pending === undefined) return null;
    this.#pendingRoutes.delete(connectionId);
    clearTimeout(pending.timer);
    return pending;
  }

  #rejectAllPendingIfOffline(closedSocket: WebSocket): void {
    const remaining = this.ctx
      .getWebSockets(HOST_SOCKET_TAG)
      .filter((ws) => ws !== closedSocket && ws.readyState === WebSocket.OPEN);
    if (remaining.length > 0) return;

    this.#rejectAllPending(1006);
  }

  #rejectAllPending(code: number): void {
    if (this.#pendingRoutes.size === 0) return;
    const notifications: Promise<void>[] = [];
    for (const [connectionId, pending] of this.#pendingRoutes) {
      clearTimeout(pending.timer);
      notifications.push(this.#notifyRejected(pending.projectId, connectionId, code));
    }
    this.#pendingRoutes.clear();
    this.ctx.waitUntil(Promise.allSettled(notifications));
  }

  async #notifyRejected(
    projectId: string,
    connectionId: string,
    code: number | null,
  ): Promise<void> {
    await this.env.SESSIONS.getByName(projectId)
      .rejectEnvChannel(connectionId, code)
      .catch(() => undefined);
  }
}
