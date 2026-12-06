import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { prettyJSON } from "hono/pretty-json";
import * as v from "valibot";

import { thinkingLevelSchema } from "../shared/protocol.ts";
import addProjectMember from "../sql/add_project_member.sql";
import bindProjectCredential from "../sql/bind_project_credential.sql";
import clearUserMcpServerOAuth from "../sql/clear_user_mcp_server_oauth.sql";
import consumeMcpOAuthPendingFlow from "../sql/consume_mcp_oauth_pending_flow.sql";
import consumeOAuthPendingFlow from "../sql/consume_oauth_pending_flow.sql";
import createEnvEnrollmentCode from "../sql/create_env_enrollment_code.sql";
import createMcpOAuthPendingFlow from "../sql/create_mcp_oauth_pending_flow.sql";
import createOAuthPendingFlow from "../sql/create_oauth_pending_flow.sql";
import createProject from "../sql/create_project.sql";
import createProjectEnvGrant from "../sql/create_project_env_grant.sql";
import createProjectMcpGrant from "../sql/create_project_mcp_grant.sql";
import createUserCredential from "../sql/create_user_credential.sql";
import createUserMcpServer from "../sql/create_user_mcp_server.sql";
import createUserOAuthCredential from "../sql/create_user_oauth_credential.sql";
import deleteExpiredEnvEnrollmentCodes from "../sql/delete_expired_env_enrollment_codes.sql";
import deleteExpiredMcpOAuthPendingFlows from "../sql/delete_expired_mcp_oauth_pending_flows.sql";
import deleteExpiredOAuthPendingFlows from "../sql/delete_expired_oauth_pending_flows.sql";
import deleteProject from "../sql/delete_project.sql";
import deleteProjectEnvGrant from "../sql/delete_project_env_grant.sql";
import deleteProjectMcpGrant from "../sql/delete_project_mcp_grant.sql";
import deleteProjectMemberEnvGrants from "../sql/delete_project_member_env_grants.sql";
import deleteProjectMemberMcpGrants from "../sql/delete_project_member_mcp_grants.sql";
import deleteUserCredential from "../sql/delete_user_credential.sql";
import deleteUserEnvHost from "../sql/delete_user_env_host.sql";
import deleteUserMcpServer from "../sql/delete_user_mcp_server.sql";
import getProjectEnvGrant from "../sql/get_project_env_grant.sql";
import getProjectMcpGrant from "../sql/get_project_mcp_grant.sql";
import getProjectMembership from "../sql/get_project_membership.sql";
import getUserCredential from "../sql/get_user_credential.sql";
import getUserEnvHost from "../sql/get_user_env_host.sql";
import getUserMcpServer from "../sql/get_user_mcp_server.sql";
import getUserOAuthHostId from "../sql/get_user_oauth_host_id.sql";
import listEnvHostProjectIds from "../sql/list_env_host_project_ids.sql";
import listMcpServerProjectIds from "../sql/list_mcp_server_project_ids.sql";
import listProjectCredentials from "../sql/list_project_credentials.sql";
import listProjectEnvGrants from "../sql/list_project_env_grants.sql";
import listProjectMcpGrants from "../sql/list_project_mcp_grants.sql";
import listProjectMembers from "../sql/list_project_members.sql";
import listUserCredentials from "../sql/list_user_credentials.sql";
import listUserEnvHosts from "../sql/list_user_env_hosts.sql";
import listUserMcpServers from "../sql/list_user_mcp_servers.sql";
import listUserProjects from "../sql/list_user_projects.sql";
import removeProjectMember from "../sql/remove_project_member.sql";
import unbindProjectCredential from "../sql/unbind_project_credential.sql";
import updateProjectEnvGrant from "../sql/update_project_env_grant.sql";
import updateProjectName from "../sql/update_project_name.sql";
import updateUserCredential from "../sql/update_user_credential.sql";
import updateUserEnvHostName from "../sql/update_user_env_host_name.sql";
import updateUserMcpServer from "../sql/update_user_mcp_server.sql";
import { BUILTIN_TOOLS_CATALOG, isBuiltinToolId } from "./builtin-tools.ts";
import { formatCredentialHint } from "./credentials.ts";
import { generateEnrollmentCode, sha256Hex } from "./env-crypto.ts";
import type { EnvHostLiveStatus } from "./env-relay.ts";
import {
  buildCimdDocument,
  buildMcpOAuthClientOptions,
  buildProjectMcpAlias,
  completeMcpSignIn,
  MCP_OAUTH_CALLBACK_PATH,
  MCP_OAUTH_PENDING_FLOW_TTL_MS,
  mcpNamespace,
  parseCachedMcpToolsJson,
  parseMcpOAuthChallenge,
  parseStoredMcpConfig,
  startMcpSignIn,
  summarizeHeaders,
  summarizeMcpOAuthState,
  summarizeOAuthConfig,
  syncMcpServer,
  toMcpUserSlug,
  usesOAuth,
  validateRemoteMcpConfig,
  type McpSignInRedirect,
} from "./mcp.ts";
import {
  buildOpenAIChatGPTAuthorizationStart,
  createAgentHostId,
  exchangeOpenAIChatGPTAuthorizationCode,
  OPENAI_PROVIDER_ID,
  OpenAIChatGPTCallbackError,
  parseOpenAIChatGPTCallbackUrl,
} from "./openai-chatgpt-oauth.ts";
import { isTrustedOrigin } from "./origins.ts";
import {
  API_KEY_PROVIDER_IDS,
  isSupportedProviderId,
  listProviderCatalog,
  SUPPORTED_PROVIDER_IDS,
} from "./providers.ts";
import {
  INTERNAL_PROJECT_ID_HEADER,
  INTERNAL_USER_ID_HEADER,
  INTERNAL_USER_NAME_HEADER,
} from "./session.ts";

type AuthSessionResult = NonNullable<Awaited<ReturnType<Env["AUTH"]["getSession"]>>>;

type AppEnv = {
  Bindings: Env;
  Variables: {
    auth: AuthSessionResult;
  };
};

const nameSchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(100));
const apiKeySchema = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512));
const providerSchema = v.picklist(SUPPORTED_PROVIDER_IDS);
const apiKeyProviderSchema = v.picklist(API_KEY_PROVIDER_IDS);

const createCredentialBody = v.object({
  name: nameSchema,
  provider: apiKeyProviderSchema,
  apiKey: apiKeySchema,
});

const updateCredentialBody = v.object({
  name: v.optional(nameSchema),
  apiKey: v.optional(apiKeySchema),
});

const completeOpenAIChatGPTBody = v.object({
  callbackUrl: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4096)),
  name: nameSchema,
});

const createProjectBody = v.object({
  name: nameSchema,
});

const renameProjectBody = v.object({
  name: nameSchema,
});

const modelRefSchema = v.object({
  provider: providerSchema,
  modelId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
});

const builtinToolConfigSchema = v.object({
  enabled: v.boolean(),
  exposure: v.picklist(["direct", "codemode"] as const),
});

