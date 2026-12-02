import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { prettyJSON } from "hono/pretty-json";
import * as v from "valibot";

import addProjectMember from "../sql/add_project_member.sql";
import bindProjectCredential from "../sql/bind_project_credential.sql";
import consumeOAuthPendingFlow from "../sql/consume_oauth_pending_flow.sql";
import createOAuthPendingFlow from "../sql/create_oauth_pending_flow.sql";
import createProject from "../sql/create_project.sql";
import createUserCredential from "../sql/create_user_credential.sql";
import createUserOAuthCredential from "../sql/create_user_oauth_credential.sql";
import deleteExpiredOAuthPendingFlows from "../sql/delete_expired_oauth_pending_flows.sql";
import deleteProject from "../sql/delete_project.sql";
import deleteUserCredential from "../sql/delete_user_credential.sql";
import getProjectMembership from "../sql/get_project_membership.sql";
import getUserCredential from "../sql/get_user_credential.sql";
import getUserOAuthHostId from "../sql/get_user_oauth_host_id.sql";
import listProjectCredentials from "../sql/list_project_credentials.sql";
import listProjectMembers from "../sql/list_project_members.sql";
import listUserCredentials from "../sql/list_user_credentials.sql";
import listUserProjects from "../sql/list_user_projects.sql";
import removeProjectMember from "../sql/remove_project_member.sql";
import unbindProjectCredential from "../sql/unbind_project_credential.sql";
import updateProjectName from "../sql/update_project_name.sql";
import updateUserCredential from "../sql/update_user_credential.sql";
import { formatCredentialHint } from "./credentials.ts";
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
  modelId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
});

const updateSettingsBody = v.object({
  defaultModel: v.optional(v.nullable(modelRefSchema)),
  systemPrompt: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(20_000)))),
});

const bindCredentialBody = v.object({
  credentialId: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
});

const addMemberBody = v.object({
  email: v.pipe(v.string(), v.trim(), v.toLowerCase(), v.email(), v.maxLength(254)),
});

const configureConversationModelBody = v.object({
  model: modelRefSchema,
});

const SESSION_LOCATION_HINT: DurableObjectLocationHint = "apac-se";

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

// Verify session via AuthService RPC on every /api/* route.
baseApp.use("*", async (c, next) => {
  const cookie = c.req.header("cookie") ?? null;
  const session = await c.env.AUTH.getSession(cookie);
  if (session === null) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  c.set("auth", session);
  await next();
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

    const [rawMembers, rawCredentials, settings] = await Promise.all([
      listProjectMembers.run(c.env.DB, { project_id: projectId }),
      listProjectCredentials.run(c.env.DB, { project_id: projectId }),
      c.env.SESSIONS.getByName(projectId, { locationHint: SESSION_LOCATION_HINT }).getSettings(
        projectId,
      ),
    ]);

    const profiles = await c.env.AUTH.getUsersByIds(rawMembers.map((member) => member.user_id));
    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));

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

    return c.json(
      {
        project: membership,
        members,
        credentials,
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
  .put(
    "/projects/:projectId/conversations/:conversationId/model",
    sValidator("json", configureConversationModelBody),
    async (c) => {
      const { user } = c.get("auth");
      const projectId = c.req.param("projectId");
      const conversationId = Number(c.req.param("conversationId"));
      if (!Number.isSafeInteger(conversationId) || conversationId <= 0) {
        return c.json({ error: "Invalid conversation ID" }, 400);
      }

      const membership = await getProjectMembership.run(c.env.DB, {
        project_id: projectId,
        user_id: user.id,
      });
      if (membership === null) {
        return c.json({ error: "Project not found" }, 404);
      }

      const { model } = c.req.valid("json");
      try {
        await c.env.SESSIONS.getByName(projectId, {
          locationHint: SESSION_LOCATION_HINT,
        }).configureConversationModel(projectId, conversationId, model);
        return c.json({ ok: true as const }, 200);
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "Failed to configure model" },
          400,
        );
      }
    },
  )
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
    await c.env.SESSIONS.getByName(projectId, { locationHint: SESSION_LOCATION_HINT }).kickUser(
      targetUserId,
    );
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
