import type { FetchFunction, OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";

export const OPENAI_PROVIDER_ID = "openai" as const;

const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "Zhexin Cloud";
const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const RESOURCE = "https://api.openai.com/v1";
export const OPENAI_CHATGPT_REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
export const OPENAI_CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;
const PENDING_FLOW_TTL_MS = 15 * 60 * 1000;

export class OpenAIChatGPTCallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpenAIChatGPTCallbackError";
  }
}

export interface OpenAIChatGPTOAuthCredential extends OAuthCredential {
  readonly clientId: string;
  readonly scopes: readonly string[];
  readonly accountId?: string;
}

export interface OpenAIChatGPTPendingStart {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly hostId: string;
  readonly expiresAt: number;
}

export interface ParsedOpenAIChatGPTCallback {
  readonly code: string;
  readonly state: string;
  readonly clientId: string;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

async function createPkcePair(): Promise<{
  readonly verifier: string;
  readonly challenge: string;
}> {
  const verifier = randomBase64Url(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return {
    verifier,
    challenge: encodeBase64Url(new Uint8Array(digest)),
  };
}

export function createAgentHostId(): string {
  return `urn:uuid:${crypto.randomUUID().toLowerCase()}`;
}

export async function buildOpenAIChatGPTAuthorizationStart(
  hostId: string,
): Promise<OpenAIChatGPTPendingStart> {
  const { verifier, challenge } = await createPkcePair();
  const state = randomBase64Url(32);
  const nonce = randomBase64Url(32);

  const authorizationUrl = new URL(AUTHORIZE_URL);
  authorizationUrl.search = new URLSearchParams({
    client_id: DYNAMIC_CLIENT_ID,
    agent_name_hint: AGENT_NAME_HINT,
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: OPENAI_CHATGPT_REDIRECT_URI,
    resource: RESOURCE,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  }).toString();

  return {
    authorizationUrl: authorizationUrl.toString(),
    redirectUri: OPENAI_CHATGPT_REDIRECT_URI,
    state,
    nonce,
    codeVerifier: verifier,
    hostId,
    expiresAt: Date.now() + PENDING_FLOW_TTL_MS,
  };
}

export function parseOpenAIChatGPTCallbackUrl(rawInput: string): ParsedOpenAIChatGPTCallback {
  let url: URL;
  try {
    url = new URL(rawInput.trim());
  } catch {
    throw new OpenAIChatGPTCallbackError("请粘贴浏览器地址栏中完整的回调 URL。");
  }

  const expected = new URL(OPENAI_CHATGPT_REDIRECT_URI);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new OpenAIChatGPTCallbackError(`回调 URL 必须以 ${OPENAI_CHATGPT_REDIRECT_URI} 开头。`);
  }

  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description");
    throw new OpenAIChatGPTCallbackError(
      description
        ? `ChatGPT 授权未完成：${description} (${error})`
        : `ChatGPT 授权未完成：${error}`,
    );
  }

  const code = url.searchParams.get("code")?.trim();
  if (!code) {
    throw new OpenAIChatGPTCallbackError("回调 URL 中缺少授权码 (code)。");
  }

  const state = url.searchParams.get("state")?.trim();
  if (!state) {
    throw new OpenAIChatGPTCallbackError("回调 URL 中缺少状态参数 (state)。");
  }

  const clientId = url.searchParams.get("client_id")?.trim();
  if (!clientId) {
    throw new OpenAIChatGPTCallbackError("回调 URL 中缺少 OpenAI 颁发的 client_id。");
  }

  return { code, state, clientId };
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const decoded = new TextDecoder().decode(bytes);
    const parsed: unknown = JSON.parse(decoded);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function audienceMatches(aud: unknown, expectedClientId: string): boolean {
  if (typeof aud === "string") return aud === expectedClientId;
  if (Array.isArray(aud)) return aud.some((entry) => entry === expectedClientId);
  return false;
}

function extractAccountLabel(
  idToken: string,
  expectedClientId: string,
  expectedNonce?: string,
): string | undefined {
  const payload = decodeJwtPayload(idToken);
  if (payload === null) {
    throw new Error("OpenAI 返回的 ID token 格式无效。");
  }

  if (payload.iss !== ISSUER) {
    throw new Error("OpenAI ID token issuer 不匹配。");
  }
  if (!audienceMatches(payload.aud, expectedClientId)) {
    throw new Error("OpenAI ID token audience 不匹配。");
  }
  if (expectedNonce !== undefined && payload.nonce !== expectedNonce) {
    throw new Error("OpenAI ID token nonce 校验失败，请重新发起授权。");
  }
  if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now() - 60_000) {
    throw new Error("OpenAI ID token 已过期，请重新发起授权。");
  }

