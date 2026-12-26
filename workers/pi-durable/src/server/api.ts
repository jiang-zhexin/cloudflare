import type { OAuthCredential } from "@earendil-works/pi-ai";
import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import { cache } from "hono/cache";
import { prettyJSON } from "hono/pretty-json";
import { batch } from "reylo";
import * as v from "valibot";

import { isBuiltinToolId } from "@/shared/builtin-tools.ts";
import { HTTP_FIELD_NAME, isHeaderValue } from "@/shared/mcp-headers.ts";
import {
  BUILTIN_SANDBOX_ALIAS,
  BUILTIN_SANDBOX_DEFAULT_CWD,
  BUILTIN_SANDBOX_ENV_ID,
  BUILTIN_SANDBOX_HOST_NAME,
  MAX_ENV_UPLOAD_BYTES,
  SCOPED_MODEL_TYPES,
  thinkingLevelSchema,
} from "@/shared/protocol.ts";

import addProjectMember from "../sql/add_project_member.sql";
import bindProjectCredential from "../sql/bind_project_credential.sql";
import clearUserMcpServerOAuth from "../sql/clear_user_mcp_server_oauth.sql";
import consumeMcpOAuthPendingFlow from "../sql/consume_mcp_oauth_pending_flow.sql";
import consumeOAuthPendingFlow from "../sql/consume_oauth_pending_flow.sql";
import createEnvEnrollmentCode from "../sql/create_env_enrollment_code.sql";
import createMcpOAuthPendingFlow from "../sql/create_mcp_oauth_pending_flow.sql";
import createOAuthDevicePendingFlow from "../sql/create_oauth_device_pending_flow.sql";
import createOAuthPendingFlow from "../sql/create_oauth_pending_flow.sql";
import createProject from "../sql/create_project.sql";
import createProjectEnvGrant from "../sql/create_project_env_grant.sql";
import createProjectMcpGrant from "../sql/create_project_mcp_grant.sql";
import createSshSetupPending from "../sql/create_ssh_setup_pending.sql";
import createUserCredential from "../sql/create_user_credential.sql";
import createUserEnvSshConfig from "../sql/create_user_env_ssh_config.sql";
import createUserMcpServer from "../sql/create_user_mcp_server.sql";
import createUserOAuthCredential from "../sql/create_user_oauth_credential.sql";
import createUserSshEnvHost from "../sql/create_user_ssh_env_host.sql";
import deleteExpiredEnvEnrollmentCodes from "../sql/delete_expired_env_enrollment_codes.sql";
import deleteExpiredMcpOAuthPendingFlows from "../sql/delete_expired_mcp_oauth_pending_flows.sql";
import deleteExpiredOAuthDevicePendingFlows from "../sql/delete_expired_oauth_device_pending_flows.sql";
import deleteExpiredOAuthPendingFlows from "../sql/delete_expired_oauth_pending_flows.sql";
import deleteExpiredSshSetupPending from "../sql/delete_expired_ssh_setup_pending.sql";
import deleteOAuthDevicePendingFlow from "../sql/delete_oauth_device_pending_flow.sql";
import deleteProject from "../sql/delete_project.sql";
import deleteProjectEnvGrant from "../sql/delete_project_env_grant.sql";
import deleteProjectMcpGrant from "../sql/delete_project_mcp_grant.sql";
import deleteProjectMemberEnvGrants from "../sql/delete_project_member_env_grants.sql";
import deleteProjectMemberMcpGrants from "../sql/delete_project_member_mcp_grants.sql";
import deleteSshSetupPending from "../sql/delete_ssh_setup_pending.sql";
import deleteUserCredential from "../sql/delete_user_credential.sql";
import deleteUserMcpServer from "../sql/delete_user_mcp_server.sql";
import getEnvSshHostForConnect from "../sql/get_env_ssh_host_for_connect.sql";
import getOAuthDevicePendingFlow from "../sql/get_oauth_device_pending_flow.sql";
import getProjectEnvGrant from "../sql/get_project_env_grant.sql";
import getProjectMcpGrant from "../sql/get_project_mcp_grant.sql";
import getProjectMembership from "../sql/get_project_membership.sql";
import getSshSetupPending from "../sql/get_ssh_setup_pending.sql";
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
import updateOAuthDevicePendingFlowPoll from "../sql/update_oauth_device_pending_flow_poll.sql";
import updateProjectEnvGrant from "../sql/update_project_env_grant.sql";
import updateProjectName from "../sql/update_project_name.sql";
import updateUserCredential from "../sql/update_user_credential.sql";
import updateUserEnvHostName from "../sql/update_user_env_host_name.sql";
import updateUserEnvSshConfig from "../sql/update_user_env_ssh_config.sql";
import updateUserMcpServer from "../sql/update_user_mcp_server.sql";
import updateUserSshEnvHost from "../sql/update_user_ssh_env_host.sql";
import { generateEnrollmentCode, sha256Hex } from "./env/crypto.ts";
import { removeEnvHost } from "./env/hosts.ts";
import {
  INTERNAL_ENV_CHANNEL_ID_HEADER,
  INTERNAL_ENV_HOST_ID_HEADER,
  type EnvHostLiveStatus,
} from "./env/relay.ts";
import { resolveSshEndpoint, sshConnectOptions, sshEndpointInfo } from "./env/ssh-endpoint.ts";
import {
  generateManagedEd25519Key,
  normalizeHostKeyFingerprint,
  probeSshHostKey,
  remotePlatformToHostOsArch,
  testSshConnection,
  validateImportedPrivateKey,
} from "./env/ssh.ts";
import {
  buildCimdDocument,
  buildMcpOAuthClientOptions,
  buildProjectMcpAlias,
  completeMcpSignIn,
  connectionKey,
  getAdditionalMcpHeaders,
  isAuthorizationHeader,
  MCP_OAUTH_CALLBACK_URL,
  MCP_OAUTH_PENDING_FLOW_TTL_MS,
  mcpNamespace,
  namespacePart,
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
  AgyOAuthCallbackError,
  buildAgyAuthorizationStart,
  exchangeAgyAuthorizationCode,
  parseAgyCallbackUrl,
} from "./providers/agy/oauth.ts";
import { extractOAuthMetaJson, formatCredentialHint } from "./providers/credentials.ts";
import {
  DEVICE_OAUTH_PROVIDER_IDS,
  DeviceOAuthInputError,
  isDeviceOAuthProviderId,
  pollDeviceOAuthFlow,
  startDeviceOAuthFlow,
} from "./providers/device-oauth.ts";
import {
  buildOpenAIChatGPTAuthorizationStart,
  createAgentHostId,
  exchangeOpenAIChatGPTAuthorizationCode,
  OPENAI_PROVIDER_ID,
  OpenAIChatGPTCallbackError,
  parseOpenAIChatGPTCallbackUrl,
} from "./providers/openai-chatgpt-oauth.ts";
import {
  API_KEY_PROVIDER_IDS,
  CALLBACK_OAUTH_PROVIDER_IDS,
  isSupportedProviderId,
  SUPPORTED_PROVIDER_IDS,
  type CallbackOAuthProviderId,
} from "./providers/registry.ts";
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

