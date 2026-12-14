import type { JsonValue } from "@earendil-works/chord/json";
import { createModels, type ToolResultMessage } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionResult,
  type ToolNamespace,
} from "@earendil-works/pi-durable";
import {
  type CallToolResult,
  createMcpResultSchema,
  createMcpToolName,
  limitMcpContent,
  McpAuthRequiredError,
  McpClient,
  McpConnectionClosedError,
  type McpHttpServerConfig,
  McpInitializeRejectedError,
  type McpOAuthConfig,
  McpSessionExpiredError,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  type Tool as McpTool,
  toMcpModelContent,
  validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  type McpAuthProvider,
  type McpClientMetadataDocuments,
  type McpOAuthClientOptions,
  McpOAuthAuthorizationRequiredError,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type McpSignInRedirect,
  type OAuthChallenge,
  startMcpSignIn,
} from "@earendil-works/pi-mcp/oauth";
import * as v from "valibot";

import getMcpServerById from "../sql/get_mcp_server_by_id.sql";
import listProjectMcpGrants from "../sql/list_project_mcp_grants.sql";
import updateUserMcpServerOAuth from "../sql/update_user_mcp_server_oauth.sql";
import updateUserMcpServerOAuthChallenge from "../sql/update_user_mcp_server_oauth_challenge.sql";
import updateUserMcpServerTools from "../sql/update_user_mcp_server_tools.sql";
import { createOwnerCredentialStore } from "./credentials.ts";
import { createRegisteredProvider } from "./providers.ts";
import { KeyedSerialQueue } from "./serial.ts";

export const MCP_OAUTH_BASE_PATH = "/api/mcp/oauth";
export const MCP_OAUTH_CALLBACK_PATH = `${MCP_OAUTH_BASE_PATH}/callback`;
export const MCP_OAUTH_CLIENT_NAME = "Zhexin Pi";
export const MCP_OAUTH_PENDING_FLOW_TTL_MS = 15 * 60 * 1000;
export const MCP_EXTENSION_PREFIX = "mcp:";

const MCP_REQUEST_TIMEOUT_MS = 30_000;
const MAX_SUMMARY_CHARS = 250;
const PRODUCTION_APP_ORIGIN = "https://pi.zhexin.org";

export function defaultMcpAppOrigin(): string | undefined {
  return import.meta.env.DEV ? undefined : PRODUCTION_APP_ORIGIN;
}

export function canUseCimdOrigin(appOrigin: string): boolean {
  try {
    const parsed = new URL(appOrigin);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host !== "localhost" && host !== "127.0.0.1" && host !== "[::1]";
  } catch {
    return false;
  }
}

