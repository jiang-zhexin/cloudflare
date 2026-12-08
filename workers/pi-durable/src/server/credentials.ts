import type {
  AnyModel,
  AuthOperationOptions,
  Credential,
  CredentialInfo,
  CredentialStore,
  ModelsStore,
  ModelsStoreEntry,
  ModelsStoreOperationOptions,
  OAuthCredential,
} from "@earendil-works/pi-ai";

import getProjectProviderCredential from "../sql/get_project_provider_credential.sql";
import getProjectProviderModelsCache from "../sql/get_project_provider_models_cache.sql";
import listProjectCredentials from "../sql/list_project_credentials.sql";
import refreshUserCredentialOAuth from "../sql/refresh_user_credential_oauth.sql";
import updateUserCredentialModelsCache from "../sql/update_user_credential_models_cache.sql";
import { KeyedSerialQueue } from "./serial.ts";

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

export function maskAccountId(accountId: string): string {
  const trimmed = accountId.trim();
  if (trimmed.includes("@")) return trimmed;
  if (trimmed.length <= 10) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function formatCredentialHint(input: {
  readonly provider?: string;
  readonly authType: string;
  readonly apiKey: string;
  readonly oauthAccountId: string | null;
}): string {
  if (input.authType === "oauth") {
    const account = input.oauthAccountId ? maskAccountId(input.oauthAccountId) : null;
    switch (input.provider) {
      case "openai":
        return account ? `ChatGPT · ${account}` : "Sign in with ChatGPT";
      case "github-copilot":
        return input.oauthAccountId ? `GitHub Copilot · ${input.oauthAccountId}` : "GitHub Copilot";
      case "kimi-coding":
        return account ? `Kimi Code · ${account}` : "Kimi Code";
      case "xai":
        return account ? `xAI · ${account}` : "xAI";
      case "radius":
        return account ? `Radius · ${account}` : "Radius";
      case "agy":
        return account ? `Antigravity · ${account}` : "Antigravity";
      default:
        return account ? `OAuth · ${account}` : "OAuth";
    }
  }
  return maskApiKey(input.apiKey);
}

const STANDARD_OAUTH_CREDENTIAL_KEYS = new Set([
  "type",
  "access",
  "refresh",
  "expires",
  "clientId",
  "accountId",
]);

export function extractOAuthMetaJson(credential: OAuthCredential): string | null {
  const extra: Record<string, unknown> = {};
  let hasExtra = false;
  for (const [key, value] of Object.entries(credential)) {
    if (STANDARD_OAUTH_CREDENTIAL_KEYS.has(key) || value === undefined) continue;
    extra[key] = value;
    hasExtra = true;
  }
  return hasExtra ? JSON.stringify(extra) : null;
}

function parseOAuthMetaJson(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed metadata JSON.
  }
  return {};
}

function toCredential(row: {
  readonly auth_type: string;
  readonly api_key: string;
  readonly oauth_access: string | null;
  readonly oauth_refresh: string | null;
  readonly oauth_expires: number | null;
  readonly oauth_client_id: string | null;
  readonly oauth_account_id: string | null;
  readonly oauth_meta_json: string | null;
}): Credential | undefined {
  if (row.auth_type === "oauth") {
    if (row.oauth_access === null || row.oauth_refresh === null || row.oauth_expires === null) {
      return undefined;
    }
    return {
      ...parseOAuthMetaJson(row.oauth_meta_json),
      type: "oauth",
      access: row.oauth_access,
      refresh: row.oauth_refresh,
      expires: row.oauth_expires,
      ...(row.oauth_client_id === null ? {} : { clientId: row.oauth_client_id }),
      ...(row.oauth_account_id === null ? {} : { accountId: row.oauth_account_id }),
    };
  }
  return { type: "api_key", key: row.api_key };
}

/**
 * pi-ai CredentialStore backed by D1 `project_credential` + `user_credential`.
 * API keys are read-only from the Session DO; OAuth refreshes are serialized per
 * provider inside the Session DO and fall back to re-reading D1 if another project
 * rotated the shared credential concurrently.
 */
export class D1ProjectCredentialStore implements CredentialStore {
  readonly #db: D1Database;
  readonly #getProjectId: () => string | undefined;
  readonly #modifyQueue = new KeyedSerialQueue<string>();

