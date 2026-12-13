import { posix, win32 } from "node:path";

import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineExtension, type EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createCodingTools, createPowerShellTool } from "@earendil-works/pi-durable/tools";
import {
  Connection,
  RemoteExecutionEnv,
  type RemoteInfo,
  type Transport,
  type TransportEvents,
} from "@earendil-works/pi-env";

import {
  BUILTIN_SANDBOX_ALIAS,
  BUILTIN_SANDBOX_DEFAULT_CWD,
  BUILTIN_SANDBOX_DEFAULT_HOME,
  BUILTIN_SANDBOX_ENV_ID,
  BUILTIN_SANDBOX_HOST_NAME,
  type ProjectEnvGrantSummary,
} from "../shared/protocol.ts";
import getProjectEnvGrant from "../sql/get_project_env_grant.sql";
import updateEnvHostInfo from "../sql/update_env_host_info.sql";
import {
  INTERNAL_ENV_CHANNEL_ID_HEADER,
  INTERNAL_ENV_PRINCIPAL_ID_HEADER,
  INTERNAL_ENV_RELAY_ROLE_HEADER,
} from "./env-relay.ts";

export const CODING_TOOLS_EXTENSION_NAME = "coding-tools";
export const POWERSHELL_TOOL_EXTENSION_NAME = "powershell-tool";

function resolveEnvCwd(input: string, home: string, windows: boolean): string {
  const paths = windows ? win32 : posix;
  const prefix = (windows ? /^(?:~|\$HOME)(?=[\\/]|$)/ : /^(?:~|\$HOME)(?=\/|$)/).exec(input);
  if (prefix) return paths.join(home, input.slice(prefix[0].length));
  if (windows && /^[a-z]:($|[^\\/])/i.test(input)) {
    throw new Error("请使用完整的 Windows 绝对路径或相对于用户主目录的路径。");
  }
  return paths.resolve(home, input);
}

export function isBuiltinSandboxEnvId(grantId: string | undefined | null): boolean {
  return grantId === BUILTIN_SANDBOX_ENV_ID;
}

export function createBuiltinSandboxSummary(): ProjectEnvGrantSummary {
  return {
    id: BUILTIN_SANDBOX_ENV_ID,
    hostId: BUILTIN_SANDBOX_ENV_ID,
    alias: BUILTIN_SANDBOX_ALIAS,
    hostName: BUILTIN_SANDBOX_HOST_NAME,
    defaultCwd: BUILTIN_SANDBOX_DEFAULT_CWD,
    grantedBy: "system",
    grantedByName: "项目内置",
    online: true,
    os: "linux",
    arch: "arm64",
    builtin: true,
  };
}

const CHANNEL_OPEN_TIMEOUT_MS = 25_000;
const SANDBOX_IDLE_TIMEOUT_MS = 10_000;
const REMOTE_IDLE_TIMEOUT_MS = 30_000;
const HOST_INFO_PROBE_TIMEOUT_MS = 5_000;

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

export function createProjectPowerShellToolExtension() {
  return defineExtension({
    name: POWERSHELL_TOOL_EXTENSION_NAME,
    tools: [createPowerShellTool()],
  });
}

interface PendingChannelOpen {
  readonly hostId: string;
  readonly controller: AbortController;
}

interface HostConnectionPoolEntry {
  readonly hostId: string;
  readonly connection: Connection;
  disconnect?: () => void;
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
  readonly #pendingOpens = new Set<PendingChannelOpen>();
  readonly #pool = new Map<string, HostConnectionPoolEntry>();
  readonly #resolvedMeta = new WeakMap<ExecutionEnv, ResolvedConversationEnv>();

  constructor(env: Env, getProjectId: () => string | undefined) {
    this.#env = env;
    this.#getProjectId = getProjectId;
  }

  async resolveEnvForTarget(
    target: EnvTarget,
    context: Context,
  ): Promise<ExecutionEnv | undefined> {
    const resolved = await this.resolveDetailedEnvForTarget(target, context);
    return resolved?.env;
  }

