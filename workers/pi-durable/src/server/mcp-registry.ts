import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  limitMcpContent,
  McpClient,
  McpSessionExpiredError,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toMcpModelContent,
  type Tool as McpTool,
} from "@earendil-works/pi-mcp";

import getMcpServerById from "../sql/get_mcp_server_by_id.sql";
import listProjectMcpGrants from "../sql/list_project_mcp_grants.sql";
import updateUserMcpServerTools from "../sql/update_user_mcp_server_tools.sql";
import { createD1McpAuthProvider, MCP_OAUTH_CLIENT_NAME } from "./mcp-oauth.ts";
import { KeyedSerialQueue } from "./serial.ts";

export type McpAuthType = "none" | "headers" | "oauth";

export const MCP_SERVER_SLUG_PATTERN = /^[a-z][a-z0-9_-]{0,47}$/;
export const MCP_EXTENSION_PREFIX = "mcp:";
const MCP_REQUEST_TIMEOUT_MS = 30_000;
const PRODUCTION_APP_ORIGIN = "https://pi.zhexin.org";

export function defaultMcpAppOrigin(): string | undefined {
  return import.meta.env.DEV ? undefined : PRODUCTION_APP_ORIGIN;
}

export function parseCustomHeadersJson(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      const trimmedKey = key.trim();
      if (trimmedKey.length > 0 && typeof value === "string") {
        headers[trimmedKey] = value;
      }
    }
    return headers;
  } catch {
    return {};
  }
}

export function maskHeaderValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

export function summarizeCustomHeaders(raw: string | null): readonly {
  readonly key: string;
  readonly maskedValue: string;
}[] {
  const parsed = parseCustomHeadersJson(raw);
  return Object.entries(parsed).map(([key, value]) => ({
    key,
    maskedValue: maskHeaderValue(value),
  }));
}

function sanitizeIdentifierSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
}

/**
 * Derive `userSlug` from the user's display name (matching the `[username]` prefix seen by models),
 * falling back to the email local-part or user ID when the display name has no ASCII identifier characters.
 */
export function toMcpUserSlug(username: string, email: string, userId: string): string {
  const fromName = sanitizeIdentifierSegment(username);
  if (fromName.length > 0) return fromName;

  const emailLocal = email.split("@")[0] ?? "";
  const fromEmail = sanitizeIdentifierSegment(emailLocal);
  if (fromEmail.length > 0) return fromEmail;

  const fromId = sanitizeIdentifierSegment(userId).slice(0, 8);
  return fromId.length > 0 ? `u_${fromId}` : "user";
}