  constructor(db: D1Database, getProjectId: () => string | undefined) {
    this.#db = db;
    this.#getProjectId = getProjectId;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const projectId = this.#getProjectId();
    if (projectId === undefined) return undefined;
    const row = await getProjectProviderCredential.run(this.#db, {
      project_id: projectId,
      provider: providerId,
    });
    return row === null ? undefined : toCredential(row);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const projectId = this.#getProjectId();
    if (projectId === undefined) return [];
    const rows = await listProjectCredentials.run(this.#db, { project_id: projectId });
    return rows.map((row) => ({
      providerId: row.provider,
      type: row.auth_type === "oauth" ? ("oauth" as const) : ("api_key" as const),
    }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.#modifyQueue.run(providerId, async () => {
      options?.signal?.throwIfAborted();
      const projectId = this.#getProjectId();
      if (projectId === undefined) return undefined;

      const row = await getProjectProviderCredential.run(this.#db, {
        project_id: projectId,
        provider: providerId,
      });
      if (row === null) return undefined;
      if (row.auth_type !== "oauth") {
        throw new Error("Project API key credentials are managed through the user credential API");
      }

      const current = toCredential(row);
      if (current?.type !== "oauth") return undefined;

      let next: Credential | undefined;
      try {
        next = await fn(current);
      } catch (error) {
        // Fallback for cross-project refresh race: another Session DO may have
        // rotated and persisted a fresh token while this refresh was in flight.
        const latestRow = await getProjectProviderCredential.run(this.#db, {
          project_id: projectId,
          provider: providerId,
        });
        const latest = latestRow === null ? undefined : toCredential(latestRow);
        if (
          latest?.type === "oauth" &&
          (latest.refresh !== current.refresh || latest.expires > current.expires)
        ) {
          return latest;
        }
        throw error;
      }

      if (next === undefined) return current;
      if (next.type !== "oauth") return current;

      const oauthNext: OAuthCredential = next;
      await refreshUserCredentialOAuth.run(this.#db, {
        id: row.credential_id,
        oauth_access: oauthNext.access,
        oauth_refresh: oauthNext.refresh,
        oauth_expires: oauthNext.expires,
        oauth_client_id: typeof oauthNext.clientId === "string" ? oauthNext.clientId : null,
        oauth_account_id: typeof oauthNext.accountId === "string" ? oauthNext.accountId : null,
        oauth_meta_json: extractOAuthMetaJson(oauthNext),
        updated_at: Date.now(),
      });
      return oauthNext;
    });
  }

  async delete(): Promise<void> {
    throw new Error("Project credentials are managed through the user credential API");
  }
}

export interface ProjectProviderModelsCacheMeta {
  readonly credentialId: string;
  readonly syncedAt: number | null;
}

function parseModelsStoreEntry(raw: string | null): ModelsStoreEntry | undefined {
  if (raw === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.models)) return undefined;
  return {
    models: obj.models as readonly AnyModel[],
    ...(typeof obj.lastModified === "number" ? { lastModified: obj.lastModified } : {}),
    ...(typeof obj.checkedAt === "number" ? { checkedAt: obj.checkedAt } : {}),
    ...(typeof obj.etag === "string" ? { etag: obj.etag } : {}),
  };
}

/**
 * pi-ai ModelsStore backed by D1 `user_credential.cached_models_json`.
 * Persists dynamic provider catalogs (e.g. Radius) per user credential so every
 * project bound to the same credential shares the cached catalog.
 */
export class D1ProjectModelsStore implements ModelsStore {
  readonly #db: D1Database;
  readonly #getProjectId: () => string | undefined;

  constructor(db: D1Database, getProjectId: () => string | undefined) {
    this.#db = db;
    this.#getProjectId = getProjectId;
  }

  async getCacheMeta(providerId: string): Promise<ProjectProviderModelsCacheMeta | undefined> {
    const projectId = this.#getProjectId();
    if (projectId === undefined) return undefined;
    const row = await getProjectProviderModelsCache.run(this.#db, {
      project_id: projectId,
      provider: providerId,
    });
    if (row === null) return undefined;
    return {
      credentialId: row.credential_id,
      syncedAt: row.models_synced_at,
    };
  }

  async read(
    providerId: string,
    options?: ModelsStoreOperationOptions,
  ): Promise<ModelsStoreEntry | undefined> {
    options?.signal?.throwIfAborted();
    const projectId = this.#getProjectId();
    if (projectId === undefined) return undefined;
    const row = await getProjectProviderModelsCache.run(this.#db, {
      project_id: projectId,
      provider: providerId,
    });
    if (row === null) return undefined;
    return parseModelsStoreEntry(row.cached_models_json);
  }

  async write(
    providerId: string,
    entry: ModelsStoreEntry,
    options?: ModelsStoreOperationOptions,
  ): Promise<void> {
    options?.signal?.throwIfAborted();
    const projectId = this.#getProjectId();
    if (projectId === undefined) return;
    const row = await getProjectProviderModelsCache.run(this.#db, {
      project_id: projectId,
      provider: providerId,
    });
    if (row === null) return;
    const now = Date.now();
    await updateUserCredentialModelsCache.run(this.#db, {
      id: row.credential_id,
      cached_models_json: JSON.stringify(entry),
      models_synced_at: entry.checkedAt ?? now,
      updated_at: now,
    });
  }

  async delete(providerId: string, options?: ModelsStoreOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    const projectId = this.#getProjectId();
    if (projectId === undefined) return;
    const row = await getProjectProviderModelsCache.run(this.#db, {
      project_id: projectId,
      provider: providerId,
    });
    if (row === null) return;
    await updateUserCredentialModelsCache.run(this.#db, {
      id: row.credential_id,
      cached_models_json: null,
      models_synced_at: null,
      updated_at: Date.now(),
    });
  }
}
