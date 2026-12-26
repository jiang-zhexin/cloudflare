import {
  type McpHttpServerConfig,
  type McpOAuthConfig,
  validateMcpServerConfig,
} from "@earendil-works/pi-mcp";
import type { McpClientMetadataDocuments, McpOAuthSettings } from "@earendil-works/pi-mcp/oauth";
import { env } from "cloudflare:workers";
import * as v from "valibot";

const MCP_OAUTH_BASE_URL = `${env.PI_ORIGIN}/api/mcp/oauth`;
export const MCP_OAUTH_CALLBACK_URL = `${MCP_OAUTH_BASE_URL}/callback`;
export const MCP_OAUTH_CLIENT_NAME = "Zhexin Pi";
export const MCP_OAUTH_PENDING_FLOW_TTL_MS = 15 * 60 * 1000;

const piUrl = new URL(env.PI_ORIGIN);
export const clientMetadataDocuments: McpClientMetadataDocuments | undefined =
  piUrl.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(piUrl.hostname)
    ? {
        baseUrl: MCP_OAUTH_BASE_URL,
        listsRedirectUrl: (url) => url === MCP_OAUTH_CALLBACK_URL,
      }
    : undefined;

export function buildCimdDocument(callbackId?: string) {
  const suffix = callbackId ? `/${encodeURIComponent(callbackId)}` : "";
  return {
    client_id: `${MCP_OAUTH_BASE_URL}${suffix}/client.json`,
    client_name: MCP_OAUTH_CLIENT_NAME,
    client_uri: env.PI_ORIGIN,
    redirect_uris: [`${MCP_OAUTH_CALLBACK_URL}${suffix}`],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

const mcpProviderAuthSchema = v.object({
  provider: v.pipe(v.string(), v.nonEmpty()),
  credentialId: v.pipe(v.string(), v.nonEmpty()),
});

export type McpProviderAuth = v.InferOutput<typeof mcpProviderAuthSchema>;
export type RemoteMcpConfig = McpHttpServerConfig & { readonly auth?: McpProviderAuth };

export type RemoteMcpConfigValidation =
  | { readonly ok: true; readonly config: RemoteMcpConfig }
  | { readonly ok: false; readonly error: string };

/** Validate Streamable HTTP settings and any owner-bound Provider credential reference. */
export function validateRemoteMcpConfig(name: string, raw: unknown): RemoteMcpConfigValidation {
  const validated = validateMcpServerConfig(
    name,
    raw,
    clientMetadataDocuments === undefined
      ? {}
      : {
          checkMetadataDocumentCallback: (callbackUrl) =>
            callbackUrl === undefined || clientMetadataDocuments.listsRedirectUrl(callbackUrl)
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
    timeout: rawConfig.timeout,
    protocol: rawConfig.protocol,
    description: description || undefined,
    headers,
    oauth,
    auth,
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
    clientId: oauth.clientId?.trim() || undefined,
    clientSecret: oauth.clientSecret?.trim() || undefined,
    scope: oauth.scope?.trim() || undefined,
    clientName: oauth.clientName?.trim() || undefined,
    clientRegistration: oauth.clientRegistration,
    authServerMetadataUrl: oauth.authServerMetadataUrl?.trim() || undefined,
  };
  return Object.values(cleaned).some((value) => value !== undefined) ? cleaned : undefined;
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

export function getAdditionalMcpHeaders(config: McpHttpServerConfig) {
  return Object.entries(config.headers ?? {}).filter(([key]) => !isAuthorizationHeader(key));
}

export function toMcpOAuthSettings(oauth: McpOAuthConfig | undefined): McpOAuthSettings {
  if (!oauth) return {};
  return {
    clientId: oauth.clientId,
    clientSecret: oauth.clientSecret,
    scope: oauth.scope,
    clientName: oauth.clientName,
    clientRegistration: oauth.clientRegistration,
    authServerMetadataUrl:
      oauth.authServerMetadataUrl === undefined ? undefined : new URL(oauth.authServerMetadataUrl),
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Labels do not affect an established session or the identity of its cached tools.
export function connectionKey(config: RemoteMcpConfig): string {
  const { description: _description, ...transport } = config;
  return JSON.stringify(transport);
}
