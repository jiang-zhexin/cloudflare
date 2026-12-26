export { mcpNamespace } from "@earendil-works/pi-mcp";
export {
  completeMcpSignIn,
  startMcpSignIn,
  type McpSignInRedirect,
} from "@earendil-works/pi-mcp/oauth";
export {
  buildMcpOAuthClientOptions,
  parseMcpOAuthChallenge,
  summarizeMcpOAuthState,
} from "./mcp/auth.ts";
export {
  buildCimdDocument,
  connectionKey,
  getAdditionalMcpHeaders,
  isAuthorizationHeader,
  MCP_OAUTH_CALLBACK_URL,
  MCP_OAUTH_PENDING_FLOW_TTL_MS,
  parseStoredMcpConfig,
  summarizeHeaders,
  summarizeOAuthConfig,
  usesOAuth,
  validateRemoteMcpConfig,
} from "./mcp/config.ts";
export { syncMcpServer } from "./mcp/http.ts";
export { ProjectMcpManager } from "./mcp/project.ts";
export { parseCachedMcpToolsJson } from "./mcp/session.ts";
export {
  buildProjectMcpAlias,
  MCP_EXTENSION_PREFIX,
  namespacePart,
  toMcpUserSlug,
} from "./mcp/tools.ts";