const builtinToolsPatchSchema = v.pipe(
  v.record(v.string(), builtinToolConfigSchema),
  v.check(
    (record) => Object.keys(record).every((id) => isBuiltinToolId(id)),
    "包含未知的内置工具。",
  ),
);

const updateSettingsBody = v.object({
  defaultModel: v.optional(v.nullable(modelRefSchema)),
  defaultThinkingLevel: v.optional(v.nullable(thinkingLevelSchema)),
  systemPrompt: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(20_000)))),
  enabledModels: v.optional(v.nullable(v.pipe(v.array(modelRefSchema), v.maxLength(2000)))),
  builtinTools: v.optional(v.nullable(builtinToolsPatchSchema)),
  defaultEnvGrantId: v.optional(v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(128)))),
});

const createEnvEnrollmentCodeBody = v.object({
  name: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(100))),
  targetHostId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
});

const updateEnvHostBody = v.object({
  name: nameSchema,
});

const createProjectEnvGrantBody = v.object({
  hostId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
  alias: nameSchema,
  defaultCwd: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1024))),
});

const updateProjectEnvGrantBody = v.object({
  alias: nameSchema,
  defaultCwd: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(1024))),
});

const ENV_ENROLLMENT_CODE_TTL_MS = 10 * 60 * 1000;

const bindCredentialBody = v.object({
  credentialId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
});

const addMemberBody = v.object({
  email: v.pipe(v.string(), v.trim(), v.toLowerCase(), v.email(), v.maxLength(254)),
});

const mcpOAuthConfigSchema = v.object({
  clientId: v.optional(v.string()),
  clientSecret: v.optional(v.string()),
  scope: v.optional(v.string()),
  clientName: v.optional(v.string()),
  clientRegistration: v.optional(v.picklist(["auto", "dcr", "cimd"] as const)),
  authServerMetadataUrl: v.optional(v.string()),
});

const mcpHttpConfigSchema = v.object({
  url: v.string(),
  description: v.optional(v.string()),
  timeout: v.optional(v.number()),
  headers: v.optional(v.record(v.string(), v.string())),
  oauth: v.optional(mcpOAuthConfigSchema),
});

const createMcpServerBody = v.object({
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(48)),
  config: mcpHttpConfigSchema,
});

const updateMcpServerBody = v.object({
  name: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(48))),
  config: v.optional(mcpHttpConfigSchema),
  keepHeaders: v.optional(v.boolean()),
  keepClientSecret: v.optional(v.boolean()),
});

const grantProjectMcpBody = v.object({
  mcpServerId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
});

const SESSION_LOCATION_HINT: DurableObjectLocationHint = "apac-se";

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /unique constraint/i.test(error.message);
}

