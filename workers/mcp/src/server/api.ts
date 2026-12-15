import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { methodNotAllowed } from "hono/method-not-allowed";

import { bangumiResourceServer } from "./bangumi/resource.ts";
import { createDeepSeekServer } from "./deepseek.ts";

type AppEnv = {
  Bindings: Env;
  Variables: {
    bearerAuth: string;
  };
};

export const api = new Hono<AppEnv>();

api.all("/.well-known/oauth-protected-resource/bangumi", (c) =>
  bangumiResourceServer.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext),
);
api.all("/bangumi", (c) =>
  bangumiResourceServer.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext),
);
api.all("/bangumi/*", (c) =>
  bangumiResourceServer.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext),
);

const deepseek = new Hono<AppEnv>();
deepseek.use(methodNotAllowed({ app: deepseek }));
deepseek.use(async (c, next) => {
  const origin = c.req.header("Origin");
  if (origin !== undefined && origin !== "https://mcp.zhexin.org") {
    return c.body(null, 403);
  }
  await next();
});
deepseek.post(
  "/",
  bearerAuth<AppEnv>({
    verifyToken: (token, c) => {
      c.set("bearerAuth", token);
      return true;
    },
  }),
  async (c) => {
    const server = createDeepSeekServer(c.get("bearerAuth"), c.req.raw.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  },
);

api.route("/deepseek", deepseek);
