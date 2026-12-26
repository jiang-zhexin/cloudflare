import { defineExtension, type Registry } from "@earendil-works/pi-durable";
import {
  McpAbortError,
  McpConnectionClosedError,
  McpError,
  McpSessionExpiredError,
  type Tool,
} from "@earendil-works/pi-mcp";

import { KeyedSerialQueue } from "@/server/serial.ts";

import getGrantedMcpServer from "../../sql/get_granted_mcp_server.sql";
import listProjectMcpGrants, { type Row as Grant } from "../../sql/list_project_mcp_grants.sql";
import { isMcpAuthError } from "./auth.ts";
import { connectionKey, parseStoredMcpConfig } from "./config.ts";
import {
  createHttpConnection,
  saveMcpCatalog,
  type McpBindings,
  type ServerSnapshot,
} from "./http.ts";
import { McpCatalogSession, parseCachedMcpToolsJson, type McpCatalog } from "./session.ts";
import {
  createMcpNamespace,
  createMcpTools,
  MCP_EXTENSION_PREFIX,
  namespacePart,
} from "./tools.ts";

interface Attempt {
  readonly connection: ReturnType<typeof createHttpConnection>;
  session?: McpCatalogSession;
  ready: Promise<void>;
}

type Status = "idle" | "connecting" | "connected" | "failed" | "signIn";

function cached(grant: Grant): McpCatalog {
  return {
    tools: parseCachedMcpToolsJson(grant.cached_tools_json),
    instructions: grant.cached_instructions ?? undefined,
  };
}

/** Owns exactly one grant. Stale registry snapshots keep this object, not a server ID they can re-open. */
class ProjectServer {
  readonly #bindings: McpBindings;
  readonly #registry: Registry;
  readonly #refreshQueue: KeyedSerialQueue<string>;
  readonly #resync: () => void;
  readonly #name: string;
  readonly #key: string;
  #grant: Grant;
  #catalog: McpCatalog;
  #attempt?: Attempt;
  #status: Status;
  #retired = false;
  #active = false;

  constructor(
    bindings: McpBindings,
    registry: Registry,
    refreshQueue: KeyedSerialQueue<string>,
    grant: Grant,
    resync: () => void,
  ) {
    this.#bindings = bindings;
    this.#registry = registry;
    this.#refreshQueue = refreshQueue;
    this.#resync = resync;
    this.#grant = grant;
    this.#name = `${MCP_EXTENSION_PREFIX}${grant.id}`;
    this.#key = connectionKey(parseStoredMcpConfig(grant.config_json));
    this.#catalog = cached(grant);
    this.#status = grant.auth_required ? "signIn" : "idle";
    this.#publish();
  }

