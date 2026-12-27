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
} from "@/shared/protocol.ts";

import getEnvSshHostForConnect from "../../sql/get_env_ssh_host_for_connect.sql";
import getProjectEnvGrant from "../../sql/get_project_env_grant.sql";
import updateEnvHostConnected from "../../sql/update_env_host_connected.sql";
import updateEnvHostInfo from "../../sql/update_env_host_info.sql";
import {
  ENV_CHANNEL_SUBPROTOCOL,
  formatHostRejectMessage,
  INTERNAL_ENV_CHANNEL_ID_HEADER,
  INTERNAL_ENV_HOST_ID_HEADER,
} from "./relay.ts";
import { sshConnectOptions } from "./ssh-endpoint.ts";
import {
  openSshPiEnvTransport,
  remotePlatformToHostOsArch,
  type DetectedSshPlatform,
} from "./ssh.ts";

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

const SANDBOX_OPEN_TIMEOUT_MS = 25_000;
const REMOTE_OPEN_TIMEOUT_MS = 20_000;
const SANDBOX_IDLE_TIMEOUT_MS = 10_000;
const REMOTE_IDLE_TIMEOUT_MS = 30_000;
const HOST_INFO_PROBE_TIMEOUT_MS = 5_000;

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

export type ConversationEnvState = {
  revision?: number;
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

type PoolEntryKind = "sandbox" | "agent" | "ssh";

interface HostConnectionPoolEntry {
  readonly hostId: string;
  readonly kind: PoolEntryKind;
  readonly connection: Connection;
  readonly lifetime: AbortController;
  sshRemote?: DetectedSshPlatform;
  disconnect?: () => void;
  inFlight: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface EnvConnectionLease {
  readonly connection: Connection;
  readonly signal: AbortSignal;
  release(): void;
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

function wrapMethodsWithActivityTracking<T extends object>(
  targetObj: T,
  onStart: () => void,
  onEnd: () => void,
): T {
  return new Proxy(targetObj, {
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
            const tracked =
              prop === "openBinaryReader"
                ? result.then((outcome: unknown) => {
                    if (
                      typeof outcome === "object" &&
                      outcome !== null &&
                      "ok" in outcome &&
                      outcome.ok === true &&
                      "value" in outcome &&
                      typeof outcome.value === "object" &&
                      outcome.value !== null
                    ) {
                      return {
                        ok: true,
                        value: wrapMethodsWithActivityTracking(outcome.value, onStart, onEnd),
                      };
                    }
                    return outcome;
                  })
                : result;
            return tracked.finally(onEnd);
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

interface PendingHostChannel {
  readonly hostId: string;
  readonly deferred: PromiseWithResolvers<WebSocket>;
}

export class ProjectEnvManager {
  readonly #env: Env;
  readonly #getProjectId: () => string | undefined;
  readonly #pool = new Map<string, HostConnectionPoolEntry>();
  readonly #pendingChannels = new Map<string, PendingHostChannel>();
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

  /** Hold the same pooled connection across multiple requests by a remote program. */
  acquireConnection(hostId: string): EnvConnectionLease {
    const entry = this.#pool.get(hostId);
    if (!entry || entry.kind === "sandbox") throw new Error("远端执行环境连接不可用。");
    this.#beginActivity(entry);
    let released = false;
    return {
      connection: entry.connection,
      signal: entry.lifetime.signal,
      release: () => {
        if (released) return;
        released = true;
        this.#endActivity(entry);
      },
    };
  }

  async checkGrant(grantId: string, hostId: string): Promise<void> {
    const projectId = this.#getProjectId();
    const grant =
      projectId &&
      (await getProjectEnvGrant.run(this.#env.DB, { id: grantId, project_id: projectId }));
    if (!grant || grant.host_id !== hostId) throw new Error("执行环境授权已变更或撤销。");
  }

  async resolveDetailedEnvForTarget(
    target: EnvTarget,
    context: Context,
  ): Promise<ResolvedConversationEnv | undefined> {
    const projectId = this.#getProjectId();
    if (projectId === undefined) return undefined;

    const envDoc = await target.read.snapshot(ConversationEnvDoc, target.conversationId, context);
    const grantId = envDoc?.grantId ?? BUILTIN_SANDBOX_ENV_ID;

    return this.resolveDetailedEnvByGrant(grantId, target.cwd, context);
  }

  async resolveDetailedEnvByGrant(
    grantId: string,
    cwd: string | undefined,
    context: Context,
  ): Promise<ResolvedConversationEnv> {
    const projectId = this.#getProjectId();
    if (projectId === undefined) {
      throw new Error("项目未初始化，无法解析执行环境。");
    }

    if (isBuiltinSandboxEnvId(grantId)) {
      const entry = this.#getOrCreatePoolEntry(BUILTIN_SANDBOX_ENV_ID, "sandbox");
      const resolvedCwd = resolveEnvCwd(
        cwd?.trim() || BUILTIN_SANDBOX_DEFAULT_CWD,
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

    const hostKind: "agent" | "ssh" = grant.host_kind === "ssh" ? "ssh" : "agent";
    const entry = this.#getOrCreatePoolEntry(grant.host_id, hostKind, grant.host_user_id);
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
      cwd?.trim() || grant.default_cwd.trim(),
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
    readonly host_kind?: string;
    readonly host_user_id: string;
    readonly host_os: string | null;
    readonly host_hostname: string | null;
  }): Promise<string | undefined> {
    if (grant.host_os) return grant.host_os;
    const hostKind: "agent" | "ssh" = grant.host_kind === "ssh" ? "ssh" : "agent";
    const entry = this.#getOrCreatePoolEntry(grant.host_id, hostKind, grant.host_user_id);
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

  acceptHostChannel(request: Request): Response {
    const hostId = request.headers.get(INTERNAL_ENV_HOST_ID_HEADER)?.trim();
    const connectionId = request.headers.get(INTERNAL_ENV_CHANNEL_ID_HEADER)?.trim();
    if (!hostId || !connectionId) {
      return Response.json({ error: "Missing host or connection_id" }, { status: 400 });
    }

    const pending = this.#pendingChannels.get(connectionId);
    if (pending === undefined || pending.hostId !== hostId) {
      return Response.json({ error: "Unknown or expired channel" }, { status: 404 });
    }
    this.#pendingChannels.delete(connectionId);

    const { 0: hostClient, 1: hostServer } = new WebSocketPair();
    pending.deferred.resolve(hostServer);

    return new Response(null, {
      status: 101,
      webSocket: hostClient,
      headers: {
        "Sec-WebSocket-Protocol": ENV_CHANNEL_SUBPROTOCOL,
      },
    });
  }

  rejectPendingChannel(connectionId: string, code: number | null): void {
    const pending = this.#pendingChannels.get(connectionId);
    if (pending === undefined) return;
    this.#pendingChannels.delete(connectionId);
    pending.deferred.reject(new Error(formatHostRejectMessage(code ?? undefined)));
  }

  closeHost(hostId: string): void {
    for (const [connectionId, pending] of this.#pendingChannels) {
      if (pending.hostId !== hostId) continue;
      this.#pendingChannels.delete(connectionId);
      pending.deferred.reject(new Error("执行环境连接已关闭。"));
    }
    const entry = this.#pool.get(hostId);
    if (entry !== undefined) {
      this.#evictPoolEntry(entry);
    }
  }

  closeAll(): void {
    for (const [connectionId, pending] of this.#pendingChannels) {
      this.#pendingChannels.delete(connectionId);
      pending.deferred.reject(new Error("执行环境连接已关闭。"));
    }
    const entries = Array.from(this.#pool.values());
    for (const entry of entries) {
      this.#evictPoolEntry(entry);
    }
  }

  #getOrCreatePoolEntry(
    hostId: string,
    kind: PoolEntryKind,
    principalId?: string,
  ): HostConnectionPoolEntry {
    const existing = this.#pool.get(hostId);
    if (existing !== undefined && existing.kind === kind) {
      return existing;
    }
    if (existing !== undefined) {
      this.#evictPoolEntry(existing);
    }

    const entry: HostConnectionPoolEntry = {
      hostId,
      kind,
      connection: undefined as unknown as Connection,
      lifetime: new AbortController(),
      inFlight: 0,
      idleTimer: null,
    };

    const connection = new Connection({
      transport: async (token, events, signal) => {
        const transport = await this.#openTransport(entry, principalId, token, events, signal);
        // An environment can outlive an idle guest. End just the stream so
        // the same Connection can lazily start another serve process.
        if (kind === "sandbox") entry.disconnect = () => events.end("sandbox idle");
        return transport;
      },
    });
    (entry as { connection: Connection }).connection = connection;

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
    entry.lifetime.abort();
    // Connection.close() also aborts the signal of a pending transport.
    void entry.connection.close().catch(() => undefined);
  }

  async #openTransport(
    entry: HostConnectionPoolEntry,
    principalId: string | undefined,
    token: string,
    events: TransportEvents,
    signal: AbortSignal,
  ): Promise<Transport> {
    const projectId = this.#getProjectId();
    if (!projectId) {
      throw new Error("项目未初始化，无法建立执行环境连接。");
    }
    if (entry.kind === "sandbox") {
      return this.#openSandboxTransport(projectId, token, events, signal);
    }
    if (entry.kind === "ssh") {
      return this.#openSshTransport(entry, token, events, signal);
    }
    if (principalId === undefined) {
      throw new Error("执行环境缺少主机所有者信息。");
    }
    return this.#openRemoteTransport(projectId, entry.hostId, principalId, token, events, signal);
  }

  async #openSshTransport(
    entry: HostConnectionPoolEntry,
    token: string,
    events: TransportEvents,
    signal: AbortSignal,
  ): Promise<Transport> {
    const row = await getEnvSshHostForConnect.run(this.#env.DB, { id: entry.hostId });
    if (row === null) {
      throw new Error("SSH 执行机器不存在或已被删除。");
    }

    const transport = await openSshPiEnvTransport({
      config: {
        ...sshConnectOptions(row),
        username: row.ssh_username,
        hostKeyFingerprint: row.host_key_fingerprint,
      },
      privateKey: row.private_key,
      assets: this.#env.ASSETS,
      cachedRemote: entry.sshRemote,
      token,
      events,
      signal,
      onPlatformDetected: (remote) => {
        entry.sshRemote = remote;
        const { os, arch } = remotePlatformToHostOsArch(remote);
        if (
          row.os !== os ||
          row.arch !== arch ||
          (remote.hostname && row.hostname !== remote.hostname)
        ) {
          void updateEnvHostInfo
            .run(this.#env.DB, {
              id: row.id,
              os,
              arch,
              hostname: remote.hostname ?? row.hostname ?? null,
              updated_at: Date.now(),
            })
            .catch(() => undefined);
        }
      },
    });

    const now = Date.now();
    void updateEnvHostConnected
      .run(this.#env.DB, {
        id: row.id,
        last_connected_at: now,
        updated_at: now,
      })
      .catch(() => undefined);

    return transport;
  }

  async #openSandboxTransport(
    projectId: string,
    token: string,
    events: TransportEvents,
    signal: AbortSignal,
  ): Promise<Transport> {
    // Each side transfers its readable streams over RPC and keeps its writers.
    const input = new IdentityTransformStream();
    const writer = input.writable.getWriter();
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(new Error("执行环境连接已取消。"));
    const timer = setTimeout(() => {
      cancelled.reject(new Error("连接执行环境超时，请稍后重试。"));
    }, SANDBOX_OPEN_TIMEOUT_MS);

    signal.addEventListener("abort", onAbort, { once: true });
    let channel;
    try {
      signal.throwIfAborted();
      const opening = this.#env.UNKERNEL_SANDBOX.getByName(projectId).openChannel(
        token,
        input.readable,
      );
      channel = await Promise.race([opening, cancelled.promise]);
    } catch (error) {
      void writer.close().catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }

    let ended = false;
    const finish = (reason: string) => {
      if (ended) return;
      ended = true;
      events.end(reason);
    };
    const fail = (error: unknown) => {
      if (error instanceof Error && error.message.includes("disconnected")) {
        finish(
          "Sandbox terminated unexpectedly, possibly due to out-of-memory (OOM). Do not retry this command. Use a less memory-intensive approach.",
        );
      } else {
        finish(error instanceof Error ? error.message : "Execution environment stream failed");
      }
    };

    const pump = async (stream: ReadableStream<Uint8Array>, send: (chunk: Uint8Array) => void) => {
      for await (const chunk of stream) {
        if (!ended) send(chunk);
      }
    };
    const streams = [pump(channel.stdout, events.data)];
    if (channel.stderr) {
      const decoder = new TextDecoder();
      streams.push(
        pump(channel.stderr, (chunk) => events.log(decoder.decode(chunk, { stream: true }))),
      );
    }
    const drained = Promise.all(streams).then(() => finish("pi-env channel closed"), fail);

    return {
      write(data) {
        if (!ended) void writer.write(data).catch(fail);
      },
      async close() {
        ended = true;
        await Promise.allSettled([writer.close(), drained]);
      },
    };
  }

  async #openRemoteTransport(
    projectId: string,
    hostId: string,
    principalId: string,
    token: string,
    events: TransportEvents,
    signal: AbortSignal,
  ): Promise<Transport> {
    if (!principalId.trim() || !/^[a-f0-9]{32}$/.test(token)) {
      throw new Error("Invalid pi-env channel");
    }
    signal.throwIfAborted();

    const connectionId = crypto.randomUUID();
    const deferred = Promise.withResolvers<WebSocket>();
    void deferred.promise.catch(() => undefined);
    this.#pendingChannels.set(connectionId, { hostId, deferred });

    const failPending = (error: Error) => {
      if (!this.#pendingChannels.delete(connectionId)) return;
      deferred.reject(error);
    };
    const onAbort = () => failPending(new Error("执行环境连接已取消。"));
    const timer = setTimeout(() => {
      failPending(new Error("连接远端执行机器超时，请检查机器是否在线。"));
    }, REMOTE_OPEN_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });

    let socket: WebSocket;
    let openRequested = false;
    let cancelled = false;
    const cancelRelayRoute = () => {
      void this.#env.ENV_RELAYS.getByName(hostId)
        .cancelChannelOpen(connectionId)
        .catch(() => undefined);
    };
    try {
      void this.#env.ENV_RELAYS.getByName(hostId)
        .requestChannelOpen(principalId, projectId, connectionId)
        .then(
          () => {
            openRequested = true;
            if (cancelled) cancelRelayRoute();
          },
          (error: unknown) => {
            failPending(
              error instanceof Error
                ? error
                : new Error("向执行机器发送建连指令失败，请稍后重试。"),
            );
          },
        );
      socket = await deferred.promise;
    } catch (error) {
      cancelled = true;
      this.#pendingChannels.delete(connectionId);
      void deferred.promise.then(
        (ws) => safeCloseWebSocket(ws, 1000, "Channel cancelled"),
        () => undefined,
      );
      if (openRequested) cancelRelayRoute();
      throw error;
    } finally {
      this.#pendingChannels.delete(connectionId);
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }

    let ended = false;
    const finish = (reason: string, code?: number) => {
      if (ended) return;
      ended = true;
      safeCloseWebSocket(socket, code, reason);
      events.end(reason);
    };

    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", ({ data }) => {
      if (ended) return;
      if (!(data instanceof ArrayBuffer)) {
        finish("pi-env channel protocol error", 1011);
        return;
      }
      events.data(new Uint8Array(data));
    });
    socket.addEventListener("close", ({ code, reason }) => {
      finish(reason || `pi-env channel closed (${code})`);
    });
    socket.addEventListener("error", () => {
      finish("pi-env channel error", 1011);
    });
    socket.accept();
    try {
      socket.send(JSON.stringify({ type: "pi-env", token }));
    } catch (error) {
      ended = true;
      safeCloseWebSocket(socket, 1011, "Handshake send failed");
      throw error;
    }

    return {
      write(data) {
        if (ended) return;
        try {
          socket.send(data);
        } catch (error) {
          finish(error instanceof Error ? error.message : "pi-env channel write failed", 1011);
        }
      },
      async close() {
        if (ended) return;
        ended = true;
        safeCloseWebSocket(socket, 1000, "Channel closed");
      },
    };
  }
}
