import { OAuthError } from "@cloudflare/workers-oauth-provider";
import { env } from "cloudflare:workers";

export const BGM_OAUTH_AUTHORIZE_URL = "https://bgm.tv/oauth/authorize";
export const BGM_OAUTH_TOKEN_URL = "https://bgm.tv/oauth/access_token";
export const BANGUMI_RESOURCE_URL = `${env.MCP_ORIGIN}/bangumi`;
export const DEFAULT_BGM_USER_AGENT = `jiang-zhexin/cloudflare-mcp/1.0.0 (${BANGUMI_RESOURCE_URL})`;

export interface BgmOAuthTokenResponse {
  access_token: string;
  expires_in: number;
  token_type: string;
  scope?: string | null;
  refresh_token: string;
  user_id?: number;
}

/** Stored in the grant record on the authorization server (encrypted in KV). */
export interface BgmGrantProps {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  userId: number;
}

/** Exposed to the Bangumi MCP resource server via `ctx.props` (omits `refreshToken`). */
export interface BgmAccessTokenProps {
  accessToken: string;
  userId: number;
}

export interface ExchangeBgmCodeOptions {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  state?: string;
}

export async function exchangeBgmAuthorizationCode({
  code,
  clientId,
  clientSecret,
  redirectUri,
  state,
}: ExchangeBgmCodeOptions): Promise<BgmOAuthTokenResponse> {
  const response = await fetch(BGM_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": DEFAULT_BGM_USER_AGENT,
    },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: clientId.trim(),
      client_secret: clientSecret.trim(),
      code,
      redirect_uri: redirectUri,
      ...(state !== undefined ? { state } : {}),
    }),
  });

  if (!response.ok) {
    throw new Error(`Bangumi token endpoint returned ${response.status}`);
  }

  return (await response.json()) as BgmOAuthTokenResponse;
}

export interface RefreshBgmTokenOptions {
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export async function refreshBgmAccessToken({
  refreshToken,
  clientId,
  clientSecret,
  redirectUri,
}: RefreshBgmTokenOptions): Promise<BgmOAuthTokenResponse> {
  let response: Response;
  try {
    response = await fetch(BGM_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": DEFAULT_BGM_USER_AGENT,
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: clientId.trim(),
        client_secret: clientSecret.trim(),
        refresh_token: refreshToken,
        redirect_uri: redirectUri,
      }),
    });
  } catch {
    throw new OAuthError("temporarily_unavailable", {
      description: "Unable to reach Bangumi OAuth service",
      statusCode: 503,
    });
  }

  if (response.status === 400 || response.status === 401) {
    throw new OAuthError("invalid_grant", {
      description: "Bangumi refresh token is invalid or revoked",
    });
  }

  if (response.status === 429) {
    throw new OAuthError("temporarily_unavailable", {
      description: "Bangumi OAuth service is rate limited",
      statusCode: 429,
      headers: { "Retry-After": response.headers.get("Retry-After") ?? "60" },
    });
  }

  if (!response.ok) {
    throw new OAuthError("temporarily_unavailable", {
      description: `Bangumi OAuth service returned ${response.status}`,
      statusCode: 503,
    });
  }

  return (await response.json()) as BgmOAuthTokenResponse;
}
