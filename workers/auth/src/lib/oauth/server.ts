import {
  type AuthRequest,
  OAuthAuthorizationServer,
  type OAuthHelpers,
  type TokenExchangeCallbackOptions,
  type TokenExchangeCallbackResult,
} from "@cloudflare/workers-oauth-provider";

import {
  BGM_OAUTH_AUTHORIZE_URL,
  type BgmAccessTokenProps,
  type BgmGrantProps,
  refreshBgmAccessToken,
} from "./bangumi.ts";

export const OAUTH_ISSUER = import.meta.env.DEV
  ? "http://localhost:8787"
  : "https://auth.zhexin.org";

export const BANGUMI_MCP_RESOURCE = import.meta.env.DEV
  ? "http://localhost:8791/bangumi"
  : "https://mcp.zhexin.org/bangumi";

export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const BANGUMI_CALLBACK_PATH = "/oauth/callback/bangumi";
export const BANGUMI_REDIRECT_URI = `${OAUTH_ISSUER}${BANGUMI_CALLBACK_PATH}`;

export const BANGUMI_MCP_SCOPE = "bangumi:mcp";
export const OFFLINE_ACCESS_SCOPE = "offline_access";

export interface OAuthScopeDescriptor {
  readonly scope: string;
  readonly label: string;
  readonly description: string;
  readonly required?: boolean;
}

export interface OAuthResourceConfig {
  readonly resource: string;
  readonly name: string;
  readonly description: string;
  readonly allowedScopes: readonly string[];
  readonly defaultScopes: readonly string[];
  readonly scopeDescriptors: readonly OAuthScopeDescriptor[];
  startAuthorization(
    request: AuthRequest,
    env: Env,
    oauth: OAuthHelpers,
    headers?: Headers,
  ): Promise<{ redirectTo: string; headers: Headers }>;
  onTokenExchange?(
    options: TokenExchangeCallbackOptions<Env>,
  ): Promise<TokenExchangeCallbackResult | void> | TokenExchangeCallbackResult | void;
}

export const bangumiResource: OAuthResourceConfig = {
  resource: BANGUMI_MCP_RESOURCE,
  name: "Bangumi MCP",
  description: "通过你的 Bangumi（bgm.tv）账号查询条目与管理个人收藏、评分和观看进度。",
  allowedScopes: [BANGUMI_MCP_SCOPE, OFFLINE_ACCESS_SCOPE],
  defaultScopes: [BANGUMI_MCP_SCOPE],
  scopeDescriptors: [
    {
      scope: BANGUMI_MCP_SCOPE,
      label: "访问与管理 Bangumi 数据",
      description: "查询条目信息、个人资料，以及读写你的 Bangumi 收藏、评分与剧集进度。",
      required: true,
    },
    {
      scope: OFFLINE_ACCESS_SCOPE,
      label: "保持授权状态",
      description: "允许客户端在令牌过期后自动刷新访问凭证，无需频繁重新授权。",
    },
  ],
  async startAuthorization(request, env, oauth, baseHeaders) {
    const { state, headers } = await oauth.beginUpstream(
      request,
      baseHeaders ? { headers: baseHeaders } : undefined,
    );
    const url = new URL(BGM_OAUTH_AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: env.BGM_CLIENT_ID.trim(),
      response_type: "code",
      redirect_uri: BANGUMI_REDIRECT_URI,
      state,
    }).toString();

    return { redirectTo: url.href, headers };
  },
  async onTokenExchange({ grantType, props, env }) {
    const grant = props as BgmGrantProps;
    switch (grantType) {
      case "authorization_code": {
        const accessTokenProps: BgmAccessTokenProps = {
          accessToken: grant.accessToken,
          userId: grant.userId,
        };
        return {
          accessTokenProps,
          accessTokenTTL: grant.expiresIn,
        };
      }
      case "refresh_token": {
        const refreshed = await refreshBgmAccessToken({
          refreshToken: grant.refreshToken,
          clientId: env.BGM_CLIENT_ID,
          clientSecret: env.BGM_CLIENT_SECRET,
          redirectUri: BANGUMI_REDIRECT_URI,
        });
        const userId = refreshed.user_id ?? grant.userId;
        const newProps: BgmGrantProps = {
          accessToken: refreshed.access_token,
          refreshToken: refreshed.refresh_token,
          expiresIn: refreshed.expires_in,
          userId,
        };
        const accessTokenProps: BgmAccessTokenProps = {
          accessToken: refreshed.access_token,
          userId,
        };
        return {
          newProps,
          accessTokenProps,
          accessTokenTTL: refreshed.expires_in,
        };
      }
      default:
        return;
    }
  },
};

export const OAUTH_RESOURCES: Readonly<Record<string, OAuthResourceConfig>> = {
  [bangumiResource.resource]: bangumiResource,
};

const ALL_SCOPES = [
  ...new Set(Object.values(OAUTH_RESOURCES).flatMap((item) => item.allowedScopes)),
];

export const authorizationServer = new OAuthAuthorizationServer<Env>({
  issuer: OAUTH_ISSUER,
  authorizeEndpoint: OAUTH_AUTHORIZE_PATH,
  tokenEndpoint: OAUTH_TOKEN_PATH,
  clientRegistrationEndpoint: OAUTH_REGISTER_PATH,
  resources: Object.keys(OAUTH_RESOURCES),
  scopesSupported: ALL_SCOPES,
  clientIdMetadataDocumentEnabled: true,
  refreshTokenIdleTTL: 30 * 24 * 60 * 60,
  tokenExchangeCallback: async (options) => {
    const resource = OAUTH_RESOURCES[options.resource];
    if (!resource?.onTokenExchange) return;
    return resource.onTokenExchange(options);
  },
});

export function getResourceConfig(resource: string | undefined): OAuthResourceConfig | undefined {
  return resource ? OAUTH_RESOURCES[resource] : undefined;
}

export function resolveEffectiveScopes(
  requestedScopes: readonly string[],
  config: OAuthResourceConfig,
): string[] {
  const allowed = new Set(config.allowedScopes);
  const filtered = [...new Set(requestedScopes.filter((scope) => allowed.has(scope)))];
  const hasBusinessScope = filtered.some((scope) => scope !== OFFLINE_ACCESS_SCOPE);
  if (hasBusinessScope) return filtered;
  return [...new Set([...config.defaultScopes, ...filtered])];
}
