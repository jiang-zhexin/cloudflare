import { createModels } from "@earendil-works/pi-ai";
import {
  McpAuthRequiredError,
  McpInitializeRejectedError,
  type McpHttpServerConfig,
} from "@earendil-works/pi-mcp";
import {
  createMcpAuthProvider,
  type McpAuthProvider,
  type McpOAuthClientOptions,
  McpOAuthAuthorizationRequiredError,
  type McpOAuthServerStore,
  type McpOAuthState,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";

import { createOwnerCredentialStore } from "@/server/providers/credentials.ts";
import { createRegisteredProvider } from "@/server/providers/registry.ts";
import { KeyedSerialQueue } from "@/server/serial.ts";

import getMcpServerById from "../../sql/get_mcp_server_by_id.sql";
import updateUserMcpServerOAuth from "../../sql/update_user_mcp_server_oauth.sql";
import updateUserMcpServerOAuthChallenge from "../../sql/update_user_mcp_server_oauth_challenge.sql";
import {
  clientMetadataDocuments,
  connectionKey,
  parseStoredMcpConfig,
  isRecord,
  MCP_OAUTH_CALLBACK_URL,
  MCP_OAUTH_CLIENT_NAME,
  type McpProviderAuth,
  toMcpOAuthSettings,
  type RemoteMcpConfig,
  usesOAuth,
} from "./config.ts";

type McpAuthentication = "oauth" | "authorization" | "provider";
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

export function normalizeMcpAuthError(error: unknown, auth: McpAuthentication): unknown {
  if (auth === "oauth" || !isMcpAuthError(error)) return error;
  const message =
    auth === "provider"
      ? "MCP 服务器拒绝了 Provider 凭证，请检查或重新登录所选 Provider。"
      : "MCP 服务器拒绝了 Authorization，请检查已配置的凭证。";
  return new Error(message, { cause: error });
}

class D1McpOAuthServerStore implements McpOAuthServerStore {
  readonly #db: D1Database;
  readonly #mcpServerId: string;
  #configJson: string;
  #previousState: string | null | undefined;
  #pinState: boolean;
  readonly #refreshQueue: KeyedSerialQueue<string>;

  constructor(options: McpOAuthOptions, pinState: boolean) {
    this.#db = options.db;
    this.#mcpServerId = options.mcpServerId;
    this.#configJson = options.configJson;
    this.#refreshQueue = options.refreshQueue ?? new KeyedSerialQueue<string>();
    this.#pinState = pinState;
  }

  async load(): Promise<McpOAuthState | undefined> {
    const row = await getMcpServerById.run(this.#db, { id: this.#mcpServerId });
    if (
      !row ||
      (row.config_json !== this.#configJson &&
        connectionKey(parseStoredMcpConfig(row.config_json)) !==
          connectionKey(parseStoredMcpConfig(this.#configJson)))
    ) {
      throw new Error("MCP 配置已变更，请重新连接。");
    }
    // pi-mcp reloads just before saveTokens(). A sign-out or newer login during the token
    // exchange must invalidate the operation, not become the basis for a stale write.
    if (
      this.#pinState &&
      this.#previousState !== undefined &&
      this.#previousState !== row.oauth_state_json
    ) {
      throw new Error("MCP 授权已变更，请重试。");
    }
    this.#configJson = row.config_json;
    this.#previousState = row.oauth_state_json;
    return parseMcpOAuthState(row.oauth_state_json);
  }

  async save(state: McpOAuthState): Promise<void> {
    const next = JSON.stringify(state);
    const saved = await updateUserMcpServerOAuth.run(this.#db, {
      id: this.#mcpServerId,
      config_json: this.#configJson,
      previous_state: this.#previousState ?? null,
      oauth_state_json: next,
      updated_at: Date.now(),
    });
    if (!saved) throw new Error("MCP 配置或授权已变更，请重试。");
    this.#previousState = next;
  }

  withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.#refreshQueue.run(this.#mcpServerId, async () => {
      const pinned = this.#pinState;
      // A long-lived auth provider may adopt fresher tokens before taking the lock.
      if (!pinned) this.#previousState = undefined;
      this.#pinState = true;
      try {
        return await fn();
      } finally {
        this.#pinState = pinned;
      }
    });
  }
}

interface McpOAuthOptions {
  readonly db: D1Database;
  readonly mcpServerId: string;
  readonly config: McpHttpServerConfig;
  readonly configJson: string;
  readonly refreshQueue?: KeyedSerialQueue<string>;
}

export function buildMcpOAuthClientOptions(
  options: McpOAuthOptions,
  pinState = true,
): McpOAuthClientOptions {
  return {
    serverUrl: options.config.url,
    store: new D1McpOAuthServerStore(options, pinState),
    settings: toMcpOAuthSettings(options.config.oauth),
    clientName: MCP_OAUTH_CLIENT_NAME,
    clientMetadataDocuments,
  };
}

function createD1McpAuthProvider(options: McpOAuthOptions): McpAuthProvider {
  const client = buildMcpOAuthClientOptions(options, false);
  let pendingChallengeWrite: Promise<void> = Promise.resolve();
  const provider = createMcpAuthProvider({
    ...client,
    settings: () => client.settings,
    redirectUrl: MCP_OAUTH_CALLBACK_URL,
    onChallenge: (challenge) => {
      pendingChallengeWrite = pendingChallengeWrite
        .then(() =>
          updateUserMcpServerOAuthChallenge.run(options.db, {
            id: options.mcpServerId,
            config_json: options.configJson,
            oauth_challenge_json: JSON.stringify(challenge),
            updated_at: Date.now(),
          }),
        )
        .catch(() => undefined);
    },
  });

  return {
    token: () => provider.token(),
    onUnauthorized: provider.onUnauthorized,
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

export function projectAuth(
  options: McpOAuthOptions & { config: RemoteMcpConfig; userId: string },
): { authentication: McpAuthentication; provider?: McpAuthProvider } {
  if (options.config.auth)
    return {
      authentication: "provider",
      provider: createMcpProviderAuth(options.db, options.userId, options.config.auth),
    };
  if (usesOAuth(options.config))
    return { authentication: "oauth", provider: createD1McpAuthProvider(options) };
  return { authentication: "authorization" };
}
