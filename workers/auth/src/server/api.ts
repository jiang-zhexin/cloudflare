import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import type { Context } from "hono";
import { cors } from "hono/cors";
import { prettyJSON } from "hono/pretty-json";
import * as v from "valibot";

import { auth } from "@/lib/auth.ts";
import {
  authorizationServer,
  getResourceConfig,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_ISSUER,
  resolveEffectiveScopes,
} from "@/lib/oauth/server.ts";
import { isTrustedOrigin } from "@/lib/origins.ts";

type AppEnv = {
  Bindings: Env;
};

const initConsentSchema = v.object({
  search: v.string(),
});

const consentDecisionSchema = v.object({
  handle: v.pipe(v.string(), v.minLength(1)),
  decision: v.picklist(["approve", "deny"]),
  scopes: v.optional(v.array(v.string())),
  remember: v.optional(v.boolean()),
});

function appendCookiesAndNoStore(c: Context<AppEnv>, headers: Headers): void {
  c.header("Cache-Control", "no-store");
  for (const cookie of headers.getSetCookie()) {
    c.header("Set-Cookie", cookie, { append: true });
  }
}

const app = new Hono<AppEnv>().basePath("/api");

if (import.meta.env.DEV) {
  app.use(prettyJSON({ force: true }));
}

app.use(
  "/auth/*",
  cors({
    origin: (origin) => (isTrustedOrigin(origin) ? origin : undefined),
    allowHeaders: ["Content-Type", "Authorization"],
    allowMethods: ["POST", "GET", "OPTIONS"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
    credentials: true,
  }),
);

export const api = app
  .all("/auth/*", (c) => auth.handler(c.req.raw))
  .post("/oauth/consent/init", sValidator("json", initConsentSchema), async (c) => {
    const { search } = c.req.valid("json");
    const normalizedSearch = search.length === 0 || search.startsWith("?") ? search : `?${search}`;
    const authorizeUrl = new URL(`${OAUTH_AUTHORIZE_PATH}${normalizedSearch}`, OAUTH_ISSUER);
    const authorizeRequest = new Request(authorizeUrl, {
      method: "GET",
      headers: c.req.raw.headers,
    });

    const oauth = authorizationServer.getOAuthApi(c.env);

    let parsed;
    try {
      parsed = await oauth.parseAuthRequest(authorizeRequest);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        if (error.redirectTo) {
          return c.json({ action: "redirect" as const, redirectTo: error.redirectTo }, 200);
        }
        return c.json({ action: "error" as const, message: error.description }, 200);
      }
      if (error instanceof CimdFetchError) {
        return c.json(
          { action: "error" as const, message: "无法验证该客户端的身份元数据，请稍后重试。" },
          200,
        );
      }
      throw error;
    }

    const resourceConfig = getResourceConfig(parsed.resource);
    if (!resourceConfig) {
      return c.json({ action: "error" as const, message: "请求的目标服务未注册或不支持。" }, 200);
    }

    const effectiveScopes = resolveEffectiveScopes(parsed.scope, resourceConfig);
    const effectiveRequest = { ...parsed, scope: effectiveScopes };

    if (
      await oauth.isConsentRemembered(c.req.raw, effectiveRequest, {
        secret: c.env.OAUTH_CONSENT_SECRET,
      })
    ) {
      const started = await resourceConfig.startAuthorization(effectiveRequest, c.env, oauth);
      appendCookiesAndNoStore(c, started.headers);
      return c.json({ action: "redirect" as const, redirectTo: started.redirectTo }, 200);
    }

    let details;
    try {
      details = await oauth.describeConsent(effectiveRequest);
    } catch (error) {
      if (error instanceof CimdFetchError) {
        return c.json(
          { action: "error" as const, message: "无法获取该客户端的身份元数据，请稍后重试。" },
          200,
        );
      }
      throw error;
    }

    const consent = await oauth.beginConsent(effectiveRequest);
    appendCookiesAndNoStore(c, consent.headers);

    const requestedSet = new Set(effectiveScopes);
    const scopes = resourceConfig.scopeDescriptors
      .filter((descriptor) => requestedSet.has(descriptor.scope))
      .map((descriptor) => ({
        scope: descriptor.scope,
        label: descriptor.label,
        description: descriptor.description,
        required: descriptor.required ?? false,
      }));

    return c.json(
      {
        action: "consent" as const,
        handle: consent.handle,
        canRemember: true,
        resource: {
          id: resourceConfig.resource,
          name: resourceConfig.name,
          description: resourceConfig.description,
        },
        details: {
          clientId: details.clientId,
          clientName: details.clientName,
          clientDomain: details.clientDomain ?? null,
          clientUri: details.clientUri ?? null,
          redirectHost: details.redirectHost,
          redirectIsLoopback: details.redirectIsLoopback,
        },
        scopes,
      },
      200,
    );
  })
  .post("/oauth/consent/decision", sValidator("json", consentDecisionSchema), async (c) => {
    const body = c.req.valid("json");
    const oauth = authorizationServer.getOAuthApi(c.env);

    try {
      if (body.decision === "deny") {
        const denied = await oauth.denyConsent(c.req.raw, body.handle);
        appendCookiesAndNoStore(c, denied.headers);
        return c.json({ action: "redirect" as const, redirectTo: denied.redirectTo }, 200);
      }

      const approveOptions = {
        ...(body.scopes !== undefined ? { scope: body.scopes } : {}),
        ...(body.remember && { remember: { secret: c.env.OAUTH_CONSENT_SECRET } }),
      };
      const approved = await oauth.approveConsent(c.req.raw, body.handle, approveOptions);

      const resourceConfig = getResourceConfig(approved.request.resource);
      if (!resourceConfig) {
        return c.json({ action: "error" as const, message: "请求的目标服务未注册或不支持。" }, 400);
      }

      const finalScopes = resolveEffectiveScopes(approved.request.scope, resourceConfig);
      const finalRequest = { ...approved.request, scope: finalScopes };
      const started = await resourceConfig.startAuthorization(
        finalRequest,
        c.env,
        oauth,
        approved.headers,
      );
      appendCookiesAndNoStore(c, started.headers);
      return c.json({ action: "redirect" as const, redirectTo: started.redirectTo }, 200);
    } catch (error) {
      if (error instanceof AuthorizationError) {
        return c.json(
          {
            action: "error" as const,
            message: "授权请求已失效或已过期，请关闭此页并从客户端重新发起授权。",
          },
          400,
        );
      }
      throw error;
    }
  });

export type ApiType = typeof api;