  const email = typeof payload.email === "string" ? payload.email.trim() : "";
  if (email.length > 0) return email;
  const sub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  return sub.length > 0 ? sub : undefined;
}

function requireTokenString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`OpenAI OAuth token 响应缺少有效字段：${field}`);
  }
  return value;
}

async function requestToken(
  body: URLSearchParams,
  operation: "exchange" | "refresh",
  signal?: AbortSignal,
  fetchImpl: FetchFunction = globalThis.fetch,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `OpenAI OAuth token ${operation} failed (${response.status}): ${text || response.statusText}`,
    );
  }

  const raw: unknown = await response.json();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`OpenAI OAuth token ${operation} response must be a JSON object`);
  }
  return raw as Record<string, unknown>;
}

function credentialFromTokenResponse(
  token: Record<string, unknown>,
  clientId: string,
  accountId: string | undefined,
): OpenAIChatGPTOAuthCredential {
  const access = requireTokenString(token.access_token, "access_token");
  const refresh = requireTokenString(token.refresh_token, "refresh_token");
  const scope = requireTokenString(token.scope, "scope");
  const expiresIn = token.expires_in;

  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("OpenAI OAuth token 响应缺少有效的 expires_in");
  }

  const scopes = scope.trim().split(/\s+/).filter(Boolean);
  if (!scopes.includes(DIRECT_TOKEN_SCOPE)) {
    throw new OpenAIChatGPTCallbackError(
      "未授予 ChatGPT 套餐用量权限 (chatgpt.tokens.use.direct)。请在授权页面允许使用 ChatGPT 套餐并确认账号为 Plus / Pro。",
    );
  }

  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000 - EXPIRY_MARGIN_MS,
    clientId,
    scopes,
    ...(accountId === undefined ? {} : { accountId }),
  };
}

export async function exchangeOpenAIChatGPTAuthorizationCode(input: {
  readonly code: string;
  readonly codeVerifier: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly expectedNonce: string;
  readonly signal?: AbortSignal;
}): Promise<OpenAIChatGPTOAuthCredential> {
  const token = await requestToken(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
      resource: RESOURCE,
    }),
    "exchange",
    input.signal,
  );

  const idToken = requireTokenString(token.id_token, "id_token");
  const accountId = extractAccountLabel(idToken, input.clientId, input.expectedNonce);
  return credentialFromTokenResponse(token, input.clientId, accountId);
}

export async function refreshOpenAIChatGPTToken(
  credential: OAuthCredential,
  signal?: AbortSignal,
  fetchImpl: FetchFunction = globalThis.fetch,
): Promise<OpenAIChatGPTOAuthCredential> {
  const clientId = typeof credential.clientId === "string" ? credential.clientId.trim() : "";
  if (clientId.length === 0) {
    throw new Error("当前 ChatGPT OAuth 凭证缺少 client_id，请前往工作台重新授权。");
  }

  const token = await requestToken(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: credential.refresh,
      resource: RESOURCE,
    }),
    "refresh",
    signal,
    fetchImpl,
  );

  const existingAccountId =
    typeof credential.accountId === "string" && credential.accountId.trim().length > 0
      ? credential.accountId.trim()
      : undefined;
  const refreshedAccountId =
    typeof token.id_token === "string" && token.id_token.trim().length > 0
      ? extractAccountLabel(token.id_token, clientId)
      : existingAccountId;

  return credentialFromTokenResponse(token, clientId, refreshedAccountId);
}

/**
 * Pure Web-API Sign in with ChatGPT (SIWC) OAuth implementation for Cloudflare Workers.
 * Uses OpenAI's official Responses API (https://api.openai.com/v1) and avoids pi-ai's
 * dynamic Node.js callback server loader.
 */
export function createWorkersOpenAIChatGPTOAuth(
  fetchImpl: FetchFunction = globalThis.fetch,
): OAuthAuth {
  return {
    name: "OpenAI (ChatGPT subscription)",
    isSubscription: true,
    loginLabel: "Sign in with ChatGPT",
    login() {
      return Promise.reject(
        new Error("Sign in with ChatGPT login is managed via the workspace HTTP endpoints"),
      );
    },
    refresh(credential, signal) {
      return refreshOpenAIChatGPTToken(credential, signal, fetchImpl);
    },
    async toAuth(credential) {
      return { apiKey: credential.access };
    },
  };
}

export const workersOpenAIChatGPTOAuth: OAuthAuth = createWorkersOpenAIChatGPTOAuth();
