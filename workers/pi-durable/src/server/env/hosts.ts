import deleteUserEnvHost, { type Params } from "../../sql/delete_user_env_host.sql";
import listEnvHostProjectIds from "../../sql/list_env_host_project_ids.sql";

export async function removeEnvHost(env: Env, params: Params): Promise<boolean> {
  // Deleting the host cascades to its project grants, so collect their IDs first.
  const projects = await listEnvHostProjectIds.run(env.DB, { host_id: params.id });
  const deleted = await deleteUserEnvHost.run(env.DB, params);
  if (deleted === null) return false;

  await Promise.all([
    ...(deleted.kind === "agent"
      ? [
          env.ENV_RELAYS.getByName(deleted.id)
            .disconnect("Host revoked")
            .catch(() => undefined),
        ]
      : []),
    ...projects.map(({ project_id }) =>
      env.SESSIONS.getByName(project_id)
        .syncEnvGrants(project_id, [deleted.id])
        .catch(() => undefined),
    ),
  ]);
  return true;
}
