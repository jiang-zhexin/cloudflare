import { sValidator } from "@hono/standard-validator";
import { Hono } from "hono";
import * as v from "valibot";

import {
  INTERNAL_PROJECT_ID_HEADER,
  INTERNAL_USER_ID_HEADER,
  INTERNAL_USER_NAME_HEADER,
} from "@/server/session.ts";

import consumeEnvEnrollmentCode from "../../sql/consume_env_enrollment_code.sql";
import createUserEnvHost from "../../sql/create_user_env_host.sql";
import deleteExpiredEnvEnrollmentCodes from "../../sql/delete_expired_env_enrollment_codes.sql";
import getEnvEnrollmentCode from "../../sql/get_env_enrollment_code.sql";
import getEnvHostById from "../../sql/get_env_host_by_id.sql";
import getEnvHostByRefreshHash from "../../sql/get_env_host_by_refresh_hash.sql";
import rotateEnvHostTokens from "../../sql/rotate_env_host_tokens.sql";
import updateEnvHostConnected from "../../sql/update_env_host_connected.sql";
import { generateOpaqueToken, sha256Hex, timingSafeEqualHex } from "./crypto.ts";
import { removeEnvHost } from "./hosts.ts";
import {
  ENV_CHANNEL_SUBPROTOCOL,
  INTERNAL_ENV_CHANNEL_ID_HEADER,
  INTERNAL_ENV_HOST_ID_HEADER,
} from "./relay.ts";

export const ENV_ENROLLMENT_GRANT_TYPE = "urn:radius:params:oauth:grant-type:enrollment_code";
export const ENV_ACCESS_TOKEN_TTL_SECONDS = 3600;

const revokeBody = v.object({
  client_id: v.literal("pi-env"),
  token: v.pipe(v.string(), v.trim(), v.nonEmpty()),
});

const UUID_LOWERCASE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function buildSessionChannelHeaders(
  source: Headers,
  hostId: string,
  connectionId: string,
): Headers {
  const headers = new Headers(source);
  headers.delete(INTERNAL_PROJECT_ID_HEADER);
  headers.delete(INTERNAL_USER_ID_HEADER);
  headers.delete(INTERNAL_USER_NAME_HEADER);
  headers.set(INTERNAL_ENV_HOST_ID_HEADER, hostId);
  headers.set(INTERNAL_ENV_CHANNEL_ID_HEADER, connectionId);
  if (!headers.has("Sec-WebSocket-Protocol")) {
    headers.set("Sec-WebSocket-Protocol", ENV_CHANNEL_SUBPROTOCOL);
  }
  return headers;
}

type GatewayEnv = {
  Bindings: Env;
};

async function parseTokenBody(request: Request): Promise<Record<string, string>> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    try {
      const raw = (await request.json()) as Record<string, unknown>;
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === "string") result[key] = value;
      }
      return result;
    } catch {
      return {};
    }
  }
  const text = await request.text();
  const params = new URLSearchParams(text);
  const result: Record<string, string> = {};
  for (const [key, value] of params.entries()) {
    result[key] = value;
  }
  return result;
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

async function authenticateHost(
  db: D1Database,
  serverId: string,
  request: Request,
): Promise<{
  readonly id: string;
  readonly user_id: string;
  readonly name: string;
} | null> {
  const token = extractBearerToken(request);
  if (!token) return null;
  const host = await getEnvHostById.run(db, { id: serverId });
  if (host === null) return null;
  if (host.access_expires_at <= Date.now()) return null;
  const hash = await sha256Hex(token);
  if (!timingSafeEqualHex(hash, host.access_token_hash)) return null;
  return host;
}

