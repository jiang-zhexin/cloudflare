import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai";

export const OPENAI_CODEX_PROVIDER_ID = "openai-codex" as const;

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_BASE_URL = "https://auth.openai.com";
const TOKEN_URL = `${AUTH_BASE_URL}/oauth/token`;
const DEVICE_USER_CODE_URL = `${AUTH_BASE_URL}/api/accounts/deviceauth/usercode`;
const DEVICE_TOKEN_URL = `${AUTH_BASE_URL}/api/accounts/deviceauth/token`;
export const DEVICE_VERIFICATION_URI = `${AUTH_BASE_URL}/codex/device`;
const DEVICE_REDIRECT_URI = `${AUTH_BASE_URL}/deviceauth/callback`;
const DEVICE_CODE_TIMEOUT_SECONDS = 15 * 60;
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

export interface OpenAICodexOAuthCredential extends OAuthCredential {
  readonly accountId: string;
}

export interface OpenAICodexDeviceAuthStart {
  readonly deviceAuthId: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly intervalSeconds: number;
  readonly expiresInSeconds: number;
}

export type OpenAICodexDeviceAuthPollResult =
  | { readonly status: "pending" }
  | { readonly status: "slow_down" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "complete"; readonly credential: OpenAICodexOAuthCredential };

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

export function extractOpenAICodexAccountId(accessToken: string): string | null {
  const payload = decodeJwtPayload(accessToken);
  const authClaim = payload?.[JWT_CLAIM_PATH];
  if (typeof authClaim !== "object" || authClaim === null) return null;
  const accountId = (authClaim as Record<string, unknown>).chatgpt_account_id;
  return typeof accountId === "string" && accountId.length > 0 ? accountId : null;
}

async function parseTokenResponse(
  response: Response,
  operation: "exchange" | "refresh",
): Promise<OpenAICodexOAuthCredential> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      `OpenAI Codex token ${operation} failed (${response.status}): ${text || response.statusText}`,
    );
  }

  const raw: unknown = await response.json();
  const data = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
  const access = typeof data?.access_token === "string" ? data.access_token : "";
  const refresh = typeof data?.refresh_token === "string" ? data.refresh_token : "";
  const expiresIn = typeof data?.expires_in === "number" ? data.expires_in : Number.NaN;

  if (!access || !refresh || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error(`OpenAI Codex token ${operation} response missing required fields`);
  }

  const accountId = extractOpenAICodexAccountId(access);
  if (!accountId) {
    throw new Error("Failed to extract ChatGPT account ID from access token");
  }

  return {
    type: "oauth",
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000,
    accountId,
  };
}

export async function startOpenAICodexDeviceAuth(
  signal?: AbortSignal,
): Promise<OpenAICodexDeviceAuthStart> {
  const response = await fetch(DEVICE_USER_CODE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error("OpenAI Codex device code login is not enabled on the OpenAI auth server.");
    }
    const responseBody = await response.text().catch(() => "");
    throw new Error(
      `OpenAI Codex device code request failed (${response.status})${responseBody ? `: ${responseBody}` : ""}`,
    );
  }

  const raw: unknown = await response.json();
  const data = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
  const deviceAuthId = typeof data?.device_auth_id === "string" ? data.device_auth_id : "";
  const userCode = typeof data?.user_code === "string" ? data.user_code : "";
  const rawInterval = data?.interval;
  const intervalSeconds =
    typeof rawInterval === "string"
      ? Number(rawInterval.trim())
      : typeof rawInterval === "number"
        ? rawInterval
        : Number.NaN;

  if (!deviceAuthId || !userCode || !Number.isFinite(intervalSeconds) || intervalSeconds < 0) {
    throw new Error("Invalid OpenAI Codex device code response");
  }

  return {
    deviceAuthId,
    userCode,
    verificationUri: DEVICE_VERIFICATION_URI,
    intervalSeconds: Math.max(3, Math.ceil(intervalSeconds)),
    expiresInSeconds: DEVICE_CODE_TIMEOUT_SECONDS,
  };
}

export async function exchangeOpenAICodexAuthorizationCode(
  code: string,
  codeVerifier: string,
  redirectUri: string,
  signal?: AbortSignal,
): Promise<OpenAICodexOAuthCredential> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  return parseTokenResponse(response, "exchange");
}

export async function pollOpenAICodexDeviceAuthOnce(
  deviceAuthId: string,
  userCode: string,
  signal?: AbortSignal,
): Promise<OpenAICodexDeviceAuthPollResult> {
  const response = await fetch(DEVICE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      device_auth_id: deviceAuthId,
      user_code: userCode,
    }),
    ...(signal === undefined ? {} : { signal }),
  });

  if (response.ok) {
    const raw: unknown = await response.json();
    const data = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
    const authorizationCode =
      typeof data?.authorization_code === "string" ? data.authorization_code : "";
    const codeVerifier = typeof data?.code_verifier === "string" ? data.code_verifier : "";

    if (!authorizationCode || !codeVerifier) {
      return {
        status: "failed",
        message: "OpenAI 返回的设备授权响应缺少必要字段。",
      };
    }

    const credential = await exchangeOpenAICodexAuthorizationCode(
      authorizationCode,
      codeVerifier,
      DEVICE_REDIRECT_URI,
      signal,
    );
    return { status: "complete", credential };
  }

  if (response.status === 403 || response.status === 404) {
    return { status: "pending" };
  }

  const responseBody = await response.text().catch(() => "");
  let errorCode: string | undefined;
  try {
    const parsed = JSON.parse(responseBody) as {
      error?: string | { code?: string };
    };
    const err = parsed?.error;
    errorCode = typeof err === "object" && err !== null ? err.code : err;
  } catch {
    // Response body is not JSON.
  }

  if (errorCode === "deviceauth_authorization_pending") {
    return { status: "pending" };
  }
  if (errorCode === "slow_down") {
    return { status: "slow_down" };
  }

  return {
    status: "failed",
    message: `OpenAI 设备码授权失败 (${response.status})${responseBody ? `: ${responseBody}` : ""}`,
  };
}

export async function refreshOpenAICodexToken(
  refreshToken: string,
  signal?: AbortSignal,
): Promise<OpenAICodexOAuthCredential> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }),
    ...(signal === undefined ? {} : { signal }),
  });
  return parseTokenResponse(response, "refresh");
}

/**
 * Pure Web-API OpenAI Codex OAuth implementation for Cloudflare Workers.
 * Avoids pi-ai's dynamic OAuth loader and Node.js `node:http` callback server.
 */
export const workersOpenAICodexOAuth: OAuthAuth = {
  name: "OpenAI (ChatGPT Plus/Pro)",
  isSubscription: true,
  login() {
    return Promise.reject(
      new Error("OpenAI Codex OAuth login is managed via the Device Code HTTP endpoints"),
    );
  },
  refresh(credential, signal) {
    return refreshOpenAICodexToken(credential.refresh, signal);
  },
  async toAuth(credential) {
    return { apiKey: credential.access };
  },
};
