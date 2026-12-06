import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import {
  Connection,
  RemoteExecutionEnv,
  type RemoteInfo,
  type Transport,
  type TransportEvents,
} from "@earendil-works/pi-env";

import getProjectEnvGrant from "../sql/get_project_env_grant.sql";
import updateEnvHostInfo from "../sql/update_env_host_info.sql";
import { ENV_CHANNEL_SUBPROTOCOL } from "./env-relay.ts";

export const CODING_TOOLS_EXTENSION_NAME = "coding-tools";

const CHANNEL_OPEN_TIMEOUT_MS = 20_000;
const CONNECTION_IDLE_TIMEOUT_MS = 30_000;
const SESSION_LOCATION_HINT: DurableObjectLocationHint = "apac-se";

export type ConversationEnvState = {
  grantId?: string;
};

export const ConversationEnvDoc = defineDoc<ConversationEnvState>({
  kind: "app.conversation-env",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({}),
  checkpointWhen: () => false,
});

export function createProjectCodingToolsExtension() {
  return createCodingTools();
}

interface PendingChannel {
  readonly hostId: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (socket: WebSocket) => void;
  readonly reject: (error: Error) => void;
}

interface HostConnectionPoolEntry {
  readonly hostId: string;
  readonly principalId: string;
  readonly connection: Connection;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ResolvedConversationEnv {
  readonly env: ExecutionEnv;
  readonly grantId: string;
  readonly hostId: string;
  readonly alias: string;
  readonly hostName: string;
  readonly cwd: string;
  readonly remoteInfo: RemoteInfo;
}

function wrapEnvWithActivityTracking(
  env: ExecutionEnv,
  onStart: () => void,
  onEnd: () => void,
): ExecutionEnv {
  return new Proxy(env, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        onStart();
        try {
          const result: unknown = Reflect.apply(value, target, args);
          if (result instanceof Promise) {
            return result.finally(onEnd);
          }
          onEnd();
          return result;
        } catch (error) {
          onEnd();
          throw error;
        }
      };
    },
  });
}

export class ProjectEnvManager {
  readonly #env: Env;
  readonly #getProjectId: () => string | undefined;
  readonly #pendingChannels = new Map<string, PendingChannel>();
  readonly #pool = new Map<string, HostConnectionPoolEntry>();

  constructor(env: Env, getProjectId: () => string | undefined) {
    this.#env = env;
    this.#getProjectId = getProjectId;
  }