export const envGateway = new Hono<GatewayEnv>()
  .use("*", async (c, next) => {
    await next();
    if (c.res.status !== 101 && !c.res.headers.has("Cache-Control")) {
      c.header("Cache-Control", "private, no-store");
    }
  })
  .post("/oauth/token", async (c) => {
    const body = await parseTokenBody(c.req.raw);
    const grantType = body.grant_type?.trim();
    const now = Date.now();

    if (grantType === ENV_ENROLLMENT_GRANT_TYPE) {
      const rawCode = body.code?.trim();
      const serverId = body.server_id?.trim();
      const rawName = body.name?.trim();
      if (!rawCode || !serverId || serverId.length > 128) {
        return c.json(
          { error: "invalid_request", error_description: "Missing code or server_id" },
          400,
        );
      }

      await deleteExpiredEnvEnrollmentCodes.run(c.env.DB, { now });
      const codeHash = await sha256Hex(rawCode);
      const pendingCode = await getEnvEnrollmentCode.run(c.env.DB, { code_hash: codeHash });
      if (pendingCode === null || pendingCode.expires_at <= now) {
        return c.json(
          { error: "invalid_grant", error_description: "Enrollment code is invalid or expired" },
          400,
        );
      }

      const existingHost = await getEnvHostById.run(c.env.DB, { id: serverId });

      // Per pi-env docs/agent.md: keep the code usable when returning server_id_claimed or server_id_mismatch.
      if (pendingCode.target_host_id === null) {
        if (existingHost !== null) {
          return c.json(
            {
              error: "server_id_claimed",
              error_description: "This server_id is already enrolled",
            },
            400,
          );
        }
      } else {
        if (serverId !== pendingCode.target_host_id) {
          return c.json(
            {
              error: "server_id_mismatch",
              error_description: "This enrollment code is bound to a different server_id",
              server_id: pendingCode.target_host_id,
            },
            400,
          );
        }
        if (existingHost === null || existingHost.user_id !== pendingCode.user_id) {
          return c.json(
            { error: "invalid_grant", error_description: "Target host no longer exists" },
            400,
          );
        }
      }

      const consumed = await consumeEnvEnrollmentCode.run(c.env.DB, {
        code_hash: codeHash,
        now,
      });
      if (consumed === null) {
        return c.json(
          { error: "invalid_grant", error_description: "Enrollment code has already been used" },
          400,
        );
      }

      const accessToken = generateOpaqueToken(32);
      const refreshToken = generateOpaqueToken(32);
      const [accessHash, refreshHash] = await Promise.all([
        sha256Hex(accessToken),
        sha256Hex(refreshToken),
      ]);
      const accessExpiresAt = now + ENV_ACCESS_TOKEN_TTL_SECONDS * 1000;
      const resolvedName =
        (rawName && rawName.length > 0 ? rawName : consumed.default_name)?.slice(0, 100) ||
        "My Machine";

      if (consumed.target_host_id === null) {
        await createUserEnvHost.run(c.env.DB, {
          id: serverId,
          user_id: consumed.user_id,
          name: resolvedName,
          access_token_hash: accessHash,
          access_expires_at: accessExpiresAt,
          refresh_token_hash: refreshHash,
          created_at: now,
          updated_at: now,
        });
      } else {
        await rotateEnvHostTokens.run(c.env.DB, {
          id: serverId,
          name:
            rawName && rawName.length > 0
              ? rawName.slice(0, 100)
              : (existingHost?.name ?? resolvedName),
          access_token_hash: accessHash,
          access_expires_at: accessExpiresAt,
          refresh_token_hash: refreshHash,
          updated_at: now,
        });
      }

      return c.json(
        {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ENV_ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
          server_id: serverId,
          organization_id: consumed.user_id,
          principal_id: consumed.user_id,
        },
        200,
      );
    }

    if (grantType === "refresh_token") {
      const rawRefreshToken = body.refresh_token?.trim();
      if (!rawRefreshToken) {
        return c.json(
          { error: "invalid_request", error_description: "Missing refresh_token" },
          400,
        );
      }

      const refreshHash = await sha256Hex(rawRefreshToken);
      const host = await getEnvHostByRefreshHash.run(c.env.DB, {
        refresh_token_hash: refreshHash,
      });
      if (host === null) {
        return c.json(
          { error: "invalid_grant", error_description: "Refresh token is invalid or revoked" },
          400,
        );
      }

      const nextAccessToken = generateOpaqueToken(32);
      const nextRefreshToken = generateOpaqueToken(32);
      const [nextAccessHash, nextRefreshHash] = await Promise.all([
        sha256Hex(nextAccessToken),
        sha256Hex(nextRefreshToken),
      ]);
      const accessExpiresAt = now + ENV_ACCESS_TOKEN_TTL_SECONDS * 1000;

      await rotateEnvHostTokens.run(c.env.DB, {
        id: host.id,
        name: host.name,
        access_token_hash: nextAccessHash,
        access_expires_at: accessExpiresAt,
        refresh_token_hash: nextRefreshHash,
        updated_at: now,
      });

      return c.json(
        {
          access_token: nextAccessToken,
          token_type: "Bearer",
          expires_in: ENV_ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: nextRefreshToken,
          server_id: host.id,
          organization_id: host.user_id,
          principal_id: host.user_id,
        },
        200,
      );
    }

    return c.json(
      {
        error: "unsupported_grant_type",
        error_description: `Unsupported grant_type: ${grantType ?? ""}`,
      },
      400,
    );
  })
  .post(
    "/oauth/revoke",
    sValidator("form", revokeBody, (result, c) => {
      if (!result.success) return c.json({ error: "invalid_request" }, 400);
    }),
    async (c) => {
      const { token } = c.req.valid("form");
      const refreshHash = await sha256Hex(token);
      const host = await getEnvHostByRefreshHash.run(c.env.DB, { refresh_token_hash: refreshHash });
      if (host !== null) {
        // Recheck the grant at deletion in case the host re-enrolled or rotated its token.
        await removeEnvHost(c.env, {
          id: host.id,
          user_id: host.user_id,
          refresh_token_hash: refreshHash,
        });
      }
      // RFC 7009: an unknown or already revoked token is also a success.
      return c.body(null, 200);
    },
  )
  .get("/servers/:serverId/connect", async (c) => {
    const serverId = c.req.param("serverId");
    const host = await authenticateHost(c.env.DB, serverId, c.req.raw);
    if (host === null) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const now = Date.now();
    await updateEnvHostConnected.run(c.env.DB, {
      id: host.id,
      last_connected_at: now,
      updated_at: now,
    });

    const relay = c.env.ENV_RELAYS.getByName(host.id);
    return relay.fetch(c.req.raw);
  })
  .get("/servers/:serverId/channels/:connectionId", async (c) => {
    const serverId = c.req.param("serverId");
    const connectionId = c.req.param("connectionId");
    if (!UUID_LOWERCASE_RE.test(connectionId)) {
      return c.json({ error: "Invalid connection_id" }, 400);
    }
    if (c.req.raw.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "WebSocket upgrade required" }, 426, { Upgrade: "websocket" });
    }

    const host = await authenticateHost(c.env.DB, serverId, c.req.raw);
    if (host === null) {
      return c.json({ error: "Unauthorized" }, 401);
    }

    const route = await c.env.ENV_RELAYS.getByName(host.id).claimChannel(connectionId);
    if (route === null) {
      return c.json({ error: "Unknown or expired channel" }, 404);
    }

    const headers = buildSessionChannelHeaders(c.req.raw.headers, host.id, connectionId);
    return c.env.SESSIONS.getByName(route.projectId).fetch(new Request(c.req.raw, { headers }));
  });