  #snapshot(): ServerSnapshot {
    const grant = this.#grant;
    return {
      id: grant.mcp_server_id,
      grantId: grant.id,
      user_id: grant.owner_id,
      config_json: grant.config_json,
      tools_synced_at: grant.tools_synced_at,
    };
  }

  #publish(): void {
    if (this.#retired) return;
    const grant = this.#grant;
    const config = parseStoredMcpConfig(grant.config_json);
    const alias = namespacePart(grant.alias);
    const signIn = this.#status === "signIn";
    const pending = this.#status === "connecting" && !this.#catalog.tools.length;
    let hint = `Tools of the MCP server "${grant.alias}" (authorized by ${grant.granted_by_name}; find them with searchTools()).`;
    if (signIn)
      hint += ` It requires OAuth sign-in by ${grant.granted_by_name} before tools can run.`;
    else if (this.#status === "failed" && !this.#catalog.tools.length)
      hint += " Tool discovery failed.";
    const namespace = createMcpNamespace(
      alias,
      config.description,
      this.#catalog.instructions,
      hint,
      pending,
    );
    const tools = signIn
      ? []
      : createMcpTools({
          alias,
          namespace,
          catalog: this.#catalog,
          call: (tool, args, signal) => this.#call(tool, args, signal),
        });
    this.#registry.install(defineExtension({ name: this.#name, namespace, tools }));
  }

  /** False means the authority or transport changed; old tool closures must not follow it. */
  reconcile(next: Grant): boolean {
    const old = this.#grant;
    if (
      this.#retired ||
      old.project_id !== next.project_id ||
      old.mcp_server_id !== next.mcp_server_id ||
      old.owner_id !== next.owner_id ||
      old.alias !== next.alias ||
      old.oauth_state_json !== next.oauth_state_json ||
      old.auth_required !== next.auth_required ||
      this.#key !== connectionKey(parseStoredMcpConfig(next.config_json))
    )
      return false;
    const changed =
      old.cached_tools_json !== next.cached_tools_json ||
      old.cached_instructions !== next.cached_instructions;
    this.#grant = next;
    if (changed) this.#catalog = cached(next);
    if (changed || old.tools_synced_at !== next.tools_synced_at) this.#attempt?.session?.refresh();
    if (
      changed ||
      old.config_json !== next.config_json ||
      old.granted_by_name !== next.granted_by_name
    )
      this.#publish();
    return true;
  }

  setActive(active: boolean): void {
    if (active === this.#active || this.#retired) return;
    this.#active = active;
    if (!active) {
      // Do not keep a DO awake for GET streams or subscriptions between runs.
      if (
        this.#status === "connecting" ||
        this.#attempt?.connection.client.serverCapabilities?.tools?.listChanged
      )
        void this.#disconnect();
    } else if (!this.#catalog.tools.length && this.#status !== "signIn") {
      // A namespace without cached tools needs a first listing even when no tool can be called yet.
      if (this.#attempt?.session) {
        this.#status = "connecting";
        this.#publish();
        this.#attempt.session.refresh();
      } else {
        void this.#acquire().catch(() => undefined);
      }
    }
  }

  async #authorize(): Promise<void> {
    if (this.#retired || this.#status === "signIn")
      throw new Error("MCP 授权已失效，请重新确认授权。");
    const grant = this.#grant;
    const server = await getGrantedMcpServer.run(this.#bindings.DB, {
      project_id: grant.project_id,
      grant_id: grant.id,
      server_id: grant.mcp_server_id,
      owner_id: grant.owner_id,
      alias: grant.alias,
    });
    if (this.#retired) throw new Error("MCP 授权已变更。");
    if (
      !server ||
      server.auth_required ||
      (grant.oauth_state_json !== null && server.oauth_state_json === null) ||
      (grant.config_json !== server.config_json &&
        this.#key !== connectionKey(parseStoredMcpConfig(server.config_json)))
    ) {
      void this.retire();
      this.#resync();
      throw new Error("MCP 授权已撤销或配置已变更。");
    }
    // A different project may have updated the shared server without notifying this DO.
    if (server.tools_synced_at !== this.#grant.tools_synced_at) {
      this.#resync();
      throw new Error("MCP 工具目录已更新，请重新查询。");
    }
  }

  async #listed(attempt: Attempt, catalog: McpCatalog): Promise<void> {
    if (this.#attempt !== attempt) throw new McpConnectionClosedError();
    const grant = this.#grant;
    const changed =
      grant.cached_tools_json !== JSON.stringify(catalog.tools) ||
      grant.cached_instructions !== (catalog.instructions ?? null);
    if (changed || grant.last_error !== null) {
      const saved = await saveMcpCatalog(this.#bindings.DB, this.#snapshot(), { catalog });
      if (this.#attempt !== attempt) throw new McpConnectionClosedError();
      if (!saved) {
        this.#resync();
        throw new Error("MCP 配置或工具目录已变更。");
      }
      this.#grant = { ...this.#grant, ...saved, id: grant.id };
    }
    const pending = this.#status === "connecting" && !this.#catalog.tools.length;
    this.#catalog = catalog;
    this.#status = "connected";
    if (changed || pending) this.#publish();
  }

  async #start(attempt: Attempt): Promise<void> {
    await this.#authorize();
    if (this.#attempt !== attempt) throw new McpConnectionClosedError();
    await attempt.connection.connect();
    if (this.#attempt !== attempt) throw new McpConnectionClosedError();
    attempt.session = new McpCatalogSession(
      attempt.connection.client,
      (catalog) => this.#listed(attempt, catalog),
      (error) => this.#failed(attempt, error),
    );
    await attempt.session.ready();
  }

  #begin(): Attempt {
    const connection = createHttpConnection(this.#bindings, this.#snapshot(), this.#refreshQueue);
    const attempt: Attempt = { connection, ready: Promise.resolve() };
    this.#attempt = attempt;
    this.#status = "connecting";
    if (!this.#catalog.tools.length) this.#publish();
    attempt.ready = this.#start(attempt).catch((error: unknown) => {
      this.#failed(attempt, error);
      throw connection.normalize(error);
    });
    return attempt;
  }

  async #acquire(): Promise<Attempt> {
    if (this.#retired || this.#status === "signIn") throw new Error("MCP 授权不可用。");
    const attempt = this.#attempt ?? this.#begin();
    await attempt.ready;
    await attempt.session?.ready();
    return attempt;
  }

  async #call(tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const attempt = await this.#acquire();
    // Check after all connection/listing waits, even if this tool came from an old registry snapshot.
    await this.#authorize();
    signal?.throwIfAborted();
    if (this.#attempt !== attempt) throw new McpConnectionClosedError();
    const listed = attempt.session?.current?.tools.find((item) => item.name === tool.name);
    if (!listed || JSON.stringify(listed.inputSchema) !== JSON.stringify(tool.inputSchema)) {
      throw new Error("MCP 工具已变更或不再可用，请重新查询工具目录。");
    }
    try {
      return await attempt.connection.client.callTool(tool.name, args, { signal });
    } catch (error) {
      // A lost response is not evidence that the server did not perform the operation.
      if (
        error instanceof McpSessionExpiredError ||
        error instanceof McpConnectionClosedError ||
        isMcpAuthError(error)
      ) {
        this.#failed(attempt, error);
      } else if (
        !(error instanceof McpError || error instanceof McpAbortError) &&
        !signal?.aborted
      ) {
        attempt.session?.check();
      }
      throw attempt.connection.normalize(error);
    }
  }

  #failed(attempt: Attempt, cause: unknown): void {
    if (attempt !== this.#attempt) return;
    const error = attempt.connection.normalize(cause);
    const signIn = isMcpAuthError(error);
    if (signIn) {
      this.#grant = { ...this.#grant, auth_required: 1 };
      void saveMcpCatalog(this.#bindings.DB, this.#snapshot(), { error }).catch(() => undefined);
    }
    void this.#disconnect(signIn ? "signIn" : "failed");
  }

  async #disconnect(status: Status = "idle"): Promise<void> {
    const attempt = this.#attempt;
    this.#attempt = undefined;
    this.#status = status;
    attempt?.session?.close();
    if (!this.#catalog.tools.length || status === "signIn") this.#publish();
    await attempt?.connection.close();
  }

  retire(): Promise<void> {
    if (this.#retired) return Promise.resolve();
    this.#retired = true;
    const extension = this.#registry.snapshot().extension(this.#name);
    if (extension) this.#registry.uninstall(extension);
    return this.#disconnect();
  }
}

/** Reconcile D1 grants independently; loading the registry never needs an external connection. */
export class ProjectMcpManager {
  readonly #bindings: McpBindings;
  readonly #registry: Registry;
  readonly #refreshQueue = new KeyedSerialQueue<string>();
  readonly #servers = new Map<string, ProjectServer>();
  #sync = Promise.resolve();
  #active = false;
  #closed = false;

  constructor(bindings: McpBindings, registry: Registry) {
    this.#bindings = bindings;
    this.#registry = registry;
  }

  reconcile(projectId: string | undefined): Promise<void> {
    const run = this.#sync.then(async () => {
      if (this.#closed || !projectId) return;
      const grants = await listProjectMcpGrants.run(this.#bindings.DB, { project_id: projectId });
      if (this.#closed) return;
      const next = new Map(grants.map((grant) => [grant.id, grant]));
      const closing: Promise<void>[] = [];
      for (const [id, server] of this.#servers) {
        const grant = next.get(id);
        try {
          if (grant && server.reconcile(grant)) continue;
        } catch {
          // A bad stored config or schema must not keep the previous authority alive.
        }
        this.#servers.delete(id);
        closing.push(server.retire());
      }
      for (const grant of grants) {
        if (this.#servers.has(grant.id)) continue;
        try {
          const server = new ProjectServer(
            this.#bindings,
            this.#registry,
            this.#refreshQueue,
            grant,
            () => {
              void this.reconcile(projectId).catch(() => undefined);
            },
          );
          this.#servers.set(grant.id, server);
          server.setActive(this.#active);
        } catch {
          // Isolate corrupt rows and do not log headers, OAuth state or raw configuration.
          console.warn("Skipping invalid MCP grant", grant.id);
        }
      }
      await Promise.allSettled(closing);
    });
    this.#sync = run.catch(() => undefined);
    return run;
  }

  setActive(active: boolean): void {
    this.#active = active;
    for (const server of this.#servers.values()) server.setActive(active);
  }

  async close(): Promise<void> {
    this.#closed = true;
    const closing = Array.from(this.#servers.values(), (server) => server.retire());
    this.#servers.clear();
    await Promise.allSettled(closing);
  }
}
