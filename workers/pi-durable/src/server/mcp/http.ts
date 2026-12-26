import { StreamableHttpTransport } from "@earendil-works/pi-mcp";
import { env } from "cloudflare:workers";

import type { KeyedSerialQueue } from "@/server/serial.ts";

import getMcpServerById from "../../sql/get_mcp_server_by_id.sql";
import updateUserMcpServerTools from "../../sql/update_user_mcp_server_tools.sql";
import { formatMcpError, isMcpAuthError, normalizeMcpAuthError, projectAuth } from "./auth.ts";
import { MCP_OAUTH_CLIENT_NAME, parseStoredMcpConfig } from "./config.ts";
import { createMcpClient, listMcpCatalog, type McpCatalog } from "./session.ts";

export type McpBindings = Pick<Env, "DB" | "MCP">;
export interface ServerSnapshot {
  readonly id: string;
  readonly user_id: string;
  readonly grantId?: string;
  readonly config_json: string;
  readonly tools_synced_at: number | null;
}

/** Workbench sync and live project sessions use the same credentials and HTTP routing. */
export function createHttpConnection(
  bindings: McpBindings,
  server: ServerSnapshot,
  refreshQueue?: KeyedSerialQueue<string>,
) {
  const config = parseStoredMcpConfig(server.config_json);
  const auth = projectAuth({
    db: bindings.DB,
    userId: server.user_id,
    mcpServerId: server.id,
    configJson: server.config_json,
    config,
    refreshQueue,
  });
  const client = createMcpClient({
    name: MCP_OAUTH_CLIENT_NAME,
    protocol: config.protocol,
    timeout: config.timeout,
  });
  const transport = new StreamableHttpTransport({
    url: config.url,
    headers: config.headers,
    authProvider: auth.provider,
    openGetStream: server.grantId !== undefined,
    fetch: (url, init) => {
      // pi-mcp starts the legacy event stream at notifications/initialized. Decline it like
      // a server without GET support unless the handshake advertised tool notifications.
      if (init?.method === "GET" && !client.serverCapabilities?.tools?.listChanged) {
        const headers = new Headers(init.headers);
        if (headers.get("accept") === "text/event-stream" && !headers.has("last-event-id")) {
          return Promise.resolve(new Response(null, { status: 405 }));
        }
      }
      if (new URL(url).origin === env.MCP_ORIGIN) {
        return bindings.MCP.fetch(url, { ...init, redirect: "error" });
      }
      return fetch(url, config.auth ? { ...init, redirect: "error" } : init);
    },
  });
  return {
    client,
    connect: () => client.connect(transport),
    normalize: (error: unknown) => normalizeMcpAuthError(error, auth.authentication),
    async close() {
      await client.close().catch(() => undefined);
      await auth.provider?.settled().catch(() => undefined);
    },
  };
}

// Only the configuration and listing we read may be superseded. A failed refresh leaves the
// previous successful listing intact. OAuth token refreshes also write updated_at, so it isn't a catalog version.
export function saveMcpCatalog(
  db: D1Database,
  server: ServerSnapshot,
  result: { catalog: McpCatalog } | { error: unknown },
) {
  const catalog = "catalog" in result ? result.catalog : undefined;
  const now = Math.max(Date.now(), (server.tools_synced_at ?? 0) + 1);
  return updateUserMcpServerTools.run(db, {
    id: server.id,
    config_json: server.config_json,
    previous_sync: server.tools_synced_at,
    grant_id: server.grantId ?? null,
    cached_tools_json: catalog ? JSON.stringify(catalog.tools) : null,
    has_instructions: catalog ? 1 : 0,
    cached_instructions: catalog?.instructions ?? null,
    tools_synced_at: catalog ? now : null,
    auth_required: "error" in result && isMcpAuthError(result.error) ? 1 : 0,
    // Keep the workbench's existing error preview budget, not a full transport response.
    last_error: "error" in result ? formatMcpError(result.error).slice(0, 500) : null,
    updated_at: now,
  });
}

export async function syncMcpServer(bindings: McpBindings, mcpServerId: string) {
  const server = await getMcpServerById.run(bindings.DB, { id: mcpServerId });
  if (!server)
    return { ok: false as const, authRequired: false, error: "该 MCP 服务器已被删除或不可用。" };
  let connection: ReturnType<typeof createHttpConnection> | undefined;
  let catalog: McpCatalog;
  try {
    connection = createHttpConnection(bindings, server);
    await connection.connect();
    catalog = await listMcpCatalog(connection.client);
  } catch (cause) {
    const error = connection?.normalize(cause) ?? cause;
    await saveMcpCatalog(bindings.DB, server, { error });
    return {
      ok: false as const,
      authRequired: isMcpAuthError(error),
      error: formatMcpError(error),
    };
  } finally {
    await connection?.close();
  }
  const saved = await saveMcpCatalog(bindings.DB, server, { catalog });
  if (!saved)
    return {
      ok: false as const,
      authRequired: false,
      error: "MCP 配置或工具目录已更新，请重新同步。",
    };
  return { ok: true as const, ...catalog, syncedAt: saved.tools_synced_at };
}
