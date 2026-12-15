import { handle } from "@astrojs/cloudflare/handler";
import { Hono } from "hono";
import { logger } from "hono/logger";

import { api } from "./api.ts";
import { oauth } from "./oauth.ts";

type AppEnv = {
  Bindings: Env;
};

export const app = new Hono<AppEnv>();

if (import.meta.env.DEV) {
  app.use(logger());
}

app.route("/", oauth);
app.route("/api", api);
app.notFound((c) => handle(c.req.raw, c.env, c.executionCtx as ExecutionContext));