const requiredText = v.pipe(v.string(), v.trim(), v.minLength(1));
const optionalText = v.optional(v.pipe(v.string(), v.trim()));
const providerSchema = v.picklist(SUPPORTED_PROVIDER_IDS);
const apiKeyProviderSchema = v.picklist(API_KEY_PROVIDER_IDS);

const createCredentialBody = v.object({
  name: requiredText,
  provider: apiKeyProviderSchema,
  apiKey: requiredText,
});

const updateCredentialBody = v.object({
  name: v.optional(requiredText),
  apiKey: v.optional(requiredText),
});

const callbackOAuthStartBody = v.object({
  provider: v.picklist(CALLBACK_OAUTH_PROVIDER_IDS),
});

const callbackOAuthCompleteBody = v.object({
  provider: v.picklist(CALLBACK_OAUTH_PROVIDER_IDS),
  callbackUrl: requiredText,
  name: requiredText,
});

const startDeviceOAuthBody = v.object({
  provider: v.picklist(DEVICE_OAUTH_PROVIDER_IDS),
  enterpriseDomain: optionalText,
});

const pollDeviceOAuthBody = v.object({
  flowId: requiredText,
  name: requiredText,
});

const createProjectBody = v.object({
  name: requiredText,
});

const renameProjectBody = v.object({
  name: requiredText,
});

const modelRefSchema = v.object({
  provider: providerSchema,
  modelId: requiredText,
});

const scopedModelRefSchema = v.object({
  ...modelRefSchema.entries,
  type: v.optional(v.picklist(SCOPED_MODEL_TYPES)),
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
  enabledModels: v.optional(v.nullable(v.array(scopedModelRefSchema))),
  builtinTools: v.optional(v.nullable(builtinToolsPatchSchema)),
  defaultEnvGrantId: v.optional(requiredText),
});

const createEnvEnrollmentCodeBody = v.object({
  name: optionalText,
  targetHostId: v.optional(requiredText),
});

const updateEnvHostBody = v.object({
  name: requiredText,
});

// SSH hostnames and usernames disallow whitespace and ASCII control characters (RFC 952 / RFC 4251).
function hasInvalidSshFieldChar(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const sshFieldSchema = v.pipe(
  requiredText,
  v.check((value) => !hasInvalidSshFieldChar(value), "不能包含空白或控制字符。"),
);
// TCP port range per RFC 793.
const sshPortSchema = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535));

const sshTransportSchema = v.picklist(["tcp", "cloudflare-tunnel"]);
const probeSshEnvHostBody = v.object({
  transport: v.optional(sshTransportSchema, "tcp"),
  accessClientId: optionalText,
  accessClientSecret: optionalText,
  host: sshFieldSchema,
  port: v.optional(sshPortSchema, 22),
  username: sshFieldSchema,
  targetHostId: v.optional(requiredText),
});

const createSshEnvHostBody = v.object({
  setupId: requiredText,
  name: requiredText,
  confirmedHostKeyFingerprint: requiredText,
  authMode: v.picklist(["managed", "imported"] as const),
  privateKey: v.optional(v.string()),
});

const updateSshEnvHostBody = v.object({
  name: v.optional(requiredText),
  transport: v.optional(sshTransportSchema),
  accessClientId: optionalText,
  accessClientSecret: optionalText,
  host: v.optional(sshFieldSchema),
  port: v.optional(sshPortSchema),
  username: v.optional(sshFieldSchema),
  hostKeySetupId: v.optional(requiredText),
  confirmedHostKeyFingerprint: v.optional(requiredText),
  keyAction: v.optional(v.picklist(["keep", "rotate_managed", "import"] as const), "keep"),
  keySetupId: v.optional(requiredText),
  privateKey: v.optional(v.string()),
});

const createProjectEnvGrantBody = v.object({
  hostId: requiredText,
  alias: requiredText,
  defaultCwd: optionalText,
});

const updateProjectEnvGrantBody = v.object({
  alias: requiredText,
  defaultCwd: optionalText,
});

const ENV_ENROLLMENT_CODE_TTL_MS = 10 * 60 * 1000;
const SSH_SETUP_PENDING_TTL_MS = 30 * 60 * 1000;

const bindCredentialBody = v.object({
  credentialId: requiredText,
});

const projectProvidersQuery = v.object({
  refresh: v.optional(v.picklist(["1", "true"] as const)),
});

