import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

import getProjectProviderCredential from "../sql/get_project_provider_credential.sql";
import listProjectCredentials from "../sql/list_project_credentials.sql";

export function maskApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

/**
 * Read-only pi-ai CredentialStore backed by D1 `project_credential` + `user_credential`.
 * Credentials are owned by users and authorized per-project via the HTTP control plane.
 */
export class D1ProjectCredentialStore implements CredentialStore {
  readonly #db: D1Database;
  readonly #getProjectId: () => string | undefined;

  constructor(db: D1Database, getProjectId: () => string | undefined) {
    this.#db = db;
    this.#getProjectId = getProjectId;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    const projectId = this.#getProjectId();
    if (projectId === undefined) return undefined;
    const row = await getProjectProviderCredential.run(this.#db, {
      project_id: projectId,
      provider: providerId,
    });
    if (row === null) return undefined;
    return { type: "api_key", key: row.api_key };
  }

  async list(): Promise<readonly CredentialInfo[]> {
    const projectId = this.#getProjectId();
    if (projectId === undefined) return [];
    const rows = await listProjectCredentials.run(this.#db, { project_id: projectId });
    return rows.map((row) => ({
      providerId: row.provider,
      type: "api_key" as const,
    }));
  }

  async modify(): Promise<Credential | undefined> {
    throw new Error("Project credentials are managed through the user credential API");
  }

  async delete(): Promise<void> {
    throw new Error("Project credentials are managed through the user credential API");
  }
}
