import {
  completeMcpSignIn,
  createMcpAuthProvider,
  startMcpSignIn,
  type McpClientMetadataDocuments,
  type McpOAuthClientOptions,
  type McpOAuthServerStore,
  type McpOAuthState,
  type McpSignInRedirect,
} from "@earendil-works/pi-mcp/oauth";

import getMcpServerById from "../sql/get_mcp_server_by_id.sql";
import updateUserMcpServerOAuth from "../sql/update_user_mcp_server_oauth.sql";
import { KeyedSerialQueue } from "./serial.ts";

export const MCP_OAUTH_BASE_PATH = "/api/mcp/oauth";
export const MCP_OAUTH_CALLBACK_PATH = `${MCP_OAUTH_BASE_PATH}/callback`;
export const MCP_OAUTH_CLIENT_NAME = "Zhexin Pi";
export const MCP_OAUTH_PENDING_FLOW_TTL_MS = 15 * 60 * 1000;

export function parseMcpOAuthState(raw: string | null): McpOAuthState | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const record = parsed as Partial<McpOAuthState>;
    if (typeof record.serverUrl !== "string") return undefined;
    return record as McpOAuthState;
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
  readonly serverUrl: string;
  readonly appOrigin?: string;
  readonly refreshQueue?: KeyedSerialQueue<string>;
}): McpOAuthClientOptions {
  const documents = buildClientMetadataDocuments(options.appOrigin);
  return {
    serverUrl: options.serverUrl,
    store: new D1McpOAuthServerStore(options.db, options.mcpServerId, options.refreshQueue),
    settings: { clientRegistration: "auto" },
    clientName: MCP_OAUTH_CLIENT_NAME,
    ...(documents === undefined ? {} : { clientMetadataDocuments: documents }),
  };
}

export function createD1McpAuthProvider(options: {
  readonly db: D1Database;
  readonly mcpServerId: string;
  readonly serverUrl: string;
  readonly appOrigin?: string;
  readonly refreshQueue?: KeyedSerialQueue<string>;
}) {
  const client = buildMcpOAuthClientOptions(options);
  const redirectUrl = options.appOrigin
    ? `${options.appOrigin.replace(/\/+$/, "")}${MCP_OAUTH_CALLBACK_PATH}`
    : undefined;

  return createMcpAuthProvider({
    serverUrl: client.serverUrl,
    store: client.store,
    settings: () => client.settings,
    clientName: client.clientName,
    ...(client.clientMetadataDocuments === undefined
      ? {}
      : { clientMetadataDocuments: client.clientMetadataDocuments }),
    ...(redirectUrl === undefined ? {} : { redirectUrl }),
    onChallenge: () => undefined,
  });
}

export { completeMcpSignIn, startMcpSignIn, type McpSignInRedirect };
