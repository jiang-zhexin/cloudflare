import type { FetchFunction, OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";

import {
  agyCredential,
  AGY_PROJECT_HEADER,
  agyJsonRequest,
  onboardAgy,
  type AgyOAuthCredential,
} from "./core.ts";

const CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const CLIENT_SECRET = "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";
const SCOPES = ["cloud-platform", "userinfo.email", "aicode"].map(
  (scope) => `https://www.googleapis.com/auth/${scope}`,
);
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";

/**
 * Google ignores the port for loopback redirects on desktop OAuth clients, so a fixed
 * port is enough for the browser to hand the authorization code back to the user.
 */
export const AGY_REDIRECT_URI = "http://127.0.0.1:34115/";
const PENDING_FLOW_TTL_MS = 15 * 60 * 1000;
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

export class AgyOAuthCallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgyOAuthCallbackError";
  }
}

export interface AgyPendingStart {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly expiresAt: number;
}

export interface ParsedAgyCallback {
  readonly code: string;
  readonly state: string;
}

interface GoogleToken {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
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

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomBase64Url(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: encodeBase64Url(new Uint8Array(digest)) };
}

async function requestToken(
  params: Record<string, string>,
  signal: AbortSignal,
  fetchImpl: FetchFunction = globalThis.fetch,
): Promise<GoogleToken> {
  const token = await agyJsonRequest<GoogleToken>(
    TOKEN_URL,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        ...params,
      }).toString(),
    },
    signal,
    fetchImpl,
  );

  if (
    typeof token.access_token !== "string" ||
    token.access_token.length === 0 ||
    !Number.isFinite(token.expires_in) ||
    token.expires_in <= 0 ||
    (token.refresh_token !== undefined && typeof token.refresh_token !== "string")
  ) {
    throw new Error("Google 返回了无效的 OAuth token 响应。");
  }
  return token;
}

export async function buildAgyAuthorizationStart(): Promise<AgyPendingStart> {
  const { verifier, challenge } = await createPkcePair();
  const state = randomBase64Url(32);

  const authorizationUrl = new URL(AUTHORIZE_URL);
  authorizationUrl.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: AGY_REDIRECT_URI,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();

  return {
    authorizationUrl: authorizationUrl.toString(),
    redirectUri: AGY_REDIRECT_URI,
    state,
    codeVerifier: verifier,
    expiresAt: Date.now() + PENDING_FLOW_TTL_MS,
  };
}

export function parseAgyCallbackUrl(rawInput: string): ParsedAgyCallback {
  let url: URL;
  try {
    url = new URL(rawInput.trim());
  } catch {
    throw new AgyOAuthCallbackError("请粘贴浏览器地址栏中完整的回调 URL。");
  }

  const expected = new URL(AGY_REDIRECT_URI);
  if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
    throw new AgyOAuthCallbackError(`回调 URL 必须以 ${AGY_REDIRECT_URI} 开头。`);
  }

  const error = url.searchParams.get("error");
  if (error) {
    const description = url.searchParams.get("error_description");
    throw new AgyOAuthCallbackError(
      description ? `Google 授权未完成：${description} (${error})` : `Google 授权未完成：${error}`,
    );
  }

  const code = url.searchParams.get("code")?.trim();
  if (!code) {
    throw new AgyOAuthCallbackError("回调 URL 中缺少授权码 (code)。");
  }

  const state = url.searchParams.get("state")?.trim();
  if (!state) {
    throw new AgyOAuthCallbackError("回调 URL 中缺少状态参数 (state)。");
  }

  return { code, state };
}

async function fetchAccountEmail(
  access: string,
  signal: AbortSignal,
  fetchImpl?: FetchFunction,
): Promise<string | undefined> {
  try {
    const profile = await agyJsonRequest<{ email?: unknown }>(
      USERINFO_URL,
      { headers: { Authorization: `Bearer ${access}` } },
      signal,
      fetchImpl,
    );
    return typeof profile.email === "string" && profile.email.trim().length > 0
      ? profile.email.trim()
      : undefined;
  } catch {
    // The email is only used as a credential label; ignore failures.
    return undefined;
  }
}

export async function exchangeAgyAuthorizationCode(input: {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly signal: AbortSignal;
  readonly fetchImpl?: FetchFunction;
}): Promise<AgyOAuthCredential> {
  const token = await requestToken(
    {
      grant_type: "authorization_code",
      code: input.code,
      code_verifier: input.codeVerifier,
      redirect_uri: input.redirectUri,
    },
    input.signal,
    input.fetchImpl,
  );
  if (!token.refresh_token) {
    throw new AgyOAuthCallbackError("Google 未返回 refresh token，请重新授权并同意全部权限。");
  }

  const backend = await onboardAgy(token.access_token, input.signal, input.fetchImpl);
  const accountId = await fetchAccountEmail(token.access_token, input.signal, input.fetchImpl);

  return {
    type: "oauth",
    access: token.access_token,
    refresh: token.refresh_token,
    expires: Date.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
    project: backend.project,
    endpoint: backend.endpoint,
    ...(accountId === undefined ? {} : { accountId }),
  };
}

export async function refreshAgyToken(
  credential: OAuthCredential,
  signal: AbortSignal,
  fetchImpl?: FetchFunction,
): Promise<AgyOAuthCredential> {
  const current = agyCredential(credential);
  const token = await requestToken(
    { grant_type: "refresh_token", refresh_token: current.refresh },
    signal,
    fetchImpl,
  );
  return {
    ...current,
    access: token.access_token,
    refresh: token.refresh_token ?? current.refresh,
    expires: Date.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS,
  };
}

/**
 * Pure Web-API Antigravity OAuth implementation for Cloudflare Workers.
 * The interactive loopback callback is replaced by an explicit callback-URL exchange.
 */
export function createWorkersAgyOAuth(fetchImpl?: FetchFunction): OAuthAuth {
  return {
    name: "Antigravity",
    isSubscription: true,
    loginLabel: "Sign in with Google",
    login() {
      return Promise.reject(new Error("请在模型凭证中发起 Antigravity 授权。"));
    },
    refresh(credential, signal) {
      return refreshAgyToken(credential, signal, fetchImpl);
    },
    async toAuth(credential) {
      const { access, project, endpoint } = agyCredential(credential);
      return { apiKey: access, baseUrl: endpoint, headers: { [AGY_PROJECT_HEADER]: project } };
    },
  };
}