export function buildCimdDocument(appOrigin: string, callbackId?: string) {
  const normalizedOrigin = appOrigin.replace(/\/+$/, "");
  const clientId = callbackId
    ? `${normalizedOrigin}${MCP_OAUTH_BASE_PATH}/${encodeURIComponent(callbackId)}/client.json`
    : `${normalizedOrigin}${MCP_OAUTH_BASE_PATH}/client.json`;
  const redirectUri = callbackId
    ? `${normalizedOrigin}${MCP_OAUTH_CALLBACK_PATH}/${encodeURIComponent(callbackId)}`
    : `${normalizedOrigin}${MCP_OAUTH_CALLBACK_PATH}`;

  return {
    client_id: clientId,
    client_name: MCP_OAUTH_CLIENT_NAME,
    client_uri: normalizedOrigin,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export function buildClientMetadataDocuments(
  appOrigin: string | undefined,
): McpClientMetadataDocuments | undefined {
  if (!appOrigin || !canUseCimdOrigin(appOrigin)) return undefined;
  const normalizedOrigin = appOrigin.replace(/\/+$/, "");
  const expectedCallback = `${normalizedOrigin}${MCP_OAUTH_CALLBACK_PATH}`;
  return {
    baseUrl: `${normalizedOrigin}${MCP_OAUTH_BASE_PATH}`,
    listsRedirectUrl: (redirectUrl: string) => redirectUrl === expectedCallback,
  };
}

const mcpProviderAuthSchema = v.object({
  provider: v.pipe(v.string(), v.nonEmpty()),
  credentialId: v.pipe(v.string(), v.nonEmpty()),
});

type McpProviderAuth = v.InferOutput<typeof mcpProviderAuthSchema>;
type RemoteMcpConfig = McpHttpServerConfig & { readonly auth?: McpProviderAuth };

export type RemoteMcpConfigValidation =
  | { readonly ok: true; readonly config: RemoteMcpConfig }
  | { readonly ok: false; readonly error: string };

/** Validate Streamable HTTP settings and any owner-bound Provider credential reference. */
export function validateRemoteMcpConfig(
  name: string,
  raw: unknown,
  options: { readonly appOrigin?: string } = {},
): RemoteMcpConfigValidation {
  const documents = buildClientMetadataDocuments(options.appOrigin ?? defaultMcpAppOrigin());
  const validated = validateMcpServerConfig(
    name,
    raw,
    documents === undefined
      ? {}
      : {
          checkMetadataDocumentCallback: (callbackUrl) =>
            callbackUrl === undefined || documents.listsRedirectUrl(callbackUrl)
              ? undefined
              : `oauth.callbackUrl "${callbackUrl}" is not listed in Client ID Metadata Documents`,
        },
  );

  if (validated.kind === "invalid") {
    return { ok: false, error: validated.error };
  }
  if (validated.kind === "stdio") {
    return { ok: false, error: "仅支持远程 Streamable HTTP MCP 服务器（不支持本地 stdio）。" };
  }

  const rawConfig = validated.config;
  const url = rawConfig.url.trim();
  const headers = normalizeHeaders(rawConfig.headers);
  const oauth = normalizeOAuthConfig(rawConfig.oauth);
  const description = rawConfig.description?.trim();
  let auth: McpProviderAuth | undefined;
  if (isRecord(raw) && raw.auth !== undefined) {
    const checked = v.safeParse(mcpProviderAuthSchema, raw.auth);
    if (!checked.success) return { ok: false, error: "无效的 Provider 凭证配置。" };
    const target = new URL(url);
    if (target.protocol !== "https:" || target.username || target.password) {
      return { ok: false, error: "复用 Provider 凭证需要不含用户名和密码的 HTTPS 地址。" };
    }
    if (oauth || Object.keys(headers ?? {}).some(isAuthorizationHeader)) {
      return { ok: false, error: "Provider 凭证不能与 OAuth 或固定 Authorization 同时使用。" };
    }
    auth = checked.output;
  }
  const config: RemoteMcpConfig = {
    url,
    ...(description ? { description } : {}),
    ...(headers === undefined ? {} : { headers }),
    ...(oauth === undefined ? {} : { oauth }),
    ...(auth === undefined ? {} : { auth }),
  };
  return { ok: true, config };
}

function normalizeHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const trimmedKey = key.trim();
    if (trimmedKey.length > 0) {
      normalized[trimmedKey] = value;
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeOAuthConfig(oauth: McpOAuthConfig | undefined): McpOAuthConfig | undefined {
  if (!oauth) return undefined;
  const cleaned: McpOAuthConfig = {
    ...(oauth.clientId?.trim() ? { clientId: oauth.clientId.trim() } : {}),
    ...(oauth.clientSecret?.trim() ? { clientSecret: oauth.clientSecret.trim() } : {}),
    ...(oauth.scope?.trim() ? { scope: oauth.scope.trim() } : {}),
    ...(oauth.clientName?.trim() ? { clientName: oauth.clientName.trim() } : {}),
    ...(oauth.clientRegistration === undefined
      ? {}
      : { clientRegistration: oauth.clientRegistration }),
    ...(oauth.authServerMetadataUrl?.trim()
      ? { authServerMetadataUrl: oauth.authServerMetadataUrl.trim() }
      : {}),
  };
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function parseStoredMcpConfig(raw: string): RemoteMcpConfig {
  const parsed: unknown = JSON.parse(raw);
  const checked = validateRemoteMcpConfig("server", parsed);
  if (!checked.ok) {
    throw new Error(`Invalid stored MCP config: ${checked.error}`);
  }
  return checked.config;
}

export function isAuthorizationHeader(key: string): boolean {
  return key.toLowerCase() === "authorization";
}

/**
 * HTTP servers without a Provider credential or explicit Authorization use MCP OAuth
 * automatically (anonymous servers still work; 401 triggers OAuth).
 */
export function usesOAuth(config: RemoteMcpConfig): boolean {
  return !config.auth && !Object.keys(config.headers ?? {}).some(isAuthorizationHeader);
}

type McpAuthentication = "oauth" | "authorization" | "provider";

export function getAdditionalMcpHeaders(config: McpHttpServerConfig) {
  return Object.entries(config.headers ?? {}).filter(([key]) => !isAuthorizationHeader(key));
}

export function toMcpOAuthSettings(oauth: McpOAuthConfig | undefined): McpOAuthSettings {
  if (!oauth) return {};
  return {
    ...(oauth.clientId === undefined ? {} : { clientId: oauth.clientId }),
    ...(oauth.clientSecret === undefined ? {} : { clientSecret: oauth.clientSecret }),
    ...(oauth.scope === undefined ? {} : { scope: oauth.scope }),
    ...(oauth.clientName === undefined ? {} : { clientName: oauth.clientName }),
    ...(oauth.clientRegistration === undefined
      ? {}
      : { clientRegistration: oauth.clientRegistration }),
    ...(oauth.authServerMetadataUrl === undefined
      ? {}
      : { authServerMetadataUrl: new URL(oauth.authServerMetadataUrl) }),
  };
}

export function maskHeaderValue(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

export function summarizeHeaders(config: McpHttpServerConfig): readonly {
  readonly key: string;
  readonly maskedValue: string;
}[] {
  return getAdditionalMcpHeaders(config).map(([key, value]) => ({
    key,
    maskedValue: maskHeaderValue(value),
  }));
}

export function summarizeOAuthConfig(oauth: McpOAuthConfig | undefined): {
  readonly clientId: string | null;
  readonly hasClientSecret: boolean;
  readonly scope: string | null;
  readonly clientName: string | null;
  readonly clientRegistration: "auto" | "dcr" | "cimd" | null;
  readonly authServerMetadataUrl: string | null;
} {
  return {
    clientId: oauth?.clientId ?? null,
    hasClientSecret: Boolean(oauth?.clientSecret),
    scope: oauth?.scope ?? null,
    clientName: oauth?.clientName ?? null,
    clientRegistration: oauth?.clientRegistration ?? null,
    authServerMetadataUrl: oauth?.authServerMetadataUrl ?? null,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseMcpOAuthState(raw: string | null): McpOAuthState | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.serverUrl !== "string") return undefined;
    return parsed as unknown as McpOAuthState;
  } catch {
    return undefined;
  }
}

export function parseMcpOAuthChallenge(raw: string | null): OAuthChallenge | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    return parsed as unknown as OAuthChallenge;
  } catch {
    return undefined;
  }
}

export function summarizeMcpOAuthState(raw: string | null): {
  readonly connected: boolean;
  readonly expiresAt: number | null;
  readonly scope: string | null;
} {
  const state = parseMcpOAuthState(raw);
  const accessToken = state?.tokens?.access_token;
  return {
    connected: typeof accessToken === "string" && accessToken.length > 0,
    expiresAt: typeof state?.tokensExpireAt === "number" ? state.tokensExpireAt : null,
    scope: typeof state?.tokens?.scope === "string" ? state.tokens.scope : null,
  };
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

function isDirectMcpAuthError(error: unknown): boolean {
  return (
    error instanceof McpAuthRequiredError || error instanceof McpOAuthAuthorizationRequiredError
  );
}

export function isMcpAuthError(error: unknown): boolean {
  if (isDirectMcpAuthError(error)) return true;
  return (
    error instanceof McpInitializeRejectedError &&
    (isDirectMcpAuthError(error.discoverError) || isDirectMcpAuthError(error.rejection))
  );
}

export function formatMcpError(error: unknown): string {
  if (isMcpAuthError(error)) {
    return "该 MCP 服务器需要 OAuth 授权，请前往工作台完成 OAuth 登录。";
  }
  return error instanceof Error ? error.message : String(error);
}

function normalizeMcpAuthError(error: unknown, auth: McpAuthentication): unknown {
  if (auth === "oauth" || !isMcpAuthError(error)) return error;
  const message =
    auth === "provider"
      ? "MCP 服务器拒绝了 Provider 凭证，请检查或重新登录所选 Provider。"
      : "MCP 服务器拒绝了 Authorization，请检查已配置的凭证。";
  return new Error(message, { cause: error });
}

export class D1McpOAuthServerStore implements McpOAuthServerStore {
  readonly #db: D1Database;
  readonly #mcpServerId: string;
  readonly #refreshQueue: KeyedSerialQueue<string>;

  constructor(db: D1Database, mcpServerId: string, refreshQueue = new KeyedSerialQueue<string>()) {
    this.#db = db;
    this.#mcpServerId = mcpServerId;
    this.#refreshQueue = refreshQueue;
  }

  async load(): Promise<McpOAuthState | undefined> {
    const row = await getMcpServerById.run(this.#db, { id: this.#mcpServerId });
    return row === null ? undefined : parseMcpOAuthState(row.oauth_state_json);
  }

  async save(state: McpOAuthState): Promise<void> {
    await updateUserMcpServerOAuth.run(this.#db, {
      id: this.#mcpServerId,
      oauth_state_json: JSON.stringify(state),
      updated_at: Date.now(),
    });
  }

  withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.#refreshQueue.run(this.#mcpServerId, fn);
  }
}

export function buildMcpOAuthClientOptions(options: {
  readonly db: D1Database;
  readonly mcpServerId: string;
  readonly config: McpHttpServerConfig;
  readonly appOrigin?: string;
  readonly refreshQueue?: KeyedSerialQueue<string>;
}): McpOAuthClientOptions {
  const appOrigin = options.appOrigin ?? defaultMcpAppOrigin();
  const documents = buildClientMetadataDocuments(appOrigin);
  return {
    serverUrl: options.config.url,
    store: new D1McpOAuthServerStore(options.db, options.mcpServerId, options.refreshQueue),
    settings: toMcpOAuthSettings(options.config.oauth),
    clientName: MCP_OAUTH_CLIENT_NAME,
    ...(documents === undefined ? {} : { clientMetadataDocuments: documents }),
  };
}

export function createD1McpAuthProvider(options: {
  readonly db: D1Database;
  readonly mcpServerId: string;
  readonly config: McpHttpServerConfig;
  readonly appOrigin?: string;
  readonly refreshQueue?: KeyedSerialQueue<string>;
}): McpAuthProvider {
  const appOrigin = options.appOrigin ?? defaultMcpAppOrigin();
  const client = buildMcpOAuthClientOptions({
    db: options.db,
    mcpServerId: options.mcpServerId,
    config: options.config,
    ...(appOrigin === undefined ? {} : { appOrigin }),
    ...(options.refreshQueue === undefined ? {} : { refreshQueue: options.refreshQueue }),
  });
  const redirectUrl = appOrigin
    ? `${appOrigin.replace(/\/+$/, "")}${MCP_OAUTH_CALLBACK_PATH}`
    : undefined;

  let pendingChallengeWrite: Promise<void> = Promise.resolve();
  const provider = createMcpAuthProvider({
    serverUrl: client.serverUrl,
    store: client.store,
    settings: () => client.settings,
    clientName: client.clientName,
    ...(client.clientMetadataDocuments === undefined
      ? {}
      : { clientMetadataDocuments: client.clientMetadataDocuments }),
    ...(redirectUrl === undefined ? {} : { redirectUrl }),
    onChallenge: (challenge) => {
      pendingChallengeWrite = pendingChallengeWrite
        .then(() =>
          updateUserMcpServerOAuthChallenge.run(options.db, {
            id: options.mcpServerId,
            oauth_challenge_json: JSON.stringify(challenge),
            updated_at: Date.now(),
          }),
        )
        .catch(() => undefined);
    },
  });

  const onUnauthorized = provider.onUnauthorized;
  return {
    token: () => provider.token(),
    ...(onUnauthorized === undefined
      ? {}
      : { onUnauthorized: (context) => onUnauthorized(context) }),
    settled: async () => {
      await Promise.allSettled([provider.settled(), pendingChallengeWrite]);
    },
  };
}

function createMcpProviderAuth(
  db: D1Database,
  userId: string,
  auth: McpProviderAuth,
): McpAuthProvider {
  const provider = createRegisteredProvider(auth.provider);
  if (!provider) throw new Error("该 Provider 不再受支持，请重新选择凭证。");

  const models = createModels({
    credentials: createOwnerCredentialStore(db, userId, auth.credentialId, auth.provider),
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(provider);
  return {
    async token() {
      let token: string | undefined;
      try {
        const result = await models.getAuth(auth.provider);
        token = result?.auth.apiKey;
      } catch (error) {
        throw new Error("无法读取或刷新 Provider 凭证，请检查所选凭证。", { cause: error });
      }
      if (!token || !/^[!-~]+$/.test(token)) {
        throw new Error("所选 Provider 凭证不可用，或不能用作 Bearer 凭证。");
      }
      return token;
    },
    async settled() {},
  };
}

interface PooledConnection {
  readonly client: McpClient;
  readonly authProvider: McpAuthProvider | undefined;
  readonly authentication: McpAuthentication;
  readonly fingerprint: string;
}

/**
 * Manages Streamable HTTP `McpClient` connections backed by D1 server configs and OAuth state.
 * Long-lived hosts (like a project Session DO) reuse active MCP sessions across tool calls;
 * stateless requests can use `withClient()` for one-shot operations such as `syncMcpServer()`.
 */
export class McpClientManager {
  readonly #db: D1Database;
  readonly #mcp: Env["MCP"];
  readonly #refreshQueue = new KeyedSerialQueue<string>();
  readonly #pool = new Map<string, PooledConnection>();
  readonly #connecting = new Map<string, Promise<PooledConnection>>();

  constructor(env: Pick<Env, "DB" | "MCP">) {
    this.#db = env.DB;
    this.#mcp = env.MCP;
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

    const config = parseStoredMcpConfig(row.config_json);
    const runOnce = async (): Promise<T> => {
      const conn = await this.#openConnection(
        row.id,
        row.user_id,
        config,
        row.config_json,
        options.appOrigin,
      );
      try {
        return await fn(conn.client);
      } catch (error) {
        throw normalizeMcpAuthError(error, conn.authentication);
      } finally {
        await this.#closeConnection(conn);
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

  async callTool(
    mcpServerId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const invoke = async (): Promise<CallToolResult> => {
      const conn = await this.#acquire(mcpServerId);
      try {
        return await conn.client.callTool(toolName, args, signal === undefined ? {} : { signal });
      } catch (error) {
        throw normalizeMcpAuthError(error, conn.authentication);
      }
    };

    try {
      return await invoke();
    } catch (error) {
      if (error instanceof McpSessionExpiredError || error instanceof McpConnectionClosedError) {
        await this.invalidate(mcpServerId);
        return await invoke();
      }
      if (isMcpAuthError(error)) {
        await this.invalidate(mcpServerId);
        await this.#recordAuthRequired(mcpServerId, error);
      }
      throw error;
    }
  }

  async invalidate(mcpServerId: string): Promise<void> {
    const existing = this.#pool.get(mcpServerId);
    if (existing !== undefined) {
      this.#pool.delete(mcpServerId);
      await this.#closeConnection(existing);
    }
  }

  async close(): Promise<void> {
    const connections = [...this.#pool.values()];
    this.#pool.clear();
    await Promise.allSettled(connections.map((conn) => this.#closeConnection(conn)));
  }

  async #acquire(mcpServerId: string): Promise<PooledConnection> {
    const row = await getMcpServerById.run(this.#db, { id: mcpServerId });
    if (row === null) {
      await this.invalidate(mcpServerId);
      throw new Error("该 MCP 服务器已被删除或不可用。");
    }

    const existing = this.#pool.get(mcpServerId);
    if (
      existing !== undefined &&
      existing.fingerprint === row.config_json &&
      existing.client.connectionState === "connected"
    ) {
      return existing;
    }
    if (existing !== undefined) {
      this.#pool.delete(mcpServerId);
      await this.#closeConnection(existing);
    }

    const inflight = this.#connecting.get(mcpServerId);
    if (inflight !== undefined) return inflight;

    const config = parseStoredMcpConfig(row.config_json);
    const pending = this.#openConnection(row.id, row.user_id, config, row.config_json).then(
      (conn) => {
        this.#pool.set(mcpServerId, conn);
        conn.client.onClose(() => {
          if (this.#pool.get(mcpServerId) === conn) {
            this.#pool.delete(mcpServerId);
          }
        });
        return conn;
      },
      async (error) => {
        if (isMcpAuthError(error)) {
          await this.#recordAuthRequired(mcpServerId, error);
        }
        throw error;
      },
    );

    this.#connecting.set(mcpServerId, pending);
    try {
      return await pending;
    } finally {
      if (this.#connecting.get(mcpServerId) === pending) {
        this.#connecting.delete(mcpServerId);
      }
    }
  }

  async #openConnection(
    mcpServerId: string,
    userId: string,
    config: RemoteMcpConfig,
    fingerprint: string,
    appOrigin?: string,
  ): Promise<PooledConnection> {
    const authentication = config.auth ? "provider" : usesOAuth(config) ? "oauth" : "authorization";
    const authProvider = config.auth
      ? createMcpProviderAuth(this.#db, userId, config.auth)
      : authentication === "oauth"
        ? createD1McpAuthProvider({
            db: this.#db,
            mcpServerId,
            config,
            ...(appOrigin === undefined ? {} : { appOrigin }),
            refreshQueue: this.#refreshQueue,
          })
        : undefined;

    const transport = new StreamableHttpTransport({
      url: config.url,
      openGetStream: false,
      ...(config.headers === undefined ? {} : { headers: config.headers }),
      ...(authProvider === undefined ? {} : { authProvider }),
      fetch: (url, init) => {
        if (new URL(url).hostname === "mcp.zhexin.org") {
          return this.#mcp.fetch(url, { ...init, redirect: "error" });
        }
        return fetch(url, config.auth ? { ...init, redirect: "error" } : init);
      },
    });
    const client = new McpClient({
      name: MCP_OAUTH_CLIENT_NAME,
      version: "1.0.0",
      requestTimeoutMs: MCP_REQUEST_TIMEOUT_MS,
    });

    try {
      await client.connect(transport);
      return { client, authProvider, authentication, fingerprint };
    } catch (error) {
      await client.close().catch(() => undefined);
      await authProvider?.settled().catch(() => undefined);
      throw normalizeMcpAuthError(error, authentication);
    }
  }

  async #closeConnection(conn: PooledConnection): Promise<void> {
    await conn.client.close().catch(() => undefined);
    await conn.authProvider?.settled().catch(() => undefined);
  }

  async #recordAuthRequired(mcpServerId: string, error: unknown): Promise<void> {
    await updateUserMcpServerTools
      .run(this.#db, {
        id: mcpServerId,
        cached_tools_json: null,
        has_instructions: 0,
        cached_instructions: null,
        tools_synced_at: null,
        auth_required: 1,
        last_error: formatMcpError(error).slice(0, 500),
        updated_at: Date.now(),
      })
      .catch(() => undefined);
  }
}

export async function syncMcpServer(
  env: Pick<Env, "DB" | "MCP">,
  mcpServerId: string,
  options: { readonly manager?: McpClientManager; readonly appOrigin?: string } = {},
): Promise<
  | {
      readonly ok: true;
      readonly tools: readonly McpTool[];
      readonly instructions: string | undefined;
      readonly syncedAt: number;
    }
  | { readonly ok: false; readonly authRequired: boolean; readonly error: string }
> {
  const db = env.DB;
  const manager = options.manager ?? new McpClientManager(env);
  const now = Date.now();
  try {
    const synced = await manager.withClient(
      mcpServerId,
      async (client) => {
        const tools = await client.listTools();
        return { tools, instructions: client.instructions };
      },
      options.appOrigin === undefined ? {} : { appOrigin: options.appOrigin },
    );

    await updateUserMcpServerTools.run(db, {
      id: mcpServerId,
      cached_tools_json: JSON.stringify(synced.tools),
      has_instructions: 1,
      cached_instructions: synced.instructions ?? null,
      tools_synced_at: now,
      auth_required: 0,
      last_error: null,
      updated_at: now,
    });
    return {
      ok: true,
      tools: synced.tools,
      instructions: synced.instructions,
      syncedAt: now,
    };
  } catch (error) {
    const authRequired = isMcpAuthError(error);
    const message = formatMcpError(error);
    await updateUserMcpServerTools.run(db, {
      id: mcpServerId,
      cached_tools_json: null,
      has_instructions: 0,
      cached_instructions: null,
      tools_synced_at: null,
      auth_required: authRequired ? 1 : 0,
      last_error: message.slice(0, 500),
      updated_at: now,
    });
    return { ok: false, authRequired, error: message };
  }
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
 * falling back to the email local-part or user ID when the display name has no ASCII characters.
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

/**
 * Build a project-unique server alias whose `mcpNamespace(alias)` does not collide with
 * any existing grant's namespace in the same project.
 */
export function buildProjectMcpAlias(
  serverName: string,
  userSlug: string,
  existingAliases: readonly string[],
): string {
  const existingNamespaces = new Set(existingAliases.map((alias) => mcpNamespace(alias)));
  const base = `${serverName}_${userSlug}`;
  if (!existingNamespaces.has(mcpNamespace(base))) return base;

  for (let suffix = 2; suffix < 1000; suffix++) {
    const candidate = `${base}_${suffix}`;
    if (!existingNamespaces.has(mcpNamespace(candidate))) return candidate;
  }
  return `${base}_${crypto.randomUUID().slice(0, 6)}`;
}

export function buildMcpExtensionName(grantId: string): string {
  return `${MCP_EXTENSION_PREFIX}${grantId}`;
}

function truncateSummary(summary: string): string {
  const chars = [...summary];
  if (chars.length <= MAX_SUMMARY_CHARS) return summary;
  return `${chars
    .slice(0, MAX_SUMMARY_CHARS - 1)
    .join("")
    .trimEnd()}…`;
}

function buildGrantNamespace(grant: {
  readonly alias: string;
  readonly granted_by_name: string;
  readonly auth_required: number;
  readonly cached_instructions: string | null;
  readonly config: McpHttpServerConfig;
}): ToolNamespace {
  const instructions = grant.cached_instructions?.trim() || undefined;
  const summary = truncateSummary(mcpServerSummary(grant.config.description, instructions));
  const toolsHint = `Tools of the MCP server "${grant.alias}" (authorized by ${grant.granted_by_name}; find them with searchTools()).`;
  const signInHint =
    grant.auth_required === 1
      ? ` It requires OAuth sign-in by ${grant.granted_by_name} before tools can run.`
      : "";
  const description = summary
    ? `${summary}\n${toolsHint}${signInHint}`
    : `${toolsHint}${signInHint}`;

  return {
    name: mcpNamespace(grant.alias),
    description,
    ...(instructions === undefined ? {} : { instructions }),
  };
}

/**
 * Build `pi-durable` extensions for every MCP server authorized to a project, following the
 * pi-mcp + pi-durable codemode conventions:
 * - Standard tool names via `createMcpToolName(alias, tool)` (deterministic collision hashing)
 * - Standard namespaces via `mcpNamespace(alias)` and `mcpServerSummary(description, instructions)`
 * - `deferred: true` + `callers: ["tools"]`: hidden from default prompt & direct model calls,
 *   discovered on demand via codemode's `searchTools()` / `describeNamespace()` / `describeTool()`
 * - `structuredOutputSchema: createMcpResultSchema(tool.outputSchema)` + full `CallToolResult`
 *   returned in `structuredOutput` for codemode scripts
 */
export async function buildProjectMcpExtensions(
  db: D1Database,
  projectId: string,
  clientManager: McpClientManager,
): Promise<readonly Extension[]> {
  const grants = await listProjectMcpGrants.run(db, { project_id: projectId });
  if (grants.length === 0) return [];

  const prepared = grants.map((grant) => ({
    grant,
    config: parseStoredMcpConfig(grant.config_json),
    tools: parseCachedMcpToolsJson(grant.cached_tools_json),
  }));

  // Count plain sanitized names across all project grants so collisions get pi-mcp's hash suffix
  // deterministically regardless of grant/tool order.
  const plainCounts = new Map<string, number>();
  for (const { grant, tools } of prepared) {
    for (const tool of tools) {
      const plain = createMcpToolName(grant.alias, tool.name);
      plainCounts.set(plain, (plainCounts.get(plain) ?? 0) + 1);
    }
  }

  return prepared.map(({ grant, config, tools: cachedTools }) => {
    const tools = cachedTools.map((mcpTool) => {
      const plain = createMcpToolName(grant.alias, mcpTool.name);
      const name =
        (plainCounts.get(plain) ?? 0) > 1
          ? createMcpToolName(grant.alias, mcpTool.name, () => true)
          : plain;
      const title = mcpTool.title ?? mcpTool.annotations?.title;

      return defineTool({
        name,
        description:
          mcpTool.description?.trim() ||
          title ||
          `MCP tool ${mcpTool.name} from server ${grant.alias}`,
        parameters: normalizeMcpInputSchema(mcpTool.inputSchema),
        structuredOutputSchema: createMcpResultSchema(mcpTool.outputSchema),
        deferred: true,
        callers: ["tools"],
        execute: async (args, _api, context): Promise<ToolExecutionResult> => {
          const callArgs = isRecord(args) ? args : {};
          const result = await clientManager.callTool(
            grant.mcp_server_id,
            mcpTool.name,
            callArgs,
            context.abortSignal,
          );
          const content = await toMcpModelContent(grant.alias, result);
          if (
            result.isError &&
            !content.some((block) => block.type === "text" && block.text.trim() !== "")
          ) {
            content.push({
              type: "text",
              text: `MCP tool ${grant.alias}/${mcpTool.name} returned an error`,
            });
          }
          const limited = await limitMcpContent(content);
          const { _meta: _dropped, ...whole } = result;
          return {
            output: limited.content as ToolResultMessage["content"],
            isError: result.isError === true,
            details: { server: grant.alias, tool: mcpTool.name },
            structuredOutput: whole as unknown as JsonValue,
          };
        },
      });
    });

    return defineExtension({
      name: buildMcpExtensionName(grant.id),
      namespace: buildGrantNamespace({
        alias: grant.alias,
        granted_by_name: grant.granted_by_name,
        auth_required: grant.auth_required,
        cached_instructions: grant.cached_instructions,
        config,
      }),
      tools,
    });
  });
}

export {
  completeMcpSignIn,
  mcpNamespace,
  startMcpSignIn,
  type McpHttpServerConfig,
  type McpOAuthConfig,
  type McpSignInRedirect,
};