  getResolvedEnvMeta(env: ExecutionEnv): ResolvedConversationEnv | undefined {
    return this.#resolvedMeta.get(env);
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

    if (isBuiltinSandboxEnvId(grantId)) {
      const entry = this.#getOrCreatePoolEntry(BUILTIN_SANDBOX_ENV_ID);
      const resolvedCwd = resolveEnvCwd(
        target.cwd?.trim() || BUILTIN_SANDBOX_DEFAULT_CWD,
        BUILTIN_SANDBOX_DEFAULT_HOME,
        false,
      );
      const env = wrapEnvWithActivityTracking(
        new RemoteExecutionEnv({
          connection: entry.connection,
          id: `unkernel:${projectId}`,
          cwd: resolvedCwd,
        }),
        () => this.#beginActivity(entry),
        () => this.#endActivity(entry),
      );
      // Resolving project metadata alone should not boot the VM.
      const remoteInfo: RemoteInfo = {
        protocol: 1,
        version: "unkernel",
        os: "linux",
        arch: "arm64",
        home: BUILTIN_SANDBOX_DEFAULT_HOME,
        tmpdir: "/tmp",
        separator: "/",
        cwd: resolvedCwd,
        driveCwds: {},
        pid: 1,
      };
      const resolved: ResolvedConversationEnv = {
        env,
        grantId: BUILTIN_SANDBOX_ENV_ID,
        hostId: BUILTIN_SANDBOX_ENV_ID,
        alias: BUILTIN_SANDBOX_ALIAS,
        hostName: BUILTIN_SANDBOX_HOST_NAME,
        cwd: resolvedCwd,
        remoteInfo,
      };
      this.#resolvedMeta.set(env, resolved);
      return resolved;
    }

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

    const resolvedCwd = resolveEnvCwd(
      target.cwd?.trim() || grant.default_cwd.trim(),
      remoteInfo.home || remoteInfo.cwd,
      remoteInfo.os === "windows" || remoteInfo.separator === "\\",
    );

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

    const resolved: ResolvedConversationEnv = {
      env: trackedEnv,
      grantId: grant.id,
      hostId: grant.host_id,
      alias: grant.alias,
      hostName: grant.host_name,
      cwd: resolvedCwd,
      remoteInfo,
    };
    this.#resolvedMeta.set(trackedEnv, resolved);
    return resolved;
  }

