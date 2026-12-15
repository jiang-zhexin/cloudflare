import { insufficientScope, OAuthResourceServer } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";

import { BangumiClient } from "./client.ts";
import { createBgmMcpServer } from "./server.ts";

const OAUTH_ISSUER = import.meta.env.DEV ? "http://localhost:8787" : "https://auth.zhexin.org";

export const BANGUMI_RESOURCE_URL = import.meta.env.DEV
  ? "http://localhost:8791/bangumi"
  : "https://mcp.zhexin.org/bangumi";

const REQUIRED_SCOPES = ["bangumi:mcp"];

interface BgmAccessTokenProps {
  accessToken: string;
  userId: number;
}

export const bangumiResourceServer = new OAuthResourceServer<Env, BgmAccessTokenProps>({
  resourceMetadata: {
    resource: BANGUMI_RESOURCE_URL,
    authorization_servers: [OAUTH_ISSUER],
    resource_name: "Bangumi MCP",
  },
  requiredScopes: REQUIRED_SCOPES,
  validateToken: (env) => (resource, token) => env.OAUTH.validateToken(resource, token),
  handler: {
    async fetch(request, _env, ctx) {
      if (!ctx.auth.scope.includes("bangumi:mcp")) {
        return insufficientScope(ctx.auth, REQUIRED_SCOPES);
      }
      if (request.method !== "POST") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }

      const server = createBgmMcpServer(new BangumiClient(ctx.props.accessToken));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(request);
      } finally {
        await server.close();
      }
    },
  },
});