  /** Accept a reverse channel WebSocket forwarded by the Worker gateway directly into Session DO. */
  acceptChannel(connectionId: string, hostId: string, request: Request): Response {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: "WebSocket upgrade required" },
        { status: 426, headers: { Upgrade: "websocket" } },
      );
    }

    const pending = this.#pendingChannels.get(connectionId);
    if (pending === undefined || pending.hostId !== hostId) {
      return Response.json({ error: "Channel request not found or expired" }, { status: 404 });
    }
    this.#pendingChannels.delete(connectionId);
    clearTimeout(pending.timer);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // Under compatibilityDate >= 2026-12-01 workerd defaults WebSocket.binaryType to "blob";
    // pi-env frames are raw binary streams and must arrive synchronously as ArrayBuffer.
    if ("binaryType" in server) {
      (server as WebSocket & { binaryType: string }).binaryType = "arraybuffer";
    }
    server.accept();

    pending.resolve(server);

    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: {
        "Sec-WebSocket-Protocol": ENV_CHANNEL_SUBPROTOCOL,
      },
    });
  }

  /** Fast-fail a pending channel open when EnvRelay sees connection_close or host disconnect. */
  rejectChannel(connectionId: string, code?: number): void {
    const pending = this.#pendingChannels.get(connectionId);
    if (pending === undefined) return;
    this.#pendingChannels.delete(connectionId);
    clearTimeout(pending.timer);
    pending.reject(
      new Error(
        code === 1008
          ? "远端执行机器拒绝了连接（权限或策略校验未通过）。"
          : `远端执行机器关闭了通道连接${code === undefined ? "" : ` (${code})`}。`,
      ),
    );
  }

  async resolveEnvForTarget(
    target: EnvTarget,
    context: Context,
  ): Promise<ExecutionEnv | undefined> {
    const resolved = await this.resolveDetailedEnvForTarget(target, context);
    return resolved?.env;
  }

  async resolveDetailedEnvForTarget(
    target: EnvTarget,
    context: Context,
  ): Promise<ResolvedConversationEnv | undefined> {
    const projectId = this.#getProjectId();
    if (projectId === undefined) return undefined;

    const envDoc = await target.read.snapshot(ConversationEnvDoc, target.conversationId, context);
    const grantId = envDoc?.grantId;
    if (!grantId) return undefined;

    const grant = await getProjectEnvGrant.run(this.#env.DB, {
      id: grantId,
      project_id: projectId,
    });
    if (grant === null) {
      throw new Error("该对话绑定的执行环境已被撤销或删除，无法执行远端工具。");
    }

    const entry = this.#getOrCreatePoolEntry(grant.host_id, grant.host_user_id);
    this.#beginActivity(entry);
    let remoteInfo: RemoteInfo;
    try {
      remoteInfo = await entry.connection.info(context.abortSignal);
    } finally {
      this.#endActivity(entry);
    }

    // Best-effort sync of remote OS / arch metadata back to D1.
    if (grant.host_os !== remoteInfo.os || grant.host_arch !== remoteInfo.arch) {
      void updateEnvHostInfo
        .run(this.#env.DB, {
          id: grant.host_id,
          os: remoteInfo.os,
          arch: remoteInfo.arch,
          hostname: grant.host_hostname ?? null,
          updated_at: Date.now(),
        })
        .catch(() => undefined);
    }

    const resolvedCwd =
      target.cwd?.trim() || grant.default_cwd.trim() || remoteInfo.home || remoteInfo.cwd;

    const rawEnv = new RemoteExecutionEnv({
      connection: entry.connection,
      id: `pi-env:${grant.host_id}`,
      cwd: resolvedCwd,
    });

    const trackedEnv = wrapEnvWithActivityTracking(
      rawEnv,
      () => this.#beginActivity(entry),
      () => this.#endActivity(entry),
    );

    return {
      env: trackedEnv,
      grantId: grant.id,
      hostId: grant.host_id,
      alias: grant.alias,
      hostName: grant.host_name,
      cwd: resolvedCwd,
      remoteInfo,
    };
  }

  closeHost(hostId: string): void {
    const entry = this.#pool.get(hostId);
    if (entry !== undefined) {
      this.#evictPoolEntry(entry);
    }
    for (const [connectionId, pending] of this.#pendingChannels) {
      if (pending.hostId !== hostId) continue;
      this.#pendingChannels.delete(connectionId);
      clearTimeout(pending.timer);
      pending.reject(new Error("该执行环境的连接已被关闭。"));
    }
  }

  closeAll(): void {
    const entries = Array.from(this.#pool.values());
    for (const entry of entries) {
      this.#evictPoolEntry(entry);
    }
    for (const [connectionId, pending] of this.#pendingChannels) {
      this.#pendingChannels.delete(connectionId);
      clearTimeout(pending.timer);
      pending.reject(new Error("会话已关闭。"));
    }
  }

  #getOrCreatePoolEntry(hostId: string, principalId: string): HostConnectionPoolEntry {
    const existing = this.#pool.get(hostId);
    if (existing !== undefined) {
      return existing;
    }

    const connection = new Connection({
      transport: (token, events) => this.#openTransport(hostId, principalId, token, events),
    });

    const entry: HostConnectionPoolEntry = {
      hostId,
      principalId,
      connection,
      inFlight: 0,
      idleTimer: null,
    };
    this.#pool.set(hostId, entry);
    return entry;
  }

  #beginActivity(entry: HostConnectionPoolEntry): void {
    entry.inFlight += 1;
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  #endActivity(entry: HostConnectionPoolEntry): void {
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (entry.inFlight === 0 && this.#pool.get(entry.hostId) === entry) {
      this.#scheduleIdleClose(entry);
    }
  }

  #scheduleIdleClose(entry: HostConnectionPoolEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.inFlight === 0 && this.#pool.get(entry.hostId) === entry) {
        this.#evictPoolEntry(entry);
      }
    }, CONNECTION_IDLE_TIMEOUT_MS);
  }

  #evictPoolEntry(entry: HostConnectionPoolEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.#pool.get(entry.hostId) === entry) {
      this.#pool.delete(entry.hostId);
    }
    try {
      entry.connection.close();
    } catch {
      // Ignore close errors.
    }
  }

  async #openTransport(
    hostId: string,
    principalId: string,
    token: string,
    events: TransportEvents,
  ): Promise<Transport> {
    const projectId = this.#getProjectId();
    if (!projectId) {
      throw new Error("项目未初始化，无法建立执行环境连接。");
    }

    const connectionId = crypto.randomUUID().toLowerCase();
    const socketPromise = new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingChannels.delete(connectionId);
        reject(new Error("连接远端执行机器超时，请检查机器是否在线。"));
      }, CHANNEL_OPEN_TIMEOUT_MS);

      this.#pendingChannels.set(connectionId, {
        hostId,
        timer,
        resolve,
        reject,
      });
    });

    const relay = this.#env.ENV_RELAYS.getByName(hostId, {
      locationHint: SESSION_LOCATION_HINT,
    });
    try {
      await relay.requestChannel({
        connectionId,
        projectId,
        principalId,
      });
    } catch (error) {
      const pending = this.#pendingChannels.get(connectionId);
      if (pending !== undefined) {
        this.#pendingChannels.delete(connectionId);
        clearTimeout(pending.timer);
      }
      // Prevent unhandled rejection on the orphaned socketPromise.
      void socketPromise.catch(() => undefined);
      throw error;
    }

    const socket = await socketPromise;
    if ("binaryType" in socket) {
      (socket as WebSocket & { binaryType: string }).binaryType = "arraybuffer";
    }

    let ended = false;
    let blobQueue: Promise<void> = Promise.resolve();
    const finish = (reason: string) => {
      if (ended) return;
      ended = true;
      events.end(reason);
    };

    socket.addEventListener("message", (event) => {
      if (ended) return;
      const payload = event.data;
      if (payload instanceof ArrayBuffer) {
        events.data(new Uint8Array(payload));
      } else if (ArrayBuffer.isView(payload)) {
        events.data(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
      } else if (payload instanceof Blob) {
        blobQueue = blobQueue.then(async () => {
          if (ended) return;
          const buffer = await payload.arrayBuffer();
          if (!ended) {
            events.data(new Uint8Array(buffer));
          }
        });
      } else if (typeof payload === "string") {
        events.log(payload);
      }
    });

    socket.addEventListener("close", (event) => {
      const reason = event.reason ? `${event.code} ${event.reason}` : `closed (${event.code})`;
      finish(`env channel ${reason}`);
    });

    socket.addEventListener("error", () => {
      finish("env channel socket error");
    });

    // Send pi-env head after transport resolves so events never fire before resolution.
    queueMicrotask(() => {
      if (ended) return;
      try {
        socket.send(JSON.stringify({ type: "pi-env", token }));
      } catch (error) {
        finish(error instanceof Error ? error.message : "Failed to send pi-env head");
      }
    });

    return {
      write(data: Uint8Array) {
        if (ended) return;
        try {
          socket.send(data);
        } catch (error) {
          finish(error instanceof Error ? error.message : "Failed to write to env channel");
        }
      },
      close() {
        ended = true;
        try {
          socket.close(1000, "");
        } catch {
          // Ignore already-closed socket.
        }
      },
    };
  }
}
