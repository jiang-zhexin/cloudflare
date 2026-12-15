import { handle } from "@astrojs/cloudflare/handler";
import { Hono } from "hono";
import { logger } from "hono/logger";

import { api } from "./api.ts";
import { envGateway } from "./env-gateway.ts";
import { mediaApp } from "./media-route.ts";

type AppEnv = {
  Bindings: Env;
};

export const app = new Hono<AppEnv>();

if (import.meta.env.DEV) {
  app.use(logger());
}

app.route("/api", api);
app.route("/media", mediaApp);
app.route("/v1", envGateway);
app.notFound((c) => handle(c.req.raw, c.env, c.executionCtx as ExecutionContext));
