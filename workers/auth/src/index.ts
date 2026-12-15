import type { ValidatedAccessToken } from "@cloudflare/workers-oauth-provider";
import { WorkerEntrypoint } from "cloudflare:workers";

import { auth } from "@/lib/auth.ts";
import type { BgmAccessTokenProps } from "@/lib/oauth/bangumi.ts";
import { authorizationServer } from "@/lib/oauth/server.ts";
import { app } from "@/server/index";

import getUserByEmail from "./sql/get_user_by_email.sql";
import getUsersByIds from "./sql/get_users_by_ids.sql";

export interface AuthUserProfile {
  id: string;
  name: string;
  email: string;
  image: string | null;
}

export class AuthService extends WorkerEntrypoint<Env> {
  async getSession(cookieHeader: string | null): ReturnType<typeof auth.api.getSession> {
    if (!cookieHeader) return null;
    return auth.api.getSession({
      headers: new Headers({ cookie: cookieHeader }),
    });
  }

  async getUsersByIds(userIds: readonly string[]): Promise<AuthUserProfile[]> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return [];
    return getUsersByIds.run(this.env.DB, { ids });
  }

  async getUserByEmail(email: string): Promise<AuthUserProfile | null> {
    const normalized = email.trim().toLowerCase();
    if (normalized.length === 0) return null;
    return getUserByEmail.run(this.env.DB, { email: normalized });
  }
}

export class OAuthService extends WorkerEntrypoint<Env> {
  validateToken(
    resource: string,
    token: string,
  ): Promise<ValidatedAccessToken<BgmAccessTokenProps> | null> {
    return authorizationServer.validateToken(resource, token, this.env);
  }
}

export default app;
