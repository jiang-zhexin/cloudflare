import { AuthorizationError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { methodNotAllowed } from "hono/method-not-allowed";

import { type BgmGrantProps, exchangeBgmAuthorizationCode } from "@/lib/oauth/bangumi.ts";
import {
  authorizationServer,
  BANGUMI_CALLBACK_PATH,
  BANGUMI_REDIRECT_URI,
  bangumiResource,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_ISSUER,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  resolveEffectiveScopes,
} from "@/lib/oauth/server.ts";

type AppEnv = {
  Bindings: Env;
};

export const oauth = new Hono<AppEnv>();

oauth.use(methodNotAllowed({ app: oauth }));

oauth.all("/.well-known/oauth-authorization-server", (c) =>
  authorizationServer.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext),
);
oauth.all(OAUTH_TOKEN_PATH, (c) =>
  authorizationServer.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext),
);
oauth.all(OAUTH_REGISTER_PATH, (c) =>
  authorizationServer.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext),
);

oauth.get(BANGUMI_CALLBACK_PATH, async (c) => {
  const oauthApi = authorizationServer.getOAuthApi(c.env);

  let resumed;
  try {
    resumed = await oauthApi.finishUpstream(c.req.raw);
  } catch (error) {
    if (error instanceof AuthorizationError) {
      const url = new URL(OAUTH_AUTHORIZE_PATH, OAUTH_ISSUER);
      url.searchParams.set("oauth_error", "授权会话已过期或无效，请从客户端重新发起授权。");
      return c.redirect(url.href, 302);
    }
    throw error;
  }

  const { request: authRequest, headers } = resumed;
  const code = c.req.query("code");
  if (c.req.query("error") || !code) {
    headers.set("Location", authorizationErrorRedirect(authRequest, "access_denied"));
    return new Response(null, { status: 302, headers });
  }

  const state = c.req.query("state");
  const token = await exchangeBgmAuthorizationCode({
    code,
    ...(state !== undefined ? { state } : {}),
    clientId: c.env.BGM_CLIENT_ID,
    clientSecret: c.env.BGM_CLIENT_SECRET,
    redirectUri: BANGUMI_REDIRECT_URI,
  });
  if (token.user_id === undefined) {
    throw new Error("Bangumi token response is missing user_id");
  }

  const grantProps: BgmGrantProps = {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresIn: token.expires_in,
    userId: token.user_id,
  };

  const { redirectTo } = await oauthApi.completeAuthorization({
    request: authRequest,
    userId: `bangumi/${token.user_id}`,
    metadata: { provider: "bangumi" },
    scope: resolveEffectiveScopes(authRequest.scope, bangumiResource),
    props: grantProps,
  });

  headers.set("Location", redirectTo);
  return new Response(null, { status: 302, headers });
});
