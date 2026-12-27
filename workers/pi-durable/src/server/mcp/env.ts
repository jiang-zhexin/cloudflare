import { createHash } from "node:crypto";

import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withAbortSignal,
  type Context,
} from "@earendil-works/chord/context";
import {
  AgentDoc,
  defineExtension,
  LiveDoc,
  ToolTask,
  type ConversationId,
  type Extension,
  type Harness,
  type Registry,
  type Tx,
} from "@earendil-works/pi-durable";
import { McpConnectionClosedError, mcpNamespace } from "@earendil-works/pi-mcp";

import {
  isBuiltinSandboxEnvId,
  type EnvConnectionLease,
  type ProjectEnvManager,
  type ResolvedConversationEnv,
} from "@/server/env/client.ts";
import { ConversationEnvDoc } from "@/server/env/location.ts";

import { readEnvMcp, type EnvServer } from "./env-config.ts";
import { createEnvConnection } from "./env-transport.ts";
import { McpCatalogSession, type McpCatalog } from "./session.ts";
import {
  createMcpNamespace,
  createMcpTools,
  envNamespacePart,
  MCP_EXTENSION_PREFIX,
} from "./tools.ts";

export const ENV_MCP_PREFIX = "env-mcp:";
const extensionName = (id: ConversationId) => `${ENV_MCP_PREFIX}${id}`;

// Harness stores selection by name. Forked and task-owned conversations copy their parent's
// AgentDoc, but never its machine tools. Preserve other selection edits (notably PowerShell).
export async function selectEnvMcp(tx: Tx, id: ConversationId, enabled: boolean) {
  const agent = await tx.doc(AgentDoc, id);
  const selection = agent.extensions;
  const current = Array.isArray(selection) ? selection : selection?.add;
  const names = current?.filter((name) => !name.startsWith(ENV_MCP_PREFIX)) ?? [];
  if (enabled) names.push(extensionName(id));
  if (names.length === (current?.length ?? 0) && names.every((name, i) => name === current?.[i]))
    return;
  if (Array.isArray(selection)) agent.extensions = names;
  else agent.extensions = { ...selection, add: names };
}

interface Server {
  readonly definition: EnvServer;
  readonly key: string;
  catalog?: McpCatalog;
  attempt?: Attempt;
  failure?: string;
}
interface Attempt {
  readonly connection: ReturnType<typeof createEnvConnection>;
  ready: Promise<void>;
  session?: McpCatalogSession;
}

// A conversation owns its MCP processes, never the host connection. Keep only successful
// listings and opaque fingerprints between runs, not config strings, env values or processes.
class EnvRun {
  readonly servers = new Map<string, Server>();
  readonly #controller = new AbortController();
  readonly #context = withAbortSignal(this.#controller.signal, BACKGROUND_CONTEXT);
  readonly id: ConversationId;
  readonly target: ResolvedConversationEnv;
  readonly #registry: Registry;
  readonly #envs: ProjectEnvManager;
  readonly #lease: EnvConnectionLease;
  readonly #onEvict: () => void;
  chat = false;
  watchdogs = 0;
  readonly ready: Promise<void>;