const uploadEnvFileQuery = v.object({
  filename: requiredText,
  conversationId: v.optional(
    v.pipe(
      v.string(),
      v.regex(/^[1-9]\d*$/, "Invalid conversationId"),
      v.transform(Number),
      v.safeInteger(),
    ),
  ),
  envGrantId: v.optional(requiredText),
  envCwd: optionalText,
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

const mcpHeadersSchema = v.pipe(
  v.array(
    v.object({
      key: v.pipe(
        v.string(),
        v.trim(),
        v.regex(HTTP_FIELD_NAME, "请求头名称格式不正确。"),
        v.check((key) => !isAuthorizationHeader(key), "请在认证方式中设置 Authorization。"),
      ),
      value: v.pipe(v.string(), v.check(isHeaderValue, "请求头值格式不正确。")),
    }),
  ),
  v.check(
    (headers) => new Set(headers.map(({ key }) => key.toLowerCase())).size === headers.length,
    "请求头名称不能重复。",
  ),
);

const mcpHttpConfigSchema = v.object({
  url: v.string(),
  timeout: v.optional(v.number()),
  protocol: v.optional(v.string()),
  description: v.optional(v.string()),
  headers: mcpHeadersSchema,
  authentication: v.variant("kind", [
    v.object({ kind: v.literal("oauth"), settings: v.optional(mcpOAuthConfigSchema) }),
    v.object({
      kind: v.literal("authorization"),
      key: v.optional(v.pipe(requiredText, v.check(isHeaderValue, "Bearer Key 不能用于请求头。"))),
    }),
    v.object({
      kind: v.literal("provider"),
      credentialId: requiredText,
    }),
  ]),
});

const createMcpServerBody = v.object({
  name: requiredText,
  config: mcpHttpConfigSchema,
});

const updateMcpServerBody = v.object({
  name: v.optional(requiredText),
  config: v.optional(mcpHttpConfigSchema),
});

async function validateMcpConfigInput(
  name: string,
  input: v.InferOutput<typeof mcpHttpConfigSchema>,
  context: { db: D1Database; userId: string },
  previous?: ReturnType<typeof parseStoredMcpConfig>,
): Promise<ReturnType<typeof validateRemoteMcpConfig>> {
  const { db, userId } = context;
  const { authentication, headers, ...fields } = input;
  const config = { timeout: previous?.timeout, protocol: previous?.protocol, ...fields };
  const headerEntries = headers.map(({ key, value }): [string, string] => [key, value]);

  if (authentication.kind === "provider") {
    const credential = await getUserCredential.run(db, {
      id: authentication.credentialId,
      user_id: userId,
    });
    if (!credential || !isSupportedProviderId(credential.provider)) {
      return { ok: false, error: "请选择属于你的有效 Provider 凭证。" };
    }
    return validateRemoteMcpConfig(name, {
      ...config,
      headers: Object.fromEntries(headerEntries),
      auth: { provider: credential.provider, credentialId: credential.id },
    });
  }

  if (authentication.kind === "authorization") {
    if (authentication.key !== undefined) {
      headerEntries.push(["Authorization", `Bearer ${authentication.key}`]);
    } else {
      const saved = Object.entries(previous?.headers ?? {}).filter(([key]) =>
        isAuthorizationHeader(key),
      );
      if (saved.length === 0) return { ok: false, error: "请输入 Bearer Key。" };
      headerEntries.push(...saved);
    }
    return validateRemoteMcpConfig(name, { ...config, headers: Object.fromEntries(headerEntries) });
  }

  const settings = authentication.settings;
  const previousOAuth = previous && usesOAuth(previous) ? previous.oauth : undefined;
  const clientSecret = settings?.clientSecret || previousOAuth?.clientSecret;
  const clientName = settings?.clientName ?? previousOAuth?.clientName;
  return validateRemoteMcpConfig(name, {
    ...config,
    headers: Object.fromEntries(headerEntries),
    oauth: {
      ...settings,
      ...(clientSecret ? { clientSecret } : {}),
      ...(clientName ? { clientName } : {}),
    },
  });
}

const grantProjectMcpBody = v.object({
  mcpServerId: requiredText,
});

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
    timeout: config.timeout,
    protocol: config.protocol,
    description: config.description ?? null,
    headers: summarizeHeaders(config),
    providerAuth: config.auth ?? null,
    oauth: summarizeOAuthConfig(oauthEnabled ? config.oauth : undefined),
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
    namespace: mcpNamespace(namespacePart(row.alias)),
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
    uniqueIds.map((projectId) => env.SESSIONS.getByName(projectId).syncMcpTools(projectId)),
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
      provider: row.provider,
      authType,
      apiKey: row.api_key,
      oauthAccountId: row.oauth_account_id,
    }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface CallbackOAuthStart {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeVerifier: string;
  readonly nonce: string;
  readonly hostId: string;
  readonly expiresAt: number;
}

async function startCallbackOAuth(
  provider: CallbackOAuthProviderId,
  env: Env,
  userId: string,
): Promise<CallbackOAuthStart> {
  if (provider === OPENAI_PROVIDER_ID) {
    const existingHost = await getUserOAuthHostId.run(env.DB, {
      user_id: userId,
      provider: OPENAI_PROVIDER_ID,
    });
    const hostId = existingHost?.oauth_host_id ?? createAgentHostId();
    return buildOpenAIChatGPTAuthorizationStart(hostId);
  }

  const started = await buildAgyAuthorizationStart();
  return { ...started, nonce: "", hostId: "" };
}

const baseApp = new Hono<AppEnv>();

if (import.meta.env.DEV) {
  baseApp.use(prettyJSON({ force: true }));
}

const cimdCache = cache({ cacheName: "pi-public-api", cacheControl: "public, max-age=3600" });

const api = baseApp
  // OAuth Client ID Metadata Documents (CIMD) fetched by third-party MCP authorization servers.
  .get("/mcp/oauth/client.json", cimdCache, (c) => {
    return c.json(buildCimdDocument(), 200);
  })
  .get("/mcp/oauth/:callbackId/client.json", cimdCache, (c) => {
    const callbackId = c.req.param("callbackId");
    return c.json(buildCimdDocument(callbackId), 200);
  })
  // Authenticated responses must opt out of shared caching when Workers Cache is enabled.
  .use("*", async (c, next) => {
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
  })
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
  .post(
    "/credentials/oauth/callback/start",
    sValidator("json", callbackOAuthStartBody),
    async (c) => {
      const { user } = c.get("auth");
      const { provider } = c.req.valid("json");

      const now = Date.now();
      await deleteExpiredOAuthPendingFlows.run(c.env.DB, {
        user_id: user.id,
        now,
      });

      const started = await startCallbackOAuth(provider, c.env, user.id);
      await createOAuthPendingFlow.run(c.env.DB, {
        state: started.state,
        user_id: user.id,
        provider,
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
    },
  )
  .post(
    "/credentials/oauth/callback/complete",
    sValidator("json", callbackOAuthCompleteBody),
    async (c) => {
      const { user } = c.get("auth");
      const { provider, callbackUrl, name } = c.req.valid("json");

      let openaiCallback: ReturnType<typeof parseOpenAIChatGPTCallbackUrl> | null = null;
      let code: string;
      let state: string;
      try {
        if (provider === OPENAI_PROVIDER_ID) {
          openaiCallback = parseOpenAIChatGPTCallbackUrl(callbackUrl);
          code = openaiCallback.code;
          state = openaiCallback.state;
        } else {
          const parsed = parseAgyCallbackUrl(callbackUrl);
          code = parsed.code;
          state = parsed.state;
        }
      } catch (error) {
        if (error instanceof OpenAIChatGPTCallbackError || error instanceof AgyOAuthCallbackError) {
          return c.json({ error: error.message }, 400);
        }
        throw error;
      }

      const pending = await consumeOAuthPendingFlow.run(c.env.DB, {
        state,
        user_id: user.id,
        provider,
      });
      if (pending === null) {
        return c.json({ error: "授权状态无效或已被使用，请重新打开弹窗发起授权。" }, 400);
      }

      const now = Date.now();
      if (pending.expires_at <= now) {
        return c.json({ error: "授权链接已过期，请重新打开弹窗发起授权。" }, 400);
      }

      let credential: OAuthCredential;
      let oauthClientId: string | null = null;
      let oauthHostId: string | null = null;
      try {
        if (openaiCallback !== null) {
          credential = await exchangeOpenAIChatGPTAuthorizationCode({
            code: openaiCallback.code,
            codeVerifier: pending.code_verifier,
            clientId: openaiCallback.clientId,
            redirectUri: pending.redirect_uri,
            expectedNonce: pending.nonce,
            signal: AbortSignal.timeout(15_000),
          });
          oauthClientId = typeof credential.clientId === "string" ? credential.clientId : null;
          oauthHostId = pending.host_id;
        } else {
          credential = await exchangeAgyAuthorizationCode({
            code,
            codeVerifier: pending.code_verifier,
            redirectUri: pending.redirect_uri,
            signal: AbortSignal.timeout(45_000),
          });
        }
      } catch (error) {
        if (error instanceof OpenAIChatGPTCallbackError || error instanceof AgyOAuthCallbackError) {
          return c.json({ error: error.message }, 400);
        }
        return c.json(
          { error: error instanceof Error ? error.message : "完成 OAuth 授权失败，请稍后重试。" },
          502,
        );
      }

      const created = await createUserOAuthCredential.run(c.env.DB, {
        id: crypto.randomUUID(),
        user_id: user.id,
        name,
        provider,
        oauth_access: credential.access,
        oauth_refresh: credential.refresh,
        oauth_expires: credential.expires,
        oauth_client_id: oauthClientId,
        oauth_host_id: oauthHostId,
        oauth_account_id: typeof credential.accountId === "string" ? credential.accountId : null,
        oauth_meta_json: extractOAuthMetaJson(credential),
        created_at: now,
        updated_at: now,
      });
      return c.json({ credential: formatUserCredential(created) }, 201);
    },
  )
  .post("/credentials/oauth/device/start", sValidator("json", startDeviceOAuthBody), async (c) => {
    const { user } = c.get("auth");
    const { provider, enterpriseDomain } = c.req.valid("json");
    await deleteExpiredOAuthDevicePendingFlows.run(c.env.DB, { user_id: user.id, now: Date.now() });

    let started;
    try {
      started = await startDeviceOAuthFlow(provider, {
        enterpriseDomain: enterpriseDomain || undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (error instanceof DeviceOAuthInputError) {
        return c.json({ error: error.message }, 400);
      }
      return c.json(
        {
          error: error instanceof Error ? error.message : "发起设备授权失败，请稍后重试。",
        },
        502,
      );
    }

    const flowId = crypto.randomUUID();
    const now = Date.now();
    const expiresAt = now + started.expiresInSeconds * 1000;
    await createOAuthDevicePendingFlow.run(c.env.DB, {
      id: flowId,
      user_id: user.id,
      provider,
      device_code: started.deviceCode,
      user_code: started.userCode,
      verification_uri: started.verificationUri,
      interval_seconds: started.intervalSeconds,
      next_poll_at: now + started.intervalSeconds * 1000,
      meta_json: started.meta === undefined ? null : JSON.stringify(started.meta),
      expires_at: expiresAt,
      created_at: now,
    });

    return c.json(
      {
        flowId,
        userCode: started.userCode,
        verificationUri: started.verificationUri,
        intervalSeconds: started.intervalSeconds,
        expiresAt,
      },
      200,
    );
  })
  .post("/credentials/oauth/device/poll", sValidator("json", pollDeviceOAuthBody), async (c) => {
    const { user } = c.get("auth");
    const { flowId, name } = c.req.valid("json");
    const pending = await getOAuthDevicePendingFlow.run(c.env.DB, {
      id: flowId,
      user_id: user.id,
    });
    if (pending === null) {
      return c.json(
        {
          status: "failed" as const,
          error: "授权会话不存在或已结束，请重新获取授权码。",
        },
        200,
      );
    }

    const now = Date.now();
    if (pending.expires_at <= now) {
      await deleteOAuthDevicePendingFlow.run(c.env.DB, { id: pending.id, user_id: user.id });
      return c.json(
        {
          status: "failed" as const,
          error: "授权码已过期，请重新获取。",
        },
        200,
      );
    }

    if (!isDeviceOAuthProviderId(pending.provider)) {
      await deleteOAuthDevicePendingFlow.run(c.env.DB, { id: pending.id, user_id: user.id });
      return c.json(
        {
          status: "failed" as const,
          error: "不支持的 OAuth 提供商。",
        },
        200,
      );
    }

    // RFC 8628 §3.5: interval is a minimum; an early client request must not reach the provider.
    if (now < pending.next_poll_at) {
      return c.json(
        {
          status: "pending" as const,
          intervalSeconds: pending.interval_seconds,
          retryAfterSeconds: Math.ceil((pending.next_poll_at - now) / 1000),
        },
        200,
      );
    }

    let meta: Record<string, unknown> | undefined;
    if (pending.meta_json !== null) {
      try {
        const parsed: unknown = JSON.parse(pending.meta_json);
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          meta = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore malformed pending flow metadata.
      }
    }

    let result;
    try {
      result = await pollDeviceOAuthFlow(pending.provider, {
        deviceCode: pending.device_code,
        currentInterval: pending.interval_seconds,
        meta,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : "查询授权状态失败，请稍后重试。",
        },
        502,
      );
    }

    if (result.status === "pending") {
      const nextInterval = result.intervalSeconds ?? pending.interval_seconds;
      await updateOAuthDevicePendingFlowPoll.run(c.env.DB, {
        id: pending.id,
        user_id: user.id,
        interval_seconds: nextInterval,
        next_poll_at: Date.now() + nextInterval * 1000,
      });
      return c.json(
        {
          status: "pending" as const,
          intervalSeconds: nextInterval,
          retryAfterSeconds: nextInterval,
        },
        200,
      );
    }

    const flowParams = { id: pending.id, user_id: user.id };
    if (result.status === "failed") {
      await deleteOAuthDevicePendingFlow.run(c.env.DB, flowParams);
      return c.json(
        {
          status: "failed" as const,
          error: result.message,
        },
        200,
      );
    }

    const savedAt = Date.now();
    const [, created] = await batch(c.env.DB, [
      deleteOAuthDevicePendingFlow.bindParams(flowParams),
      createUserOAuthCredential.bindParams({
        id: crypto.randomUUID(),
        user_id: user.id,
        name,
        provider: pending.provider,
        oauth_access: result.credential.access,
        oauth_refresh: result.credential.refresh,
        oauth_expires: result.credential.expires,
        oauth_client_id:
          typeof result.credential.clientId === "string" ? result.credential.clientId : null,
        oauth_host_id: null,
        oauth_account_id: result.accountId ?? null,
        oauth_meta_json: extractOAuthMetaJson(result.credential),
        created_at: savedAt,
        updated_at: savedAt,
      }),
    ]);
    return c.json(
      {
        status: "complete" as const,
        credential: formatUserCredential(created),
      },
      200,
    );
  })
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
  .get("/mcp-servers/:mcpServerId/edit", async (c) => {
    const { user } = c.get("auth");
    const row = await getUserMcpServer.run(c.env.DB, {
      id: c.req.param("mcpServerId"),
      user_id: user.id,
    });
    if (row === null) return c.json({ error: "MCP server not found" }, 404);

    const headers = getAdditionalMcpHeaders(parseStoredMcpConfig(row.config_json)).map(
      ([key, value]) => ({ key, value }),
    );
    return c.json({ server: formatUserMcpServer(row), headers }, 200);
  })
  .post("/mcp-servers", sValidator("json", createMcpServerBody), async (c) => {
    const { user } = c.get("auth");
    const { name, config } = c.req.valid("json");

    const validated = await validateMcpConfigInput(name, config, {
      db: c.env.DB,
      userId: user.id,
    });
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
    await syncMcpServer(c.env, created.id);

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
    const prevConfig = parseStoredMcpConfig(existing.config_json);
    const nextName = patch.name ?? existing.name;

    const validated =
      patch.config === undefined
        ? validateRemoteMcpConfig(nextName, prevConfig)
        : await validateMcpConfigInput(
            nextName,
            patch.config,
            { db: c.env.DB, userId: user.id },
            prevConfig,
          );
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
      usesOAuth(validated.config) !== usesOAuth(prevConfig) ||
      JSON.stringify(validated.config.oauth ?? null) !== JSON.stringify(prevConfig.oauth ?? null);
    const serverKey = { id: mcpServerId, user_id: user.id, updated_at: Date.now() };
    const updateParams = {
      ...serverKey,
      name: nextName,
      config_json: JSON.stringify(validated.config),
      reset_catalog: connectionKey(prevConfig) === connectionKey(validated.config) ? 0 : 1,
    };

    let updated;
    try {
      if (shouldClearOAuth) {
        [updated] = await batch(c.env.DB, [
          updateUserMcpServer.bindParams(updateParams),
          clearUserMcpServerOAuth.bindParams(serverKey),
        ]);
      } else {
        updated = await updateUserMcpServer.run(c.env.DB, updateParams);
      }
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        return c.json({ error: `已存在名为 "${nextName}" 的 MCP 服务器，请更换名称。` }, 409);
      }
      throw error;
    }

    if (updated === null) {
      return c.json({ error: "MCP server not found" }, 404);
    }

    await syncMcpServer(c.env, updated.id);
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

    const syncResult = await syncMcpServer(c.env, mcpServerId);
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
      return c.json(
        { error: "该服务器已配置固定 Authorization 或 Provider 凭证，不使用 MCP OAuth。" },
        400,
      );
    }

    const now = Date.now();
    await deleteExpiredMcpOAuthPendingFlows.run(c.env.DB, { now });

    const clientOptions = buildMcpOAuthClientOptions({
      db: c.env.DB,
      mcpServerId: existing.id,
      configJson: existing.config_json,
      config,
    });
    const challenge = parseMcpOAuthChallenge(existing.oauth_challenge_json);

    let started;
    try {
      started = await startMcpSignIn({
        ...clientOptions,
        redirectUrl: MCP_OAUTH_CALLBACK_URL,
        challenge,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "无法启动 MCP OAuth 授权流程。";
      return c.json({ error: message }, 400);
    }

    if (started.kind === "authorized") {
      await syncMcpServer(c.env, existing.id);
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
      redirect_url: MCP_OAUTH_CALLBACK_URL,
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
      const target = new URL(c.env.PI_ORIGIN);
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

    const config = parseStoredMcpConfig(server.config_json);
    if (!usesOAuth(config)) {
      return redirectHome({ mcpOAuthError: "该 MCP 服务器已切换认证方式，不再使用 MCP OAuth。" });
    }
    const authorization: McpSignInRedirect = {
      kind: "redirect",
      authorizationUrl: flow.authorization_url,
      redirectUrl: flow.authorization_redirect_url,
      state: flow.state,
      scope: flow.scope ?? undefined,
    };

    try {
      await completeMcpSignIn({
        ...buildMcpOAuthClientOptions({
          db: c.env.DB,
          mcpServerId: server.id,
          configJson: server.config_json,
          config,
        }),
        redirectUrl: flow.redirect_url,
        authorization,
        response: {
          code,
          state,
          iss: iss || undefined,
        },
      });
    } catch (error) {
      return redirectHome({
        mcpOAuthError: error instanceof Error ? error.message : "OAuth 换取访问令牌失败。",
      });
    }

    const syncResult = await syncMcpServer(c.env, server.id);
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

    const [project] = await batch(c.env.DB, [
      createProject.bindParams({
        id,
        name,
        owner_id: user.id,
        created_at: now,
        updated_at: now,
      }),
      addProjectMember.bindParams({
        project_id: id,
        user_id: user.id,
        role: "owner",
        joined_at: now,
      }),
    ]);

    await c.env.SESSIONS.getByName(id).initProject(id);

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

    const projectParams = { project_id: projectId };
    const [[rawMembers, rawCredentials, rawMcpGrants, rawEnvGrants], settings] = await Promise.all([
      batch(c.env.DB, [
        listProjectMembers.bindParams(projectParams),
        listProjectCredentials.bindParams(projectParams),
        listProjectMcpGrants.bindParams(projectParams),
        listProjectEnvGrants.bindParams(projectParams),
      ]),
      c.env.SESSIONS.getByName(projectId).getSettings(projectId),
    ]);

    const userIdsToLookup = [
      ...new Set([
        ...rawMembers.map((member) => member.user_id),
        ...rawMcpGrants.map((grant) => grant.granted_by),
        ...rawEnvGrants.map((grant) => grant.granted_by),
      ]),
    ];
    const agentEnvHostIds = [
      ...new Set(rawEnvGrants.filter((grant) => grant.host_kind !== "ssh").map((g) => g.host_id)),
    ];
    const [profiles, envHostStatuses] = await Promise.all([
      c.env.AUTH.getUsersByIds(userIdsToLookup),
      Promise.all(
        agentEnvHostIds.map(async (hostId): Promise<readonly [string, EnvHostLiveStatus]> => {
          try {
            const status = await c.env.ENV_RELAYS.getByName(hostId).getStatus();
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
        provider: row.provider,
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
      const kind: "agent" | "ssh" = row.host_kind === "ssh" ? "ssh" : "agent";
      const live = envStatusByHostId.get(row.host_id);
      return {
        id: row.id,
        hostId: row.host_id,
        alias: row.alias,
        hostName: row.host_name,
        kind,
        defaultCwd: row.default_cwd,
        os: row.host_os ?? null,
        arch: row.host_arch ?? null,
        online: kind === "ssh" ? true : (live?.online ?? false),
        grantedBy: row.granted_by,
        grantedByName: profile?.name ?? row.granted_by_name,
        grantedByEmail: profile?.email ?? null,
        createdAt: row.created_at,
      };
    });

    const sandbox = {
      id: BUILTIN_SANDBOX_ENV_ID,
      alias: BUILTIN_SANDBOX_ALIAS,
      hostName: BUILTIN_SANDBOX_HOST_NAME,
      defaultCwd: BUILTIN_SANDBOX_DEFAULT_CWD,
      os: "linux",
      arch: "arm64",
      memoryMiB: 64,
    };

    return c.json(
      {
        project: membership,
        viewerId: user.id,
        members,
        credentials,
        mcpGrants,
        envGrants,
        sandbox,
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
    await Promise.all([
      c.env.SESSIONS.getByName(projectId).destroy(),
      c.env.UNKERNEL_SANDBOX.getByName(projectId).destroy(),
    ]);
    return c.json({ ok: true as const }, 200);
  })
  .post("/projects/:projectId/sandbox/reset", async (c) => {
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
      return c.json({ error: "仅项目 Owner 可以重置云端沙盒。" }, 403);
    }

    await c.env.UNKERNEL_SANDBOX.getByName(projectId).reset();
    return c.json({ ok: true as const }, 200);
  })
  .post("/projects/:projectId/env/upload", sValidator("query", uploadEnvFileQuery), async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const query = c.req.valid("query");
    const rawContentLength = c.req.header("content-length");
    let contentLength: number | undefined;
    if (rawContentLength !== undefined && rawContentLength.trim().length > 0) {
      if (!/^\d+$/.test(rawContentLength.trim())) {
        return c.json({ error: "Invalid Content-Length header" }, 400);
      }
      const parsedLength = Number(rawContentLength.trim());
      if (!Number.isSafeInteger(parsedLength) || parsedLength < 0) {
        return c.json({ error: "Invalid Content-Length header" }, 400);
      }
      if (parsedLength > MAX_ENV_UPLOAD_BYTES) {
        return c.json({ error: "文件大小超过 100 MiB 限制。" }, 413);
      }
      contentLength = parsedLength;
    }

    const body =
      c.req.raw.body ??
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });

    const outcome = await c.env.SESSIONS.getByName(projectId).uploadEnvFile(
      {
        projectId,
        filename: query.filename,
        conversationId: query.conversationId,
        envGrantId: query.envGrantId,
        envCwd: query.envCwd,
        contentLength,
      },
      body,
    );

    if (!outcome.ok) {
      return c.json({ error: outcome.error }, outcome.status);
    }

    return c.json(
      {
        filename: outcome.filename,
        path: outcome.path,
        size: outcome.size,
        renamed: outcome.renamed,
      },
      201,
    );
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
      const settings = await c.env.SESSIONS.getByName(projectId).updateSettings(projectId, body);
      return c.json({ settings }, 200);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "Failed to update settings" },
        400,
      );
    }
  })
  .get("/projects/:projectId/providers", sValidator("query", projectProvidersQuery), async (c) => {
    const { user } = c.get("auth");
    const projectId = c.req.param("projectId");
    const membership = await getProjectMembership.run(c.env.DB, {
      project_id: projectId,
      user_id: user.id,
    });
    if (membership === null) {
      return c.json({ error: "Project not found" }, 404);
    }

    const { refresh } = c.req.valid("query");
    const providers = await c.env.SESSIONS.getByName(projectId).getProjectProviders(
      projectId,
      refresh !== undefined ? { refresh: true } : undefined,
    );
    return c.json({ providers }, 200);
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
      await c.env.SESSIONS.getByName(projectId).syncProviderCatalog(projectId, providerId);

      return c.json(
        {
          credential: {
            provider: providerId,
            credentialId: credential.id,
            name: credential.name,
            authType: credential.auth_type === "oauth" ? ("oauth" as const) : ("api_key" as const),
            hint: formatCredentialHint({
              provider: providerId,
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
    await c.env.SESSIONS.getByName(projectId).resetProviderCatalog(projectId, providerId);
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
      await syncMcpServer(c.env, server.id);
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

    await c.env.SESSIONS.getByName(projectId).syncMcpTools(projectId);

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
    await c.env.SESSIONS.getByName(projectId).syncMcpTools(projectId);
    return c.json({ ok: true as const }, 200);
  })
  .get("/env-hosts", async (c) => {
    const { user } = c.get("auth");
    const rows = await listUserEnvHosts.run(c.env.DB, { user_id: user.id });
    const statuses = await Promise.all(
      rows
        .filter((row) => row.kind !== "ssh")
        .map(async (row): Promise<readonly [string, EnvHostLiveStatus]> => {
          try {
            const status = await c.env.ENV_RELAYS.getByName(row.id).getStatus();
            return [row.id, status];
          } catch {
            return [row.id, { online: false }];
          }
        }),
    );
    const statusById = new Map(statuses);
    const hosts = rows.map((row) => {
      const kind: "agent" | "ssh" = row.kind === "ssh" ? "ssh" : "agent";
      const live = statusById.get(row.id);
      return {
        id: row.id,
        name: row.name,
        kind,
        os: row.os ?? null,
        arch: row.arch ?? null,
        hostname: row.hostname ?? null,
        online: kind === "ssh" ? true : (live?.online ?? false),
        connectedAt: kind === "ssh" ? null : (live?.connectedAt ?? null),
        lastConnectedAt: row.last_connected_at ?? null,
        grantCount: row.grant_count,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        ssh:
          kind === "ssh" &&
          row.ssh_host !== null &&
          row.ssh_port !== null &&
          row.ssh_username !== null
            ? {
                ...sshEndpointInfo(row),
                host: row.ssh_host,
                port: row.ssh_port,
                username: row.ssh_username,
                hostKeyAlgorithm: row.host_key_algorithm ?? "",
                hostKeyFingerprint: row.host_key_fingerprint ?? "",
                authMode:
                  row.auth_mode === "imported" ? ("imported" as const) : ("managed" as const),
                keyAlgorithm: row.key_algorithm ?? "",
                publicKey: row.public_key ?? "",
                publicKeyFingerprint: row.public_key_fingerprint ?? "",
              }
            : null,
      };
    });
    return c.json({ hosts }, 200);
  })
  .post("/env-hosts/ssh/probe", sValidator("json", probeSshEnvHostBody), async (c) => {
    const { user } = c.get("auth");
    const body = c.req.valid("json");
    const { username, targetHostId } = body;
    const now = Date.now();
    await deleteExpiredSshSetupPending.run(c.env.DB, { now });

    const existing =
      targetHostId === undefined
        ? null
        : await getEnvSshHostForConnect.run(c.env.DB, { id: targetHostId });
    if (targetHostId !== undefined && existing?.user_id !== user.id) {
      return c.json({ error: "SSH 执行机器不存在。" }, 404);
    }

    let endpoint;
    let hostKey;
    let managedKey;
    try {
      endpoint = resolveSshEndpoint(body, existing);
      [hostKey, managedKey] = await Promise.all([
        probeSshHostKey(sshConnectOptions(endpoint)),
        generateManagedEd25519Key(),
      ]);
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "探测 SSH 主机指纹失败。" },
        400,
      );
    }

    const setupId = crypto.randomUUID();
    const expiresAt = now + SSH_SETUP_PENDING_TTL_MS;
    await createSshSetupPending.run(c.env.DB, {
      id: setupId,
      user_id: user.id,
      target_host_id: existing?.id ?? null,
      ...endpoint,
      ssh_username: username,
      host_key_algorithm: hostKey.algorithm,
      host_key_fingerprint: hostKey.fingerprint,
      host_key_public: hostKey.publicKey,
      key_algorithm: managedKey.keyAlgorithm,
      public_key: managedKey.publicKey,
      public_key_fingerprint: managedKey.publicKeyFingerprint,
      private_key: managedKey.privateKeyPem,
      expires_at: expiresAt,
      created_at: now,
    });

    return c.json(
      {
        setupId,
        ...sshEndpointInfo(endpoint),
        host: endpoint.ssh_host,
        port: endpoint.ssh_port,
        username,
        hostKey,
        managedKey: {
          algorithm: managedKey.keyAlgorithm,
          publicKey: managedKey.publicKey,
          fingerprint: managedKey.publicKeyFingerprint,
        },
        expiresAt,
      },
      201,
    );
  })
  .post("/env-hosts/ssh", sValidator("json", createSshEnvHostBody), async (c) => {
    const { user } = c.get("auth");
    const { setupId, name, confirmedHostKeyFingerprint, authMode, privateKey } =
      c.req.valid("json");
    const now = Date.now();
    await deleteExpiredSshSetupPending.run(c.env.DB, { now });

    const pending = await getSshSetupPending.run(c.env.DB, { id: setupId, user_id: user.id });
    if (pending === null || pending.expires_at <= now || pending.target_host_id !== null) {
      return c.json({ error: "SSH 探测会话不存在或已过期，请重新探测主机指纹。" }, 400);
    }

    if (normalizeHostKeyFingerprint(confirmedHostKeyFingerprint) !== pending.host_key_fingerprint) {
      return c.json({ error: "确认的主机指纹与探测结果不一致，请重新核对。" }, 400);
    }

    let keyAlgorithm: string;
    let publicKey: string;
    let publicKeyFingerprint: string;
    let resolvedPrivateKey: string;
    if (authMode === "managed") {
      keyAlgorithm = pending.key_algorithm;
      publicKey = pending.public_key;
      publicKeyFingerprint = pending.public_key_fingerprint;
      resolvedPrivateKey = pending.private_key;
    } else {
      try {
        const validated = await validateImportedPrivateKey(privateKey ?? "");
        keyAlgorithm = validated.keyAlgorithm;
        publicKey = validated.publicKey;
        publicKeyFingerprint = validated.publicKeyFingerprint;
        resolvedPrivateKey = validated.privateKeyPem;
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "SSH 私钥格式无效。" },
          400,
        );
      }
    }

    let detected;
    try {
      detected = await testSshConnection(
        {
          ...sshConnectOptions(pending),
          username: pending.ssh_username,
          hostKeyFingerprint: pending.host_key_fingerprint,
        },
        resolvedPrivateKey,
      );
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "SSH 登录测试失败。" }, 400);
    }

    const { os, arch } = remotePlatformToHostOsArch(detected);
    const hostId = crypto.randomUUID();
    const savedAt = Date.now();
    await batch(c.env.DB, [
      createUserSshEnvHost.bindParams({
        id: hostId,
        user_id: user.id,
        name,
        os,
        arch,
        hostname: detected.hostname,
        last_connected_at: savedAt,
        created_at: savedAt,
        updated_at: savedAt,
      }),
      createUserEnvSshConfig.bindParams({
        host_id: hostId,
        transport: pending.transport,
        access_client_id: pending.access_client_id,
        access_client_secret: pending.access_client_secret,
        ssh_host: pending.ssh_host,
        ssh_port: pending.ssh_port,
        ssh_username: pending.ssh_username,
        host_key_algorithm: pending.host_key_algorithm,
        host_key_fingerprint: pending.host_key_fingerprint,
        host_key_public: pending.host_key_public,
        auth_mode: authMode,
        key_algorithm: keyAlgorithm,
        public_key: publicKey,
        public_key_fingerprint: publicKeyFingerprint,
        private_key: resolvedPrivateKey,
        updated_at: savedAt,
      }),
      deleteSshSetupPending.bindParams({ id: setupId, user_id: user.id }),
    ]);

    return c.json(
      {
        host: {
          id: hostId,
          name,
          kind: "ssh" as const,
          os,
          arch,
          hostname: detected.hostname,
          online: true,
          connectedAt: null,
          lastConnectedAt: savedAt,
          grantCount: 0,
          createdAt: savedAt,
          updatedAt: savedAt,
          ssh: {
            ...sshEndpointInfo(pending),
            host: pending.ssh_host,
            port: pending.ssh_port,
            username: pending.ssh_username,
            hostKeyAlgorithm: pending.host_key_algorithm,
            hostKeyFingerprint: pending.host_key_fingerprint,
            authMode,
            keyAlgorithm,
            publicKey,
            publicKeyFingerprint,
          },
        },
      },
      201,
    );
  })
  .post("/env-hosts/:hostId/ssh/generate-key", async (c) => {
    const { user } = c.get("auth");
    const hostId = c.req.param("hostId");
    const now = Date.now();
    await deleteExpiredSshSetupPending.run(c.env.DB, { now });

    const existing = await getEnvSshHostForConnect.run(c.env.DB, { id: hostId });
    if (existing === null || existing.user_id !== user.id) {
      return c.json({ error: "SSH 执行机器不存在。" }, 404);
    }

    const managedKey = await generateManagedEd25519Key();
    const keySetupId = crypto.randomUUID();
    const expiresAt = now + SSH_SETUP_PENDING_TTL_MS;
    await createSshSetupPending.run(c.env.DB, {
      id: keySetupId,
      user_id: user.id,
      target_host_id: hostId,
      transport: existing.transport,
      ssh_host: existing.ssh_host,
      ssh_port: existing.ssh_port,
      ssh_username: existing.ssh_username,
      host_key_algorithm: existing.host_key_algorithm,
      host_key_fingerprint: existing.host_key_fingerprint,
      host_key_public: existing.host_key_public,
      key_algorithm: managedKey.keyAlgorithm,
      public_key: managedKey.publicKey,
      public_key_fingerprint: managedKey.publicKeyFingerprint,
      private_key: managedKey.privateKeyPem,
      expires_at: expiresAt,
      created_at: now,
    });

    return c.json(
      {
        keySetupId,
        key: {
          algorithm: managedKey.keyAlgorithm,
          publicKey: managedKey.publicKey,
          fingerprint: managedKey.publicKeyFingerprint,
        },
        expiresAt,
      },
      201,
    );
  })
  .patch("/env-hosts/:hostId/ssh", sValidator("json", updateSshEnvHostBody), async (c) => {
    const { user } = c.get("auth");
    const hostId = c.req.param("hostId");
    const body = c.req.valid("json");
    const now = Date.now();
    await deleteExpiredSshSetupPending.run(c.env.DB, { now });

    const existing = await getEnvSshHostForConnect.run(c.env.DB, { id: hostId });
    if (existing === null || existing.user_id !== user.id) {
      return c.json({ error: "SSH 执行机器不存在。" }, 404);
    }

    const nextName = body.name ?? existing.name;
    const nextUsername = body.username ?? existing.ssh_username;
    let endpoint;
    try {
      endpoint = resolveSshEndpoint(
        {
          host: body.host ?? existing.ssh_host,
          port: body.port ?? existing.ssh_port,
          transport: body.transport ?? existing.transport,
          accessClientId: body.accessClientId ?? existing.access_client_id ?? undefined,
          accessClientSecret: body.accessClientSecret,
        },
        existing,
      );
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : "SSH 连接配置无效。" }, 400);
    }
    const endpointChanged =
      endpoint.transport !== existing.transport ||
      endpoint.ssh_host !== existing.ssh_host ||
      endpoint.ssh_port !== existing.ssh_port;

    let hostKeyPending = null;
    if (body.hostKeySetupId !== undefined) {
      hostKeyPending = await getSshSetupPending.run(c.env.DB, {
        id: body.hostKeySetupId,
        user_id: user.id,
      });
      if (
        hostKeyPending === null ||
        hostKeyPending.expires_at <= now ||
        hostKeyPending.target_host_id !== hostId
      ) {
        return c.json({ error: "主机指纹探测会话不存在或已过期，请重新探测指纹。" }, 400);
      }
      if (
        body.confirmedHostKeyFingerprint === undefined ||
        normalizeHostKeyFingerprint(body.confirmedHostKeyFingerprint) !==
          hostKeyPending.host_key_fingerprint
      ) {
        return c.json({ error: "请先确认新的主机指纹后再保存。" }, 400);
      }
    }

    if (
      (endpointChanged || hostKeyPending !== null) &&
      (hostKeyPending?.transport !== endpoint.transport ||
        hostKeyPending.ssh_host !== endpoint.ssh_host ||
        hostKeyPending.ssh_port !== endpoint.ssh_port)
    ) {
      return c.json({ error: "修改网络连接、地址或端口后，请先重新探测并确认主机指纹。" }, 400);
    }

    const nextHostKeyAlgorithm = hostKeyPending
      ? hostKeyPending.host_key_algorithm
      : existing.host_key_algorithm;
    const nextHostKeyFingerprint = hostKeyPending
      ? hostKeyPending.host_key_fingerprint
      : existing.host_key_fingerprint;
    const nextHostKeyPublic = hostKeyPending
      ? hostKeyPending.host_key_public
      : existing.host_key_public;

    let nextAuthMode: "managed" | "imported" =
      existing.auth_mode === "imported" ? "imported" : "managed";
    let nextKeyAlgorithm = existing.key_algorithm;
    let nextPublicKey = existing.public_key;
    let nextPublicKeyFingerprint = existing.public_key_fingerprint;
    let nextPrivateKey = existing.private_key;
    let keyPending = null;

    if (body.keyAction === "rotate_managed") {
      if (body.keySetupId === undefined) {
        return c.json({ error: "请先生成新的平台托管密钥后再保存。" }, 400);
      }
      keyPending = await getSshSetupPending.run(c.env.DB, {
        id: body.keySetupId,
        user_id: user.id,
      });
      if (
        keyPending === null ||
        keyPending.expires_at <= now ||
        keyPending.target_host_id !== hostId
      ) {
        return c.json({ error: "新生成的密钥会话不存在或已过期，请重新生成。" }, 400);
      }
      nextAuthMode = "managed";
      nextKeyAlgorithm = keyPending.key_algorithm;
      nextPublicKey = keyPending.public_key;
      nextPublicKeyFingerprint = keyPending.public_key_fingerprint;
      nextPrivateKey = keyPending.private_key;
    } else if (body.keyAction === "import") {
      try {
        const validated = await validateImportedPrivateKey(body.privateKey ?? "");
        nextAuthMode = "imported";
        nextKeyAlgorithm = validated.keyAlgorithm;
        nextPublicKey = validated.publicKey;
        nextPublicKeyFingerprint = validated.publicKeyFingerprint;
        nextPrivateKey = validated.privateKeyPem;
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "SSH 私钥格式无效。" },
          400,
        );
      }
    }

    const connectionConfigChanged =
      endpointChanged ||
      endpoint.access_client_id !== existing.access_client_id ||
      endpoint.access_client_secret !== existing.access_client_secret ||
      nextUsername !== existing.ssh_username ||
      hostKeyPending !== null ||
      body.keyAction !== "keep";

    let nextOs = existing.os;
    let nextArch = existing.arch;
    let nextHostname = existing.hostname;
    let nextLastConnectedAt = existing.last_connected_at;

    if (connectionConfigChanged) {
      let detected;
      try {
        detected = await testSshConnection(
          {
            ...sshConnectOptions(endpoint),
            username: nextUsername,
            hostKeyFingerprint: nextHostKeyFingerprint,
          },
          nextPrivateKey,
        );
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "SSH 登录测试失败。" },
          400,
        );
      }
      const mapped = remotePlatformToHostOsArch(detected);
      nextOs = mapped.os;
      nextArch = mapped.arch;
      nextHostname = detected.hostname ?? existing.hostname;
      nextLastConnectedAt = Date.now();
    }

    const savedAt = Date.now();
    const deleteIds = [
      ...new Set(
        [hostKeyPending?.id, keyPending?.id].filter((id): id is string => id !== undefined),
      ),
    ];

    await batch(c.env.DB, [
      updateUserSshEnvHost.bindParams({
        id: hostId,
        user_id: user.id,
        name: nextName,
        os: nextOs,
        arch: nextArch,
        hostname: nextHostname,
        last_connected_at: nextLastConnectedAt,
        updated_at: savedAt,
      }),
      updateUserEnvSshConfig.bindParams({
        host_id: hostId,
        ...endpoint,
        ssh_username: nextUsername,
        host_key_algorithm: nextHostKeyAlgorithm,
        host_key_fingerprint: nextHostKeyFingerprint,
        host_key_public: nextHostKeyPublic,
        auth_mode: nextAuthMode,
        key_algorithm: nextKeyAlgorithm,
        public_key: nextPublicKey,
        public_key_fingerprint: nextPublicKeyFingerprint,
        private_key: nextPrivateKey,
        updated_at: savedAt,
      }),
      ...deleteIds.map((id) => deleteSshSetupPending.bindParams({ id, user_id: user.id })),
    ]);

    const affectedProjects = await listEnvHostProjectIds.run(c.env.DB, { host_id: hostId });
    await Promise.all(
      affectedProjects.map((row) =>
        c.env.SESSIONS.getByName(row.project_id)
          .syncEnvGrants(row.project_id, connectionConfigChanged ? [hostId] : undefined)
          .catch(() => undefined),
      ),
    );

    return c.json(
      {
        host: {
          id: hostId,
          name: nextName,
          kind: "ssh" as const,
          os: nextOs,
          arch: nextArch,
          hostname: nextHostname,
          online: true,
          connectedAt: null,
          lastConnectedAt: nextLastConnectedAt,
          updatedAt: savedAt,
          ssh: {
            ...sshEndpointInfo(endpoint),
            host: endpoint.ssh_host,
            port: endpoint.ssh_port,
            username: nextUsername,
            hostKeyAlgorithm: nextHostKeyAlgorithm,
            hostKeyFingerprint: nextHostKeyFingerprint,
            authMode: nextAuthMode,
            keyAlgorithm: nextKeyAlgorithm,
            publicKey: nextPublicKey,
            publicKeyFingerprint: nextPublicKeyFingerprint,
          },
        },
      },
      200,
    );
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
        if (host.kind !== "agent") {
          return c.json({ error: "仅 pi-env agent 机器支持重新配对。" }, 400);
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

      const nameArg =
        resolvedDefaultName !== null ? ` --name ${JSON.stringify(resolvedDefaultName)}` : "";
      const command = `pi-env install --gateway ${c.env.PI_ORIGIN} --code ${code}${nameArg}`;

      return c.json(
        {
          code,
          gateway: c.env.PI_ORIGIN,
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
        c.env.SESSIONS.getByName(row.project_id)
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
    const deleted = await removeEnvHost(c.env, { id: hostId, user_id: user.id });
    if (!deleted) {
      return c.json({ error: "执行机器不存在。" }, 404);
    }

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

      const hostKind: "agent" | "ssh" = host.kind === "ssh" ? "ssh" : "agent";
      const [live] = await Promise.all([
        hostKind === "ssh"
          ? Promise.resolve({ online: true })
          : c.env.ENV_RELAYS.getByName(host.id)
              .getStatus()
              .catch(() => ({ online: false })),
        c.env.SESSIONS.getByName(projectId).syncEnvGrants(projectId),
      ]);

      return c.json(
        {
          grant: {
            id: created.id,
            hostId: host.id,
            alias: created.alias,
            hostName: host.name,
            kind: hostKind,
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

      await c.env.SESSIONS.getByName(projectId).syncEnvGrants(projectId);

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
    await c.env.SESSIONS.getByName(projectId).syncEnvGrants(projectId, [grant.host_id]);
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

    const memberParams = { project_id: projectId, user_id: targetUserId };
    const [, , removedEnvGrants] = await batch(c.env.DB, [
      removeProjectMember.bindParams(memberParams),
      deleteProjectMemberMcpGrants.bindParams(memberParams),
      deleteProjectMemberEnvGrants.bindParams(memberParams),
    ]);
    const closedHostIds = [...new Set(removedEnvGrants.map((row) => row.host_id))];
    const sessionStub = c.env.SESSIONS.getByName(projectId);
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

    if (c.req.header("origin") !== c.env.PI_ORIGIN) {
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
    headers.delete(INTERNAL_ENV_CHANNEL_ID_HEADER);
    headers.delete(INTERNAL_ENV_HOST_ID_HEADER);
    headers.set(INTERNAL_PROJECT_ID_HEADER, projectId);
    headers.set(INTERNAL_USER_ID_HEADER, user.id);
    headers.set(INTERNAL_USER_NAME_HEADER, user.name || user.email);

    const forwarded = new Request(c.req.raw.url, {
      method: "GET",
      headers,
    });

    return c.env.SESSIONS.getByName(projectId).fetch(forwarded);
  });

export type ApiType = typeof api;
export { api };
