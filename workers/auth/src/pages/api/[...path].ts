import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { prettyJSON } from "hono/pretty-json";

import { auth } from "@/lib/auth.ts";
import { isTrustedOrigin } from "@/lib/origins.ts";

type AppEnv = {
  Bindings: Env;
};

const app = new Hono<AppEnv>().basePath("/api");

if (import.meta.env.DEV) {
  app.use(logger());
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

app.all("/auth/*", (c) => auth.handler(c.req.raw));

export const ALL: APIRoute = (c) => app.fetch(c.request, env, c.locals.cfContext);
export const prerender = false;