export function buildProjectMcpAlias(
  serverSlug: string,
  userSlug: string,
  existingAliases: ReadonlySet<string>,
): string {
  const base = `${serverSlug}_${userSlug}`;
  if (!existingAliases.has(base)) return base;

  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${base}_${suffix}`;
    if (!existingAliases.has(candidate)) return candidate;
  }
  return `${base}_${crypto.randomUUID().slice(0, 6)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCachedMcpToolsJson(raw: string | null): readonly McpTool[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const tools: McpTool[] = [];
    for (const item of parsed) {
      if (!isRecord(item) || typeof item.name !== "string" || item.name.trim().length === 0) {
        continue;
      }
      tools.push(item as unknown as McpTool);
    }
    return tools;
  } catch {
    return [];
  }
}

export class D1McpClientFactory {
  readonly #db: D1Database;
  readonly #refreshQueue = new KeyedSerialQueue<string>();

  constructor(db: D1Database) {
    this.#db = db;
  }

  async withClient<T>(
    mcpServerId: string,
    fn: (client: McpClient) => Promise<T>,
    options: { readonly appOrigin?: string } = {},
  ): Promise<T> {
    const row = await getMcpServerById.run(this.#db, { id: mcpServerId });
    if (row === null) {
      throw new Error("该 MCP 服务器已被删除或不可用。");
    }

    const authType: McpAuthType =
      row.auth_type === "oauth" ? "oauth" : row.auth_type === "headers" ? "headers" : "none";
    const headers =
      authType === "headers" ? parseCustomHeadersJson(row.custom_headers_json) : undefined;
    const appOrigin = options.appOrigin ?? defaultMcpAppOrigin();
    const authProvider =
      authType === "oauth"
        ? createD1McpAuthProvider({
            db: this.#db,
            mcpServerId: row.id,
            serverUrl: row.url,
            ...(appOrigin === undefined ? {} : { appOrigin }),
            refreshQueue: this.#refreshQueue,
          })
        : undefined;

    const runOnce = async (): Promise<T> => {
      const transport = new StreamableHttpTransport({
        url: row.url,
        openGetStream: false,
        ...(headers === undefined ? {} : { headers }),
        ...(authProvider === undefined ? {} : { authProvider }),
      });
      const client = new McpClient({
        name: MCP_OAUTH_CLIENT_NAME,
        version: "1.0.0",
        requestTimeoutMs: MCP_REQUEST_TIMEOUT_MS,
      });
      try {
        await client.connect(transport);
        return await fn(client);
      } finally {
        await client.close().catch(() => undefined);
      }
    };

    try {
      return await runOnce();
    } catch (error) {
      if (error instanceof McpSessionExpiredError) {
        return await runOnce();
      }
      throw error;
    }
  }
}

export async function syncMcpServerTools(
  db: D1Database,
  mcpServerId: string,
  options: { readonly factory?: D1McpClientFactory; readonly appOrigin?: string } = {},
): Promise<
  | { readonly ok: true; readonly tools: readonly McpTool[]; readonly syncedAt: number }
  | { readonly ok: false; readonly error: string }
> {
  const factory = options.factory ?? new D1McpClientFactory(db);
  const now = Date.now();
  try {
    const tools = await factory.withClient(
      mcpServerId,
      (client) => client.listTools({ timeoutMs: MCP_REQUEST_TIMEOUT_MS }),
      options.appOrigin === undefined ? {} : { appOrigin: options.appOrigin },
    );

    await updateUserMcpServerTools.run(db, {
      id: mcpServerId,
      cached_tools_json: JSON.stringify(tools),
      tools_synced_at: now,
      last_error: null,
      updated_at: now,
    });
    return { ok: true, tools, syncedAt: now };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateUserMcpServerTools.run(db, {
      id: mcpServerId,
      cached_tools_json: null,
      tools_synced_at: null,
      last_error: message.slice(0, 500),
      updated_at: now,
    });
    return { ok: false, error: message };
  }
}

export function buildMcpExtensionName(grantId: string): string {
  return `${MCP_EXTENSION_PREFIX}${grantId}`;
}

export async function buildProjectMcpExtensions(
  db: D1Database,
  projectId: string,
  clientFactory: D1McpClientFactory,
): Promise<readonly Extension[]> {
  const grants = await listProjectMcpGrants.run(db, { project_id: projectId });
  const extensions: Extension[] = [];

  for (const grant of grants) {
    const cachedTools = parseCachedMcpToolsJson(grant.cached_tools_json);
    if (cachedTools.length === 0) continue;

    const tools = cachedTools.map((mcpTool) => {
      const qualifiedName = `${grant.alias}__${mcpTool.name}`;
      const descriptionParts: string[] = [];
      if (mcpTool.title && mcpTool.title !== mcpTool.name) {
        descriptionParts.push(mcpTool.title);
      }
      if (mcpTool.description) {
        descriptionParts.push(mcpTool.description);
      }
      descriptionParts.push(`[MCP ${grant.server_slug} · authorized by ${grant.granted_by_name}]`);

      return defineTool({
        name: qualifiedName,
        description: descriptionParts.join("\n"),
        parameters: normalizeMcpInputSchema(mcpTool.inputSchema),
        callers: ["tools"],
        replay: mcpTool.annotations?.readOnlyHint === true ? "safe" : "unsafe",
        execute: async (args, _api, context): Promise<ToolExecutionResult> => {
          try {
            const callArgs =
              typeof args === "object" && args !== null && !Array.isArray(args)
                ? (args as Record<string, unknown>)
                : {};
            const callResult = await clientFactory.withClient(grant.mcp_server_id, (client) =>
              client.callTool(mcpTool.name, callArgs, {
                ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
                timeoutMs: MCP_REQUEST_TIMEOUT_MS,
              }),
            );

            const modelContent = await toMcpModelContent(grant.alias, callResult);
            const limited = await limitMcpContent(modelContent);
            const output = limited.content as ToolResultMessage["content"];
            return {
              output:
                output.length > 0
                  ? output
                  : [
                      {
                        type: "text",
                        text: callResult.isError ? "MCP 工具返回了错误（无详情）。" : "",
                      },
                    ],
              ...(callResult.isError === true ? { isError: true } : {}),
            };
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return {
              output: [
                {
                  type: "text",
                  text: `MCP 调用失败 (${grant.alias}/${mcpTool.name}): ${message}`,
                },
              ],
              isError: true,
            };
          }
        },
      });
    });

    extensions.push(
      defineExtension({
        name: buildMcpExtensionName(grant.id),
        namespace: {
          name: grant.alias,
          description: `Remote MCP server "${grant.server_slug}" (${grant.url}), authorized by ${grant.granted_by_name}.`,
          instructions: `This namespace exposes tools from ${grant.granted_by_name}'s "${grant.server_slug}" MCP server. Prefer the current speaker's authorized namespace unless the user asks to act on or inspect another member's server.`,
        },
        tools,
      }),
    );
  }

  return extensions;
}