  async resolveHostOsForGrant(grant: {
    readonly host_id: string;
    readonly host_user_id: string;
    readonly host_os: string | null;
    readonly host_hostname: string | null;
  }): Promise<string | undefined> {
    if (grant.host_os) return grant.host_os;
    const entry = this.#getOrCreatePoolEntry(grant.host_id, grant.host_user_id);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HOST_INFO_PROBE_TIMEOUT_MS);
    this.#beginActivity(entry);
    try {
      const remoteInfo = await entry.connection.info(controller.signal);
      if (remoteInfo.os) {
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
      return remoteInfo.os || undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      this.#endActivity(entry);
    }
  }

  closeHost(hostId: string): void {
    const entry = this.#pool.get(hostId);
    if (entry !== undefined) {
      this.#evictPoolEntry(entry);
    }
    for (const pending of this.#pendingOpens) {
      if (pending.hostId !== hostId) continue;
      this.#pendingOpens.delete(pending);
      pending.controller.abort(new Error("该执行环境的连接已被关闭。"));
    }
  }

  closeAll(): void {
    const entries = Array.from(this.#pool.values());
    for (const entry of entries) {
      this.#evictPoolEntry(entry);
    }
    for (const pending of this.#pendingOpens) {
      this.#pendingOpens.delete(pending);
      pending.controller.abort(new Error("会话已关闭。"));
    }
  }

  #getOrCreatePoolEntry(hostId: string, principalId?: string): HostConnectionPoolEntry {
    const existing = this.#pool.get(hostId);
    if (existing !== undefined) {
      return existing;
    }

    const connection = new Connection({
      transport: async (token, events) => {
        const transport = await this.#openTransport(hostId, principalId, token, events);
        // An environment can outlive an idle guest. End just the stream so
        // the same Connection can lazily start another serve process.
        if (principalId === undefined) entry.disconnect = () => events.end("sandbox idle");
        return transport;
      },
    });

    const entry: HostConnectionPoolEntry = {
      hostId,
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
    const sandbox = isBuiltinSandboxEnvId(entry.hostId);
    entry.idleTimer = setTimeout(
      () => {
        entry.idleTimer = null;
        if (entry.inFlight === 0 && this.#pool.get(entry.hostId) === entry) {
          if (entry.disconnect) {
            entry.disconnect();
            delete entry.disconnect;
          } else if (!sandbox) {
            this.#evictPoolEntry(entry);
          }
        }
      },
      sandbox ? SANDBOX_IDLE_TIMEOUT_MS : REMOTE_IDLE_TIMEOUT_MS,
    );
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
    principalId: string | undefined,
    token: string,
    events: TransportEvents,
  ): Promise<Transport> {
    const projectId = this.#getProjectId();
    if (!projectId) {
      throw new Error("项目未初始化，无法建立执行环境连接。");
    }

    const connectionId = crypto.randomUUID().toLowerCase();
    const controller = new AbortController();
    const pending: PendingChannelOpen = { hostId, controller };
    this.#pendingOpens.add(pending);

    const timer = setTimeout(() => {
      controller.abort(new Error("连接远端执行机器超时，请检查机器是否在线。"));
    }, CHANNEL_OPEN_TIMEOUT_MS);

    let response: Response;
    try {
      if (principalId === undefined) {
        response = await this.#env.UNKERNEL_SANDBOX.getByName(projectId).fetch(
          "https://unkernel/internal/channel",
          { headers: { Upgrade: "websocket", "x-pi-env-token": token }, signal: controller.signal },
        );
      } else {
        response = await this.#env.ENV_RELAYS.getByName(hostId).fetch(
          "https://env-relay/internal/channel",
          {
            headers: {
              Upgrade: "websocket",
              [INTERNAL_ENV_RELAY_ROLE_HEADER]: "session-channel",
              [INTERNAL_ENV_CHANNEL_ID_HEADER]: connectionId,
              [INTERNAL_ENV_PRINCIPAL_ID_HEADER]: principalId,
            },
            signal: controller.signal,
          },
        );
      }
    } catch (error) {
      if (controller.signal.aborted) {
        const reason: unknown = controller.signal.reason;
        throw reason instanceof Error ? reason : new Error("连接远端执行机器已取消。");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      this.#pendingOpens.delete(pending);
    }

    if (controller.signal.aborted) {
      try {
        response.webSocket?.close(1000, "");
      } catch {
        // Ignore already-closed socket.
      }
      const reason: unknown = controller.signal.reason;
      throw reason instanceof Error ? reason : new Error("连接远端执行机器已取消。");
    }

    const socket = response.webSocket;
    if (response.status !== 101 || socket === null) {
      let message = "建立远端执行环境通道失败。";
      try {
        const payload = (await response.json()) as { error?: unknown };
        if (typeof payload.error === "string" && payload.error.trim().length > 0) {
          message = payload.error;
        }
      } catch {
        // Ignore non-JSON error body.
      }
      throw new Error(message);
    }

    // Under compatibilityDate >= 2026-12-01 workerd defaults WebSocket.binaryType to "blob";
    // configure binaryType and event listeners before accept() so no early frames are missed.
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
      if (principalId === undefined && event.code === 1006) {
        finish(
          "Sandbox terminated unexpectedly (WebSocket 1006), possibly due to out-of-memory (OOM). Do not retry this command. Use a less memory-intensive approach.",
        );
        return;
      }
      const reason = event.reason ? `${event.code} ${event.reason}` : `closed (${event.code})`;
      finish(`env channel ${reason}`);
    });

    socket.addEventListener("error", () => {
      finish("env channel socket error");
    });

    socket.accept();

    // Send pi-env head after transport resolves so events never fire before resolution.
    queueMicrotask(() => {
      if (ended || principalId === undefined) return;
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