  constructor(
    id: ConversationId,
    target: ResolvedConversationEnv,
    registry: Registry,
    envs: ProjectEnvManager,
    harness: Harness,
    cached: ReadonlyMap<string, McpCatalog> | undefined,
    onEvict: () => void,
  ) {
    this.id = id;
    this.target = target;
    this.#registry = registry;
    this.#envs = envs;
    this.#lease = envs.acquireConnection(target.hostId);
    this.#onEvict = onEvict;
    this.#lease.signal.addEventListener("abort", onEvict, { once: true });
    this.ready = this.#discover(harness, cached)
      .catch(() => {
        // Never quote raw JSON, URLs, environment values or process stderr in diagnostics.
        if (!this.#controller.signal.aborted)
          console.warn("Unable to load machine MCP configuration");
      })
      .finally(() => {
        if (!this.servers.size) this.#lease.release();
      });
  }

  async listed() {
    await this.ready;
    await Promise.allSettled(Array.from(this.servers.values(), (s) => s.attempt?.ready));
  }

  async #discover(harness: Harness, cached: ReadonlyMap<string, McpCatalog> | undefined) {
    const configs = await readEnvMcp(this.target.env, this.#context);
    if (!configs.size) return;
    this.#controller.signal.throwIfAborted();
    await harness.commit(async (tx) => {
      const env = await tx.doc(ConversationEnvDoc, this.id);
      if (env.grantId !== this.target.grantId) throw new Error("执行环境已变更。");
      await selectEnvMcp(tx, this.id, true);
    }, this.#context);
    this.#controller.signal.throwIfAborted();
    for (const [name, config] of configs) {
      const { grantId, hostId, cwd } = this.target;
      const key = createHash("sha256")
        .update(JSON.stringify([grantId, hostId, cwd, name, config]))
        .digest("hex");
      this.servers.set(name, { definition: config, key, catalog: cached?.get(key) });
    }
    this.publish();
    for (const server of this.servers.values()) {
      // With no cached tools there is no callable entry that could trigger the first listing.
      if (!server.catalog) void this.#connect(server).catch(() => undefined);
    }
  }

  async #checkGrant() {
    const { grantId, hostId } = this.target;
    this.#controller.signal.throwIfAborted();
    try {
      await this.#envs.checkGrant(grantId, hostId);
    } catch (error) {
      this.#onEvict();
      throw error;
    }
    this.#controller.signal.throwIfAborted();
  }

  publish() {
    if (this.#controller.signal.aborted || !this.servers.size) return;
    const taken = new Set<string>();
    for (const ext of this.#registry.snapshot().installed()) {
      if (ext.name.startsWith(MCP_EXTENSION_PREFIX) && ext.namespace) taken.add(ext.namespace.name);
    }
    const namespaces = [];
    const tools = [];
    for (const [name, server] of this.servers) {
      const alias = envNamespacePart(name, taken);
      taken.add(mcpNamespace(alias));
      const catalog = server.catalog ?? { tools: [] };
      const hint = `MCP server "${name}" on the current execution environment. ${server.failure ?? "Find its tools with searchTools()."}`;
      const namespace = createMcpNamespace(
        alias,
        server.definition.config.description,
        catalog.instructions,
        hint,
        !server.failure && !server.catalog,
      );
      namespaces.push(namespace);
      tools.push(
        ...createMcpTools({
          alias,
          namespace,
          catalog,
          call: async (tool, args, signal, api) => {
            const actual = api.env && this.#envs.getResolvedEnvMeta(api.env);
            if (
              api.conversationId !== this.id ||
              !actual ||
              actual.grantId !== this.target.grantId ||
              actual.hostId !== this.target.hostId ||
              actual.cwd !== this.target.cwd
            )
              throw new Error("MCP 与当前对话执行环境不匹配。");
            signal?.throwIfAborted();
            const attempt = await this.#connect(server);
            await this.#checkGrant();
            if (server.attempt !== attempt || !attempt.session)
              throw new McpConnectionClosedError();
            return attempt.session.call(tool, args, signal);
          },
        }),
      );
    }
    this.#registry.install(defineExtension({ name: extensionName(this.id), namespaces, tools }));
  }

  async #connect(server: Server) {
    this.#controller.signal.throwIfAborted();
    if (!server.attempt) {
      const connection = createEnvConnection(
        server.definition,
        this.#lease.connection,
        this.target.env,
        this.#context,
      );
      const attempt: Attempt = { connection, ready: Promise.resolve() };
      server.attempt = attempt;
      attempt.ready = this.#open(server, attempt).catch((error: unknown) => {
        this.#fail(server, attempt, error);
        throw error;
      });
    }
    const attempt = server.attempt;
    await attempt.ready;
    await attempt.session?.ready();
    return attempt;
  }

  async #open(server: Server, attempt: Attempt) {
    await this.#checkGrant();
    await attempt.connection.connect();
    this.#controller.signal.throwIfAborted();
    attempt.session = new McpCatalogSession(
      attempt.connection.client,
      async (catalog) => {
        if (server.attempt !== attempt) return;
        server.catalog = catalog;
        server.failure = undefined;
        this.publish();
      },
      (error) => this.#fail(server, attempt, error),
    );
    await attempt.session.ready();
  }

  #fail(server: Server, attempt: Attempt, error: unknown) {
    if (server.attempt !== attempt) return;
    server.failure = error instanceof Error ? error.message || error.name : String(error);
    server.attempt = undefined;
    attempt.session?.close();
    void attempt.connection.close().catch(() => undefined);
    this.publish();
  }

  async close() {
    this.#controller.abort();
    this.#lease.signal.removeEventListener("abort", this.#onEvict);
    const installed = this.#registry.snapshot().extension(extensionName(this.id));
    if (installed) this.#registry.uninstall(installed);
    const closing = [];
    for (const server of this.servers.values()) {
      const attempt = server.attempt;
      server.attempt = undefined;
      attempt?.session?.close();
      if (attempt) closing.push(attempt.connection.close());
    }
    await Promise.allSettled(closing);
    this.#lease.release();
  }
}

