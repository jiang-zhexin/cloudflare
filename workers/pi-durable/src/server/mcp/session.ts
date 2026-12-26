import {
  McpAbortError,
  McpAuthRequiredError,
  McpClient,
  McpConnectionClosedError,
  McpError,
  McpSessionExpiredError,
  STATELESS_PROTOCOL_VERSION,
  type McpProtocolMode,
  type Tool,
} from "@earendil-works/pi-mcp";

export interface McpCatalog {
  readonly tools: readonly Tool[];
  readonly instructions?: string;
}

export function createMcpClient(options: {
  name: string;
  protocol?: McpProtocolMode;
  timeout?: number;
}) {
  return new McpClient({
    name: options.name,
    version: "1.0.0",
    protocol: options.protocol,
    // Pi config uses seconds. Preserve the workbench's existing 30s default.
    requestTimeoutMs: options.timeout === undefined ? 30_000 : Math.round(options.timeout * 1000),
  });
}

function isTool(value: unknown): value is Tool {
  return (
    !!value &&
    typeof value === "object" &&
    "name" in value &&
    typeof value.name === "string" &&
    value.name.trim() !== "" &&
    "inputSchema" in value &&
    !!value.inputSchema &&
    typeof value.inputSchema === "object" &&
    !Array.isArray(value.inputSchema) &&
    (!("description" in value) || typeof value.description === "string") &&
    (!("title" in value) || typeof value.title === "string")
  );
}

export function parseCachedMcpToolsJson(raw: string | null): readonly Tool[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isTool) : [];
  } catch {
    return [];
  }
}

export async function listMcpCatalog(client: McpClient, signal?: AbortSignal): Promise<McpCatalog> {
  // Servers exposing only resources or prompts do not implement tools/list.
  const tools = client.serverCapabilities?.tools ? await client.listTools({ signal }) : [];
  if (!tools.every(isTool) || new Set(tools.map((tool) => tool.name)).size !== tools.length) {
    throw new Error("MCP 服务器返回了无效或重名的工具。");
  }
  return { tools, instructions: client.instructions?.trim() || undefined };
}

/** Follows one connected client. A burst during a listing schedules one more pass, never parallel writes. */
export class McpCatalogSession {
  readonly #client: McpClient;
  readonly #listed: (catalog: McpCatalog) => Promise<void>;
  readonly #failed: (error: unknown) => void;
  readonly #controller = new AbortController();
  readonly #dispose: (() => void)[];
  #checking = false;
  #listing?: Promise<void>;
  #dirty = false;
  #catalog?: McpCatalog;

  constructor(
    client: McpClient,
    listed: (catalog: McpCatalog) => Promise<void>,
    failed: (error: unknown) => void,
  ) {
    this.#client = client;
    this.#listed = listed;
    this.#failed = failed;
    this.#dispose = [
      client.onNotification("notifications/tools/list_changed", () => this.refresh()),
      client.onClose(() => this.#fail(new McpConnectionClosedError())),
      client.onError(() => this.#check()),
    ];
    if (
      client.protocolVersion === STATELESS_PROTOCOL_VERSION &&
      client.serverCapabilities?.tools?.listChanged
    ) {
      // Notification support is optional: a broken stream need not mean tools/list is unavailable.
      void this.#subscribe().catch(() => this.#check());
    }
    this.refresh();
  }

  async #subscribe(): Promise<void> {
    const subscription = await this.#client.listen(
      { toolsListChanged: true },
      { signal: this.#controller.signal },
    );
    if (!subscription.notifications.toolsListChanged) {
      subscription.close();
      return;
    }
    // Cover changes between initialization and the subscription's acknowledgement.
    this.refresh();
    await subscription.closed;
    this.#check();
  }

  // As in Roam, check only on errors, not on a periodic heartbeat. pi-mcp also reports
  // nonfatal protocol warnings via onError; only a failed check invalidates the session.
  #check(): void {
    if (this.#checking || this.#controller.signal.aborted) return;
    this.#checking = true;
    void this.#client.ping({ signal: this.#controller.signal }).then(
      () => {
        this.#checking = false;
      },
      (error: unknown) => this.#fail(error),
    );
  }

  refresh(): void {
    if (this.#controller.signal.aborted) return;
    this.#dirty = true;
    if (this.#listing) return;
    this.#listing = this.#drain();
    void this.#listing.catch((error: unknown) => this.#fail(error));
  }

  async #drain(): Promise<void> {
    const { signal } = this.#controller;
    try {
      while (this.#dirty) {
        this.#dirty = false;
        const catalog = await listMcpCatalog(this.#client, signal);
        signal.throwIfAborted();
        if (this.#dirty) continue;
        await this.#listed(catalog);
        signal.throwIfAborted();
        this.#catalog = catalog;
      }
    } finally {
      this.#listing = undefined;
    }
  }

  /** Dispatch only against the live listing, even for tools resolved from an earlier snapshot. */
  async call(tool: Tool, args: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    this.#controller.signal.throwIfAborted();
    const listed = this.#catalog?.tools.find((item) => item.name === tool.name);
    if (
      this.#listing ||
      !listed ||
      JSON.stringify(listed.inputSchema) !== JSON.stringify(tool.inputSchema)
    ) {
      throw new Error("MCP 工具已变更或不再可用，请重新查询工具目录。");
    }
    try {
      return await this.#client.callTool(tool.name, args, { signal });
    } catch (error) {
      // Losing a response says nothing about side effects. Invalidate the session, never replay.
      if (
        error instanceof McpSessionExpiredError ||
        error instanceof McpConnectionClosedError ||
        error instanceof McpAuthRequiredError
      ) {
        this.#fail(error);
      } else if (
        !(error instanceof McpError || error instanceof McpAbortError) &&
        !signal?.aborted
      ) {
        this.#check();
      }
      throw error;
    }
  }

  async ready(): Promise<void> {
    while (this.#listing) await this.#listing;
    this.#controller.signal.throwIfAborted();
  }

  #fail(error: unknown): void {
    if (this.#controller.signal.aborted) return;
    this.close();
    this.#failed(error);
  }

  close(): void {
    this.#controller.abort();
    for (const off of this.#dispose) off();
  }
}
