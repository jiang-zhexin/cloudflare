import { handle } from "@astrojs/cloudflare/handler";
import { WorkerEntrypoint } from "cloudflare:workers";

import { auth } from "@/lib/auth.ts";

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

const handler: ExportedHandler<Env> = {
  fetch: handle,
};

export default handler;