export class EnvMcpManager {
  readonly #runs = new Map<ConversationId, EnvRun>();
  readonly #cache = new Map<ConversationId, Map<string, McpCatalog>>();
  readonly #registry: Registry;
  readonly #envs: ProjectEnvManager;
  readonly #harness: () => Harness;

  constructor(registry: Registry, envs: ProjectEnvManager, harness: () => Harness) {
    this.#registry = registry;
    this.#envs = envs;
    this.#harness = harness;
  }

  #acquire(id: ConversationId, target: ResolvedConversationEnv) {
    const existing = this.#runs.get(id);
    if (existing) {
      const prev = existing.target;
      if (
        prev.hostId === target.hostId &&
        prev.grantId === target.grantId &&
        prev.cwd === target.cwd
      )
        return existing;
      this.forget(id);
    }
    const run = new EnvRun(
      id,
      target,
      this.#registry,
      this.#envs,
      this.#harness(),
      this.#cache.get(id),
      () => {
        if (this.#runs.get(id) === run) this.forget(id);
      },
    );
    this.#runs.set(id, run);
    this.#cache.delete(id);
    return run;
  }

  async prepare(
    id: ConversationId,
    target: ResolvedConversationEnv,
    context: Context = BACKGROUND_CONTEXT,
  ): Promise<Extension | undefined> {
    if (isBuiltinSandboxEnvId(target.grantId)) return;
    context.abortSignal?.throwIfAborted();
    const run = this.#acquire(id, target);
    run.chat = true;
    await awaitWithContext(run.ready, context);
    return this.#registry.snapshot().extension(extensionName(id));
  }

  end(id: ConversationId) {
    const run = this.#runs.get(id);
    if (!run) return;
    run.chat = false;
    this.#release(run);
  }

  #release(run: EnvRun) {
    if (run.chat || run.watchdogs || this.#runs.get(run.id) !== run) return;
    const cache = new Map<string, McpCatalog>();
    for (const { key, catalog } of run.servers.values())
      if (catalog?.tools.length) cache.set(key, catalog);
    if (cache.size) this.#cache.set(run.id, cache);
    this.#runs.delete(run.id);
    void run.close();
  }

  forget(id: ConversationId) {
    this.#cache.delete(id);
    const run = this.#runs.get(id);
    this.#runs.delete(id);
    if (run) void run.close();
  }

  async #resolve(id: ConversationId, context: Context) {
    const read = this.#harness();
    const grant = (await read.snapshot(ConversationEnvDoc, id, context))?.grantId;
    if (!grant || isBuiltinSandboxEnvId(grant)) return;
    const cwd = (await read.snapshot(AgentDoc, id, context))?.cwd;
    return this.#envs.resolveDetailedEnvByGrant(grant, cwd, context);
  }

  // Cold recovery can resume a tool task without preparing another model request first.
  async restore() {
    const harness = this.#harness();
    const { tasks } = await harness.inspect(BACKGROUND_CONTEXT);
    const ids = new Set(
      tasks
        .filter(({ record }) => record.kind === ToolTask.definition.name && !record.abortRequested)
        .map(({ record }) => record.conversationId),
    );
    await Promise.allSettled(
      Array.from(ids, async (id) => {
        if (!(await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.run) return;
        const target = await this.#resolve(id, BACKGROUND_CONTEXT);
        if (!target) return;
        await this.prepare(id, target);
        const run = this.#runs.get(id);
        await run?.listed();
      }),
    );
  }

  async watchdog(id: ConversationId, context: Context) {
    const target = await this.#resolve(id, context).catch(() => undefined);
    if (!target) return;
    const run = this.#acquire(id, target);
    run.watchdogs++;
    const release = () => {
      run.watchdogs--;
      this.#release(run);
    };
    try {
      await awaitWithContext(run.listed(), context);
      const conversation = await this.#harness().conversation(id, context);
      return { agent: await conversation?.agent(context), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  refreshNamespaces() {
    for (const run of this.#runs.values()) run.publish();
  }
  close() {
    for (const id of this.#runs.keys()) this.forget(id);
    this.#cache.clear();
  }
}