function formatUserMcpServer(row: {
  id: string;
  name: string;
  config_json: string;
  oauth_state_json: string | null;
  auth_required: number;
  cached_tools_json: string | null;
  tools_synced_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}) {
  const config = parseStoredMcpConfig(row.config_json);
  const oauthEnabled = usesOAuth(config);
  const oauth = summarizeMcpOAuthState(row.oauth_state_json);
  const tools = parseCachedMcpToolsJson(row.cached_tools_json);
  return {
    id: row.id,
    name: row.name,
    namespace: mcpNamespace(row.name),
    url: config.url,
    description: config.description ?? null,
    timeout: config.timeout ?? null,
    headers: summarizeHeaders(config),
    oauth: summarizeOAuthConfig(config.oauth),
    usesOAuth: oauthEnabled,
    oauthConnected: oauthEnabled && oauth.connected,
    oauthExpiresAt: oauth.expiresAt,
    oauthScope: oauth.scope,
    authRequired: row.auth_required === 1,
    toolCount: tools.length,
    toolNames: tools.map((tool) => tool.name),
    toolsSyncedAt: row.tools_synced_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function formatProjectMcpGrant(
  row: {
    id: string;
    mcp_server_id: string;
    alias: string;
    server_name: string;
    config_json: string;
    oauth_state_json: string | null;
    auth_required: number;
    cached_tools_json: string | null;
    tools_synced_at: number | null;
    last_error: string | null;
    granted_by: string;
    granted_by_name: string;
    created_at: number;
  },
  profile?: { readonly name?: string | null; readonly email?: string | null } | undefined,
) {
  const config = parseStoredMcpConfig(row.config_json);
  const oauthEnabled = usesOAuth(config);
  const tools = parseCachedMcpToolsJson(row.cached_tools_json);
  return {
    id: row.id,
    mcpServerId: row.mcp_server_id,
    alias: row.alias,
    namespace: mcpNamespace(row.alias),
    serverName: row.server_name,
    url: config.url,
    description: config.description ?? null,
    usesOAuth: oauthEnabled,
    oauthConnected: oauthEnabled && summarizeMcpOAuthState(row.oauth_state_json).connected,
    authRequired: row.auth_required === 1,
    toolCount: tools.length,
    toolsSyncedAt: row.tools_synced_at,
    lastError: row.last_error,
    grantedBy: row.granted_by,
    grantedByName: profile?.name ?? row.granted_by_name,
    grantedByEmail: profile?.email ?? null,
    createdAt: row.created_at,
  };
}

async function syncProjectSessionsMcp(env: Env, projectIds: readonly string[]): Promise<void> {
  const uniqueIds = [...new Set(projectIds)];
  if (uniqueIds.length === 0) return;
  await Promise.allSettled(
    uniqueIds.map((projectId) =>
      env.SESSIONS.getByName(projectId, { locationHint: SESSION_LOCATION_HINT }).syncMcpTools(
        projectId,
      ),
    ),
  );
}

async function syncAffectedProjectsForMcpServer(env: Env, mcpServerId: string): Promise<void> {
  const rows = await listMcpServerProjectIds.run(env.DB, { mcp_server_id: mcpServerId });
  await syncProjectSessionsMcp(
    env,
    rows.map((row) => row.project_id),
  );
}

function formatUserCredential(row: {
  id: string;
  name: string;
  provider: string;
  auth_type: string;
  api_key: string;
  oauth_account_id: string | null;
  created_at: number;
  updated_at: number;
}) {
  const authType = row.auth_type === "oauth" ? ("oauth" as const) : ("api_key" as const);
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    authType,
    hint: formatCredentialHint({
      authType,
      apiKey: row.api_key,
      oauthAccountId: row.oauth_account_id,
    }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const baseApp = new Hono<AppEnv>().basePath("/api");

if (import.meta.env.DEV) {
  baseApp.use(logger());
  baseApp.use(prettyJSON({ force: true }));
}

// Public OAuth Client ID Metadata Documents (CIMD) fetched by third-party MCP authorization servers.
baseApp.get("/mcp/oauth/client.json", (c) => {
  return c.json(buildCimdDocument(new URL(c.req.url).origin), 200, {
    "Cache-Control": "public, max-age=3600",
  });
});

baseApp.get("/mcp/oauth/:callbackId/client.json", (c) => {
  const callbackId = c.req.param("callbackId");
  return c.json(buildCimdDocument(new URL(c.req.url).origin, callbackId), 200, {
    "Cache-Control": "public, max-age=3600",
  });
});

// Verify session via AuthService RPC on every protected /api/* route.
// With Workers Cache enabled on this Worker, every authenticated API response must
// explicitly opt out of shared caching via `Cache-Control: private, no-store`.
baseApp.use("*", async (c, next) => {
  const cookie = c.req.header("cookie") ?? null;
  const session = await c.env.AUTH.getSession(cookie);
  if (session === null) {
    return c.json({ error: "Unauthorized" }, 401, {
      "Cache-Control": "private, no-store",
    });
  }
  c.set("auth", session);
  await next();
  if (c.res.status !== 101 && !c.res.headers.has("Cache-Control")) {
    c.header("Cache-Control", "private, no-store");
  }
});

const api = baseApp
  .get("/me", (c) => {
    const { user } = c.get("auth");
    return c.json(
      {
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image ?? null,
      },
      200,
    );
  })
  .get("/providers", (c) => {
    return c.json({ providers: listProviderCatalog() }, 200);
  })
  // --- User-owned credentials ---
  .get("/credentials", async (c) => {
    const { user } = c.get("auth");
    const rows = await listUserCredentials.run(c.env.DB, { user_id: user.id });
    return c.json({ credentials: rows.map(formatUserCredential) }, 200);
  })
  .post("/credentials", sValidator("json", createCredentialBody), async (c) => {
    const { user } = c.get("auth");
    const { name, provider, apiKey } = c.req.valid("json");
    const now = Date.now();
    const created = await createUserCredential.run(c.env.DB, {
      id: crypto.randomUUID(),
      user_id: user.id,
      name,
      provider,
      api_key: apiKey,
      created_at: now,
      updated_at: now,
    });
    return c.json({ credential: formatUserCredential(created) }, 201);
  })
  .post("/credentials/openai/chatgpt/start", async (c) => {
    const { user } = c.get("auth");

    const existingHost = await getUserOAuthHostId.run(c.env.DB, {
      user_id: user.id,
      provider: OPENAI_PROVIDER_ID,
    });
    const hostId = existingHost?.oauth_host_id ?? createAgentHostId();

    const now = Date.now();
    await deleteExpiredOAuthPendingFlows.run(c.env.DB, {
      user_id: user.id,
      now,
    });

    const started = await buildOpenAIChatGPTAuthorizationStart(hostId);
    await createOAuthPendingFlow.run(c.env.DB, {
      state: started.state,
      user_id: user.id,
      provider: OPENAI_PROVIDER_ID,
      credential_id: null,
      host_id: started.hostId,
      code_verifier: started.codeVerifier,
      nonce: started.nonce,
      redirect_uri: started.redirectUri,
      expires_at: started.expiresAt,
      created_at: now,
    });

    return c.json(
      {
        authorizationUrl: started.authorizationUrl,
        redirectUri: started.redirectUri,
        expiresAt: started.expiresAt,
      },
      200,
    );
  })
  .post(
    "/credentials/openai/chatgpt/complete",
    sValidator("json", completeOpenAIChatGPTBody),
    async (c) => {
      const { user } = c.get("auth");
      const { callbackUrl, name } = c.req.valid("json");

      let parsed;
      try {
        parsed = parseOpenAIChatGPTCallbackUrl(callbackUrl);
      } catch (error) {
        if (error instanceof OpenAIChatGPTCallbackError) {
          return c.json({ error: error.message }, 400);
        }
        throw error;
      }

      const pending = await consumeOAuthPendingFlow.run(c.env.DB, {
        state: parsed.state,
        user_id: user.id,
        provider: OPENAI_PROVIDER_ID,
      });
      if (pending === null) {
        return c.json({ error: "授权状态无效或已被使用，请重新打开弹窗发起授权。" }, 400);
      }

      const now = Date.now();
      if (pending.expires_at <= now) {
        return c.json({ error: "授权链接已过期，请重新打开弹窗发起授权。" }, 400);
      }

      let oauthCredential;
      try {
        oauthCredential = await exchangeOpenAIChatGPTAuthorizationCode({
          code: parsed.code,
          codeVerifier: pending.code_verifier,
          clientId: parsed.clientId,
          redirectUri: pending.redirect_uri,
          expectedNonce: pending.nonce,
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        if (error instanceof OpenAIChatGPTCallbackError) {
          return c.json({ error: error.message }, 400);
        }
        return c.json(
          {
            error:
              error instanceof Error
                ? error.message
                : "Failed to complete Sign in with ChatGPT token exchange",
          },
          502,
        );
      }

      const created = await createUserOAuthCredential.run(c.env.DB, {
        id: crypto.randomUUID(),
        user_id: user.id,
        name,
        provider: OPENAI_PROVIDER_ID,
        oauth_access: oauthCredential.access,
        oauth_refresh: oauthCredential.refresh,
        oauth_expires: oauthCredential.expires,
        oauth_client_id: oauthCredential.clientId,
        oauth_host_id: pending.host_id,
        oauth_account_id: oauthCredential.accountId ?? null,
        created_at: now,
        updated_at: now,
      });
      return c.json({ credential: formatUserCredential(created) }, 201);
    },
  )
  .patch("/credentials/:credentialId", sValidator("json", updateCredentialBody), async (c) => {
    const { user } = c.get("auth");
    const credentialId = c.req.param("credentialId");
    const { name, apiKey } = c.req.valid("json");
    if (name === undefined && apiKey === undefined) {
      return c.json({ error: "Provide at least one of name or apiKey" }, 400);
    }

    const existing = await getUserCredential.run(c.env.DB, {
      id: credentialId,
      user_id: user.id,
    });
    if (existing === null) {
      return c.json({ error: "Credential not found" }, 404);
    }
    if (existing.auth_type === "oauth") {
      return c.json({ error: "OAuth credentials cannot be edited" }, 400);
    }

    const updated = await updateUserCredential.run(c.env.DB, {
      id: credentialId,
      user_id: user.id,
      name: name ?? null,
      api_key: apiKey ?? null,
      updated_at: Date.now(),
    });
    if (updated === null) {
      return c.json({ error: "Credential not found" }, 404);
    }
    return c.json({ credential: formatUserCredential(updated) }, 200);
  })
  .delete("/credentials/:credentialId", async (c) => {
    const { user } = c.get("auth");
    const credentialId = c.req.param("credentialId");
    const deleted = await deleteUserCredential.run(c.env.DB, {
      id: credentialId,
      user_id: user.id,
    });
    if (deleted === null) {
      return c.json({ error: "Credential not found" }, 404);
    }
    return c.json({ ok: true as const }, 200);
  })
  // --- User Remote MCP Servers ---
  .get("/mcp-servers", async (c) => {
    const { user } = c.get("auth");
    const rows = await listUserMcpServers.run(c.env.DB, { user_id: user.id });
    return c.json({ servers: rows.map(formatUserMcpServer) }, 200);
  })
  .post("/mcp-servers", sValidator("json", createMcpServerBody), async (c) => {
    const { user } = c.get("auth");
    const { name, config: rawConfig } = c.req.valid("json");
    const appOrigin = new URL(c.req.url).origin;

    const validated = validateRemoteMcpConfig(name, rawConfig, { appOrigin });
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }

    const existingServers = await listUserMcpServers.run(c.env.DB, { user_id: user.id });
    const targetNamespace = mcpNamespace(name);
    if (existingServers.some((item) => mcpNamespace(item.name) === targetNamespace)) {
      return c.json(
        { error: `已存在命名空间相同的 MCP 服务器（${targetNamespace}），请更换名称。` },
        409,
      );
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    let created;
    try {
      created = await createUserMcpServer.run(c.env.DB, {
        id,
        user_id: user.id,
        name,
        config_json: JSON.stringify(validated.config),
        created_at: now,
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return c.json({ error: `已存在名为 "${name}" 的 MCP 服务器，请更换名称。` }, 409);
      }
      throw error;
    }

    // Probe immediately: open/header servers sync tools right away; OAuth servers record 401 challenge.
    await syncMcpServer(c.env.DB, created.id, { appOrigin });

    const refreshed = await getUserMcpServer.run(c.env.DB, { id: created.id, user_id: user.id });
    return c.json({ server: formatUserMcpServer(refreshed ?? created) }, 201);
  })
  .patch("/mcp-servers/:mcpServerId", sValidator("json", updateMcpServerBody), async (c) => {
    const { user } = c.get("auth");
    const mcpServerId = c.req.param("mcpServerId");
    const existing = await getUserMcpServer.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
    });
    if (existing === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    const patch = c.req.valid("json");
    const appOrigin = new URL(c.req.url).origin;
    const prevConfig = parseStoredMcpConfig(existing.config_json);
    const nextName = patch.name ?? existing.name;

    let mergedRaw: unknown = prevConfig;
    if (patch.config !== undefined) {
      const nextHeaders =
        patch.keepHeaders && patch.config.headers === undefined
          ? prevConfig.headers
          : patch.config.headers;
      const nextOAuth =
        patch.config.oauth === undefined
          ? patch.keepClientSecret && prevConfig.oauth?.clientSecret
            ? { clientSecret: prevConfig.oauth.clientSecret }
            : undefined
          : {
              ...patch.config.oauth,
              ...(patch.keepClientSecret &&
              !patch.config.oauth.clientSecret &&
              prevConfig.oauth?.clientSecret
                ? { clientSecret: prevConfig.oauth.clientSecret }
                : {}),
            };
      mergedRaw = {
        url: patch.config.url,
        ...(patch.config.description === undefined
          ? {}
          : { description: patch.config.description }),
        ...(patch.config.timeout === undefined ? {} : { timeout: patch.config.timeout }),
        ...(nextHeaders === undefined ? {} : { headers: nextHeaders }),
        ...(nextOAuth === undefined ? {} : { oauth: nextOAuth }),
      };
    }

    const validated = validateRemoteMcpConfig(nextName, mergedRaw, { appOrigin });
    if (!validated.ok) {
      return c.json({ error: validated.error }, 400);
    }

    const existingServers = await listUserMcpServers.run(c.env.DB, { user_id: user.id });
    const targetNamespace = mcpNamespace(nextName);
    if (
      existingServers.some(
        (item) => item.id !== mcpServerId && mcpNamespace(item.name) === targetNamespace,
      )
    ) {
      return c.json(
        { error: `已存在命名空间相同的 MCP 服务器（${targetNamespace}），请更换名称。` },
        409,
      );
    }

    const shouldClearOAuth =
      validated.config.url !== prevConfig.url ||
      (!usesOAuth(validated.config) && usesOAuth(prevConfig)) ||
      JSON.stringify(validated.config.oauth ?? null) !== JSON.stringify(prevConfig.oauth ?? null);
    const now = Date.now();

    let updated;
    try {
      updated = await updateUserMcpServer.run(c.env.DB, {
        id: mcpServerId,
        user_id: user.id,
        name: nextName,
        config_json: JSON.stringify(validated.config),
        updated_at: now,
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return c.json({ error: `已存在名为 "${nextName}" 的 MCP 服务器，请更换名称。` }, 409);
      }
      throw error;
    }

    if (updated === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    if (shouldClearOAuth) {
      await clearUserMcpServerOAuth.run(c.env.DB, {
        id: mcpServerId,
        user_id: user.id,
        updated_at: now,
      });
    }

    await syncMcpServer(c.env.DB, updated.id, { appOrigin });
    await syncAffectedProjectsForMcpServer(c.env, updated.id);

    const latest = await getUserMcpServer.run(c.env.DB, { id: updated.id, user_id: user.id });
    return c.json({ server: formatUserMcpServer(latest ?? updated) }, 200);
  })
  .delete("/mcp-servers/:mcpServerId", async (c) => {
    const { user } = c.get("auth");
    const mcpServerId = c.req.param("mcpServerId");
    const existing = await getUserMcpServer.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
    });
    if (existing === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    const affected = await listMcpServerProjectIds.run(c.env.DB, { mcp_server_id: mcpServerId });
    await deleteUserMcpServer.run(c.env.DB, { id: mcpServerId, user_id: user.id });
    await syncProjectSessionsMcp(
      c.env,
      affected.map((row) => row.project_id),
    );
    return c.json({ ok: true as const }, 200);
  })
  .post("/mcp-servers/:mcpServerId/sync", async (c) => {
    const { user } = c.get("auth");
    const mcpServerId = c.req.param("mcpServerId");
    const existing = await getUserMcpServer.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
    });
    if (existing === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    const syncResult = await syncMcpServer(c.env.DB, mcpServerId, {
      appOrigin: new URL(c.req.url).origin,
    });
    await syncAffectedProjectsForMcpServer(c.env, mcpServerId);

    const latest = await getUserMcpServer.run(c.env.DB, { id: mcpServerId, user_id: user.id });
    if (latest === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }
    if (!syncResult.ok) {
      return c.json(
        {
          error: syncResult.error,
          authRequired: syncResult.authRequired,
          server: formatUserMcpServer(latest),
        },
        502,
      );
    }
    return c.json({ server: formatUserMcpServer(latest) }, 200);
  })
  .post("/mcp-servers/:mcpServerId/oauth/start", async (c) => {
    const { user } = c.get("auth");
    const mcpServerId = c.req.param("mcpServerId");
    const existing = await getUserMcpServer.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
    });
    if (existing === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    const config = parseStoredMcpConfig(existing.config_json);
    if (!usesOAuth(config)) {
      return c.json({ error: "该服务器已配置静态 Authorization 请求头，不使用 OAuth 认证。" }, 400);
    }

    const now = Date.now();
    await deleteExpiredMcpOAuthPendingFlows.run(c.env.DB, { now });

    const appOrigin = new URL(c.req.url).origin;
    const redirectUrl = `${appOrigin}${MCP_OAUTH_CALLBACK_PATH}`;
    const clientOptions = buildMcpOAuthClientOptions({
      db: c.env.DB,
      mcpServerId: existing.id,
      config,
      appOrigin,
    });
    const challenge = parseMcpOAuthChallenge(existing.oauth_challenge_json);

    let started;
    try {
      started = await startMcpSignIn({
        ...clientOptions,
        redirectUrl,
        ...(challenge === undefined ? {} : { challenge }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法启动 MCP OAuth 授权流程。";
      return c.json({ error: message }, 400);
    }

    if (started.kind === "authorized") {
      await syncMcpServer(c.env.DB, existing.id, { appOrigin });
      await syncAffectedProjectsForMcpServer(c.env, existing.id);
      const latest = await getUserMcpServer.run(c.env.DB, { id: existing.id, user_id: user.id });
      return c.json(
        {
          authorized: true as const,
          authorizationUrl: null,
          server: formatUserMcpServer(latest ?? existing),
        },
        200,
      );
    }

    await createMcpOAuthPendingFlow.run(c.env.DB, {
      state: started.state,
      user_id: user.id,
      mcp_server_id: existing.id,
      redirect_url: redirectUrl,
      authorization_url: started.authorizationUrl,
      authorization_redirect_url: started.redirectUrl,
      scope: started.scope ?? null,
      expires_at: now + MCP_OAUTH_PENDING_FLOW_TTL_MS,
      created_at: now,
    });

    return c.json(
      {
        authorized: false as const,
        authorizationUrl: started.authorizationUrl,
        server: null,
      },
      200,
    );
  })
  .delete("/mcp-servers/:mcpServerId/oauth", async (c) => {
    const { user } = c.get("auth");
    const mcpServerId = c.req.param("mcpServerId");
    const existing = await getUserMcpServer.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
    });
    if (existing === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    await clearUserMcpServerOAuth.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
      updated_at: Date.now(),
    });
    await syncAffectedProjectsForMcpServer(c.env, mcpServerId);

    const latest = await getUserMcpServer.run(c.env.DB, { id: mcpServerId, user_id: user.id });
    return c.json({ server: formatUserMcpServer(latest ?? existing) }, 200);
  })
  .get("/mcp/oauth/callback/:callbackId?", async (c) => {
    const { user } = c.get("auth");
    const redirectHome = (params: Record<string, string>) => {
      const target = new URL("/", c.req.url);
      for (const [key, value] of Object.entries(params)) {
        target.searchParams.set(key, value);
      }
      target.hash = "mcp";
      return c.redirect(target.toString(), 302);
    };

    const oauthError = c.req.query("error");
    if (oauthError) {
      const description = c.req.query("error_description");
      return redirectHome({
        mcpOAuthError: description ? `${description} (${oauthError})` : oauthError,
      });
    }

    const code = c.req.query("code")?.trim();
    const state = c.req.query("state")?.trim();
    const iss = c.req.query("iss")?.trim();
    if (!code || !state) {
      return redirectHome({ mcpOAuthError: "OAuth 回调缺少 code 或 state 参数。" });
    }

    const flow = await consumeMcpOAuthPendingFlow.run(c.env.DB, {
      state,
      user_id: user.id,
    });
    if (flow === null) {
      return redirectHome({ mcpOAuthError: "OAuth 授权会话不存在或已被使用，请重新授权。" });
    }
    if (flow.expires_at <= Date.now()) {
      return redirectHome({ mcpOAuthError: "OAuth 授权会话已过期，请重新发起授权。" });
    }

    const server = await getUserMcpServer.run(c.env.DB, {
      id: flow.mcp_server_id,
      user_id: user.id,
    });
    if (server === null) {
      return redirectHome({ mcpOAuthError: "对应的 MCP 服务器已不存在。" });
    }

    const appOrigin = new URL(c.req.url).origin;
    const config = parseStoredMcpConfig(server.config_json);
    const authorization: McpSignInRedirect = {
      kind: "redirect",
      authorizationUrl: flow.authorization_url,
      redirectUrl: flow.authorization_redirect_url,
      state: flow.state,
      ...(flow.scope === null ? {} : { scope: flow.scope }),
    };

    try {
      await completeMcpSignIn({
        ...buildMcpOAuthClientOptions({
          db: c.env.DB,
          mcpServerId: server.id,
          config,
          appOrigin,
        }),
        redirectUrl: flow.redirect_url,
        authorization,
        response: {
          code,
          state,
          ...(iss ? { iss } : {}),
        },
      });
    } catch (error) {
      return redirectHome({
        mcpOAuthError: error instanceof Error ? error.message : "OAuth 换取访问令牌失败。",
      });
    }

    const syncResult = await syncMcpServer(c.env.DB, server.id, { appOrigin });
    await syncAffectedProjectsForMcpServer(c.env, server.id);

    if (!syncResult.ok) {
      return redirectHome({
        mcpOAuth: "ok",
        mcpSyncError: syncResult.error,
      });
    }
    return redirectHome({ mcpOAuth: "ok" });
  })
  // --- Projects ---
  .get("/projects", async (c) => {
    const { user } = c.get("auth");
    const projects = await listUserProjects.run(c.env.DB, { user_id: user.id });
    return c.json({ projects }, 200);
  })
  .post("/projects", sValidator("json", createProjectBody), async (c) => {
    const { user } = c.get("auth");
    const { name } = c.req.valid("json");
    const id = crypto.randomUUID();
    const now = Date.now();

    const project = await createProject.run(c.env.DB, {
      id,
      name,
      owner_id: user.id,
      created_at: now,
      updated_at: now,
    });

    await addProjectMember.run(c.env.DB, {
      project_id: id,
      user_id: user.id,
      role: "owner",
      joined_at: now,
    });

    await c.env.SESSIONS.getByName(id, { locationHint: SESSION_LOCATION_HINT }).initProject(id);

    return c.json({ project: { ...project, role: "owner", joined_at: now } }, 201);
  })
  .get("/projects/:projectId", async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const [rawMembers, rawCredentials, rawMcpGrants, rawEnvGrants, settings] = await Promise.all([
      listProjectMembers.run(c.env.DB, { project_id: projectId }),
      listProjectCredentials.run(c.env.DB, { project_id: projectId }),
      listProjectMcpGrants.run(c.env.DB, { project_id: projectId }),
      listProjectEnvGrants.run(c.env.DB, { project_id: projectId }),
      c.env.SESSIONS.getByName(projectId, { locationHint: SESSION_LOCATION_HINT }).getSettings(
        projectId,
      ),
    ]);

    const userIdsToLookup = [
      ...new Set([
        ...rawMembers.map((member) => member.user_id),
        ...rawMcpGrants.map((grant) => grant.granted_by),
        ...rawEnvGrants.map((grant) => grant.granted_by),
      ]),
    ];
    const uniqueEnvHostIds = [...new Set(rawEnvGrants.map((grant) => grant.host_id))];
    const [profiles, envHostStatuses] = await Promise.all([
      c.env.AUTH.getUsersByIds(userIdsToLookup),
      Promise.all(
        uniqueEnvHostIds.map(async (hostId): Promise<readonly [string, EnvHostLiveStatus]> => {
          try {
            const status = await c.env.ENV_RELAYS.getByName(hostId, {
              locationHint: SESSION_LOCATION_HINT,
            }).getStatus();
            return [hostId, status];
          } catch {
            return [hostId, { online: false }];
          }
        }),
      ),
    ]);
    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
    const envStatusByHostId = new Map(envHostStatuses);

    const members = rawMembers.map((member) => {
      const profile = profileById.get(member.user_id);
      return {
        userId: member.user_id,
        role: member.role,
        joinedAt: member.joined_at,
        name: profile?.name ?? member.user_id,
        email: profile?.email ?? null,
        image: profile?.image ?? null,
      };
    });

    const credentials = rawCredentials.map((row) => ({
      provider: row.provider,
      credentialId: row.credential_id,
      name: row.credential_name,
      authType: row.auth_type === "oauth" ? ("oauth" as const) : ("api_key" as const),
      hint: formatCredentialHint({
        authType: row.auth_type,
        apiKey: row.api_key,
        oauthAccountId: row.oauth_account_id,
      }),
      grantedBy: row.granted_by,
      createdAt: row.created_at,
    }));

    const mcpGrants = rawMcpGrants.map((row) =>
      formatProjectMcpGrant(row, profileById.get(row.granted_by)),
    );

    const envGrants = rawEnvGrants.map((row) => {
      const profile = profileById.get(row.granted_by);
      const live = envStatusByHostId.get(row.host_id);
      return {
        id: row.id,
        hostId: row.host_id,
        alias: row.alias,
        hostName: row.host_name,
        defaultCwd: row.default_cwd,
        os: row.host_os ?? null,
        arch: row.host_arch ?? null,
        online: live?.online ?? false,
        grantedBy: row.granted_by,
        grantedByName: profile?.name ?? row.granted_by_name,
        grantedByEmail: profile?.email ?? null,
        createdAt: row.created_at,
      };
    });

    return c.json(
      {
        project: membership,
        members,
        credentials,
        mcpGrants,
        envGrants,
        builtinTools: BUILTIN_TOOLS_CATALOG,
        settings,
      },
      200,
    );
  })
  .patch("/projects/:projectId", sValidator("json", renameProjectBody), async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (membership.role !== "owner") {
      return c.json({ error: "Only the project owner can rename the project" }, 403);
    }

    const { name } = c.req.valid("json");
    const updated = await updateProjectName.run(c.env.DB, {
      id: projectId,
      name,
      updated_at: Date.now(),
    });
    if (updated === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    return c.json({ project: updated }, 200);
  })
  .delete("/projects/:projectId", async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (membership.role !== "owner") {
      return c.json({ error: "Only the project owner can delete the project" }, 403);
    }

    await deleteProject.run(c.env.DB, { id: projectId });
    await c.env.SESSIONS.getByName(projectId, { locationHint: SESSION_LOCATION_HINT }).destroy();
    return c.json({ ok: true as const }, 200);
  })
  .put("/projects/:projectId/settings", sValidator("json", updateSettingsBody), async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (membership.role !== "owner") {
      return c.json({ error: "Only the project owner can update settings" }, 403);
    }

    const body = c.req.valid("json");
    try {
      const settings = await c.env.SESSIONS.getByName(projectId, {
        locationHint: SESSION_LOCATION_HINT,
      }).updateSettings(projectId, body);
      return c.json({ settings }, 200);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "Failed to update settings" },
        400,
      );
    }
  })
  .put(
    "/projects/:projectId/providers/:providerId",
    sValidator("json", bindCredentialBody),
    async (c) => {
      const { user } = c.get("auth");
      const projectId = c.req.param("projectId");
      const providerId = c.req.param("providerId");
      if (!isSupportedProviderId(providerId)) {
        return c.json({ error: `Unsupported provider: ${providerId}` }, 400);
      }

      const membership = await getProjectMembership.run(c.env.DB, {
        project_id: projectId,
        user_id: user.id,
      });
      if (membership === null) {
        return c.json({ error: "Project not found" }, 404);
      }
      if (membership.role !== "owner") {
        return c.json({ error: "Only the project owner can authorize credentials" }, 403);
      }

      const { credentialId } = c.req.valid("json");
      const credential = await getUserCredential.run(c.env.DB, {
        id: credentialId,
        user_id: user.id,
      });
      if (credential === null) {
        return c.json({ error: "Credential not found" }, 404);
      }
      if (credential.provider !== providerId) {
        return c.json(
          { error: `Credential provider (${credential.provider}) does not match ${providerId}` },
          400,
        );
      }

      const now = Date.now();
      await bindProjectCredential.run(c.env.DB, {
        project_id: projectId,
        provider: providerId,
        credential_id: credential.id,
        granted_by: user.id,
        created_at: now,
      });
      await c.env.SESSIONS.getByName(projectId, {
        locationHint: SESSION_LOCATION_HINT,
      }).initProject(projectId);

      return c.json(
        {
          credential: {
            provider: providerId,
            credentialId: credential.id,
            name: credential.name,
            authType: credential.auth_type === "oauth" ? ("oauth" as const) : ("api_key" as const),
            hint: formatCredentialHint({
              authType: credential.auth_type,
              apiKey: credential.api_key,
              oauthAccountId: credential.oauth_account_id,
            }),
            grantedBy: user.id,
            createdAt: now,
          },
        },
        200,
      );
    },
  )
  .delete("/projects/:projectId/providers/:providerId", async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const providerId = c.req.param("providerId");
    if (!isSupportedProviderId(providerId)) {
      return c.json({ error: `Unsupported provider: ${providerId}` }, 400);
    }

    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (membership.role !== "owner") {
      return c.json({ error: "Only the project owner can manage project credentials" }, 403);
    }

    await unbindProjectCredential.run(c.env.DB, {
      project_id: projectId,
      provider: providerId,
    });
    return c.json({ ok: true as const }, 200);
  })
  .post("/projects/:projectId/mcp-servers", sValidator("json", grantProjectMcpBody), async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const { mcpServerId } = c.req.valid("json");
    const server = await getUserMcpServer.run(c.env.DB, {
      id: mcpServerId,
      user_id: user.id,
    });
    if (server === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }
    if (server.auth_required === 1 && !summarizeMcpOAuthState(server.oauth_state_json).connected) {
      return c.json({ error: "请先在工作台完成该 MCP 服务器的 OAuth 授权后再授权给项目。" }, 400);
    }

    // Sync tools lazily if this server has never synced successfully yet.
    if (server.tools_synced_at === null) {
      await syncMcpServer(c.env.DB, server.id, { appOrigin: new URL(c.req.url).origin });
    }

    const existingGrants = await listProjectMcpGrants.run(c.env.DB, { project_id: projectId });
    if (existingGrants.some((grant) => grant.mcp_server_id === server.id)) {
      return c.json({ error: "该 MCP 服务器已授权给当前项目。" }, 409);
    }

    const displayName = user.name || user.email;
    const userSlug = toMcpUserSlug(displayName, user.email, user.id);
    const alias = buildProjectMcpAlias(
      server.name,
      userSlug,
      existingGrants.map((grant) => grant.alias),
    );

    const now = Date.now();
    let created;
    try {
      created = await createProjectMcpGrant.run(c.env.DB, {
        id: crypto.randomUUID(),
        project_id: projectId,
        mcp_server_id: server.id,
        alias,
        granted_by: user.id,
        granted_by_name: displayName,
        created_at: now,
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return c.json({ error: "该 MCP 服务器已授权给当前项目。" }, 409);
      }
      throw error;
    }

    await c.env.SESSIONS.getByName(projectId, {
      locationHint: SESSION_LOCATION_HINT,
    }).syncMcpTools(projectId);

    const latestServer =
      (await getUserMcpServer.run(c.env.DB, { id: server.id, user_id: user.id })) ?? server;

    return c.json(
      {
        grant: formatProjectMcpGrant(
          {
            id: created.id,
            mcp_server_id: latestServer.id,
            alias: created.alias,
            server_name: latestServer.name,
            config_json: latestServer.config_json,
            oauth_state_json: latestServer.oauth_state_json,
            auth_required: latestServer.auth_required,
            cached_tools_json: latestServer.cached_tools_json,
            tools_synced_at: latestServer.tools_synced_at,
            last_error: latestServer.last_error,
            granted_by: user.id,
            granted_by_name: displayName,
            created_at: created.created_at,
          },
          { name: displayName, email: user.email },
        ),
      },
      201,
    );
  })
  .delete("/projects/:projectId/mcp-servers/:grantId", async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const grantId = c.req.param("grantId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const grant = await getProjectMcpGrant.run(c.env.DB, {
      id: grantId,
      project_id: projectId,
    });
    if (grant === null) {
      return c.json({ error: "MCP authorization not found" }, 404);
    }
    if (grant.granted_by !== user.id && membership.role !== "owner") {
      return c.json({ error: "仅授权人本人或项目 Owner 可以撤销此 MCP 授权。" }, 403);
    }

    await deleteProjectMcpGrant.run(c.env.DB, { id: grantId, project_id: projectId });
    await c.env.SESSIONS.getByName(projectId, {
      locationHint: SESSION_LOCATION_HINT,
    }).syncMcpTools(projectId);
    return c.json({ ok: true as const }, 200);
  })
  .get("/env-hosts", async (c) => {
    const { user } = c.get("auth");
    const rows = await listUserEnvHosts.run(c.env.DB, { user_id: user.id });
    const statuses = await Promise.all(
      rows.map(async (row): Promise<readonly [string, EnvHostLiveStatus]> => {
        try {
          const status = await c.env.ENV_RELAYS.getByName(row.id, {
            locationHint: SESSION_LOCATION_HINT,
          }).getStatus();
          return [row.id, status];
        } catch {
          return [row.id, { online: false }];
        }
      }),
    );
    const statusById = new Map(statuses);
    const hosts = rows.map((row) => {
      const live = statusById.get(row.id);
      return {
        id: row.id,
        name: row.name,
        os: row.os ?? null,
        arch: row.arch ?? null,
        hostname: row.hostname ?? null,
        online: live?.online ?? false,
        connectedAt: live?.connectedAt ?? null,
        lastConnectedAt: row.last_connected_at ?? null,
        grantCount: row.grant_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });
    return c.json({ hosts }, 200);
  })
  .post(
    "/env-hosts/enrollment-codes",
    sValidator("json", createEnvEnrollmentCodeBody),
    async (c) => {
      const { user } = c.get("auth");
      const { name, targetHostId } = c.req.valid("json");
      const now = Date.now();
      await deleteExpiredEnvEnrollmentCodes.run(c.env.DB, { now });

      let resolvedTargetHostId: string | null = null;
      let resolvedDefaultName: string | null = name && name.length > 0 ? name : null;
      if (targetHostId !== undefined) {
        const host = await getUserEnvHost.run(c.env.DB, {
          id: targetHostId,
          user_id: user.id,
        });
        if (host === null) {
          return c.json({ error: "执行机器不存在。" }, 404);
        }
        resolvedTargetHostId = host.id;
        resolvedDefaultName ??= host.name;
      }

      const code = generateEnrollmentCode();
      const codeHash = await sha256Hex(code);
      const expiresAt = now + ENV_ENROLLMENT_CODE_TTL_MS;

      await createEnvEnrollmentCode.run(c.env.DB, {
        code_hash: codeHash,
        user_id: user.id,
        target_host_id: resolvedTargetHostId,
        default_name: resolvedDefaultName,
        expires_at: expiresAt,
        created_at: now,
      });

      const gatewayOrigin = new URL(c.req.url).origin;
      const nameArg =
        resolvedDefaultName !== null ? ` --name ${JSON.stringify(resolvedDefaultName)}` : "";
      const command = `pi-env install --gateway ${gatewayOrigin} --code ${code}${nameArg}`;

      return c.json(
        {
          code,
          gateway: gatewayOrigin,
          command,
          targetHostId: resolvedTargetHostId,
          expiresAt,
        },
        201,
      );
    },
  )
  .patch("/env-hosts/:hostId", sValidator("json", updateEnvHostBody), async (c) => {
    const { user } = c.get("auth");
    const hostId = c.req.param("hostId");
    const { name } = c.req.valid("json");
    const updated = await updateUserEnvHostName.run(c.env.DB, {
      id: hostId,
      user_id: user.id,
      name,
      updated_at: Date.now(),
    });
    if (updated === null) {
      return c.json({ error: "执行机器不存在。" }, 404);
    }
    const affectedProjects = await listEnvHostProjectIds.run(c.env.DB, { host_id: hostId });
    await Promise.all(
      affectedProjects.map((row) =>
        c.env.SESSIONS.getByName(row.project_id, {
          locationHint: SESSION_LOCATION_HINT,
        })
          .syncEnvGrants(row.project_id)
          .catch(() => undefined),
      ),
    );
    return c.json(
      {
        host: {
          id: updated.id,
          name: updated.name,
          updatedAt: updated.updated_at,
        },
      },
      200,
    );
  })
  .delete("/env-hosts/:hostId", async (c) => {
    const { user } = c.get("auth");
    const hostId = c.req.param("hostId");
    const affectedProjects = await listEnvHostProjectIds.run(c.env.DB, { host_id: hostId });
    const deleted = await deleteUserEnvHost.run(c.env.DB, {
      id: hostId,
      user_id: user.id,
    });
    if (deleted === null) {
      return c.json({ error: "执行机器不存在。" }, 404);
    }

    await Promise.all([
      c.env.ENV_RELAYS.getByName(hostId, { locationHint: SESSION_LOCATION_HINT })
        .disconnect("Host deleted by owner")
        .catch(() => undefined),
      ...affectedProjects.map((row) =>
        c.env.SESSIONS.getByName(row.project_id, {
          locationHint: SESSION_LOCATION_HINT,
        })
          .syncEnvGrants(row.project_id, [hostId])
          .catch(() => undefined),
      ),
    ]);

    return c.json({ ok: true as const }, 200);
  })
  .post(
    "/projects/:projectId/env-grants",
    sValidator("json", createProjectEnvGrantBody),
    async (c) => {
      const { user } = c.get("auth");
      const projectId = c.req.param("projectId");
      const membership = await getProjectMembership.run(c.env.DB, {
        project_id: projectId,
        user_id: user.id,
      });
      if (membership === null) {
        return c.json({ error: "Project not found" }, 404);
      }

      const { hostId, alias, defaultCwd } = c.req.valid("json");
      const host = await getUserEnvHost.run(c.env.DB, {
        id: hostId,
        user_id: user.id,
      });
      if (host === null) {
        return c.json({ error: "执行机器不存在或不属于你。" }, 404);
      }

      const displayName = user.name || user.email;
      const now = Date.now();
      let created;
      try {
        created = await createProjectEnvGrant.run(c.env.DB, {
          id: crypto.randomUUID(),
          project_id: projectId,
          host_id: host.id,
          alias,
          default_cwd: defaultCwd ?? "",
          granted_by: user.id,
          granted_by_name: displayName,
          created_at: now,
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          return c.json({ error: "该项目中已存在同名执行环境，请更换名称。" }, 409);
        }
        throw error;
      }

      const [live] = await Promise.all([
        c.env.ENV_RELAYS.getByName(host.id, { locationHint: SESSION_LOCATION_HINT })
          .getStatus()
          .catch(() => ({ online: false })),
        c.env.SESSIONS.getByName(projectId, {
          locationHint: SESSION_LOCATION_HINT,
        }).syncEnvGrants(projectId),
      ]);

      return c.json(
        {
          grant: {
            id: created.id,
            hostId: host.id,
            alias: created.alias,
            hostName: host.name,
            defaultCwd: created.default_cwd,
            os: host.os ?? null,
            arch: host.arch ?? null,
            online: live.online,
            grantedBy: user.id,
            grantedByName: displayName,
            grantedByEmail: user.email,
            createdAt: created.created_at,
          },
        },
        201,
      );
    },
  )
  .patch(
    "/projects/:projectId/env-grants/:grantId",
    sValidator("json", updateProjectEnvGrantBody),
    async (c) => {
      const { user } = c.get("auth");
      const projectId = c.req.param("projectId");
      const grantId = c.req.param("grantId");
      const membership = await getProjectMembership.run(c.env.DB, {
        project_id: projectId,
        user_id: user.id,
      });
      if (membership === null) {
        return c.json({ error: "Project not found" }, 404);
      }

      const existing = await getProjectEnvGrant.run(c.env.DB, {
        id: grantId,
        project_id: projectId,
      });
      if (existing === null) {
        return c.json({ error: "执行环境授权不存在。" }, 404);
      }
      if (existing.granted_by !== user.id && membership.role !== "owner") {
        return c.json({ error: "仅授权人本人或项目 Owner 可以修改此执行环境配置。" }, 403);
      }

      const { alias, defaultCwd } = c.req.valid("json");
      let updated;
      try {
        updated = await updateProjectEnvGrant.run(c.env.DB, {
          id: grantId,
          project_id: projectId,
          alias,
          default_cwd: defaultCwd ?? "",
        });
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          return c.json({ error: "该项目中已存在同名执行环境，请更换名称。" }, 409);
        }
        throw error;
      }
      if (updated === null) {
        return c.json({ error: "执行环境授权不存在。" }, 404);
      }

      await c.env.SESSIONS.getByName(projectId, {
        locationHint: SESSION_LOCATION_HINT,
      }).syncEnvGrants(projectId);

      return c.json(
        {
          grant: {
            id: updated.id,
            alias: updated.alias,
            defaultCwd: updated.default_cwd,
          },
        },
        200,
      );
    },
  )
  .delete("/projects/:projectId/env-grants/:grantId", async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const grantId = c.req.param("grantId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const grant = await getProjectEnvGrant.run(c.env.DB, {
      id: grantId,
      project_id: projectId,
    });
    if (grant === null) {
      return c.json({ error: "执行环境授权不存在。" }, 404);
    }
    if (grant.granted_by !== user.id && membership.role !== "owner") {
      return c.json({ error: "仅授权人本人或项目 Owner 可以撤销此执行环境授权。" }, 403);
    }

    await deleteProjectEnvGrant.run(c.env.DB, { id: grantId, project_id: projectId });
    await c.env.SESSIONS.getByName(projectId, {
      locationHint: SESSION_LOCATION_HINT,
    }).syncEnvGrants(projectId, [grant.host_id]);
    return c.json({ ok: true as const }, 200);
  })
  .post("/projects/:projectId/members", sValidator("json", addMemberBody), async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (membership.role !== "owner") {
      return c.json({ error: "Only the project owner can add members" }, 403);
    }

    const { email } = c.req.valid("json");
    const target = await c.env.AUTH.getUserByEmail(email);
    if (target === null) {
      return c.json({ error: "User not found" }, 404);
    }

    await addProjectMember.run(c.env.DB, {
      project_id: projectId,
      user_id: target.id,
      role: "member",
      joined_at: Date.now(),
    });

    return c.json({ member: target }, 201);
  })
  .delete("/projects/:projectId/members/:userId", async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const targetUserId = c.req.param("userId");

    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }
    if (membership.role !== "owner") {
      return c.json({ error: "Only the project owner can remove members" }, 403);
    }
    if (targetUserId === membership.owner_id) {
      return c.json({ error: "Cannot remove the project owner" }, 400);
    }

    await removeProjectMember.run(c.env.DB, {
      project_id: projectId,
      user_id: targetUserId,
    });
    const [, removedEnvGrants] = await Promise.all([
      deleteProjectMemberMcpGrants.run(c.env.DB, {
        project_id: projectId,
        user_id: targetUserId,
      }),
      deleteProjectMemberEnvGrants.run(c.env.DB, {
        project_id: projectId,
        user_id: targetUserId,
      }),
    ]);
    const closedHostIds = [...new Set(removedEnvGrants.map((row) => row.host_id))];
    const sessionStub = c.env.SESSIONS.getByName(projectId, {
      locationHint: SESSION_LOCATION_HINT,
    });
    await Promise.all([
      sessionStub.kickUser(targetUserId),
      sessionStub.syncMcpTools(projectId),
      sessionStub.syncEnvGrants(projectId, closedHostIds),
    ]);
    return c.json({ ok: true as const }, 200);
  })
  .get("/projects/:projectId/ws", async (c) => {
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }

    if (!isTrustedOrigin(c.req.header("origin"))) {
      return c.json({ error: "Forbidden origin" }, 403);
    }

    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const headers = new Headers(c.req.raw.headers);
    headers.set(INTERNAL_PROJECT_ID_HEADER, projectId);
    headers.set(INTERNAL_USER_ID_HEADER, user.id);
    headers.set(INTERNAL_USER_NAME_HEADER, user.name || user.email);

    const forwarded = new Request(c.req.raw.url, {
      method: "GET",
      headers,
    });

    return c.env.SESSIONS.getByName(projectId, { locationHint: SESSION_LOCATION_HINT }).fetch(
      forwarded,
    );
  });

export type ApiType = typeof api;
export { api };
