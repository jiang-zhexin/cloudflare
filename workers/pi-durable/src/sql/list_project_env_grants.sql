select
  g."id",
  g."project_id",
  g."host_id",
  g."alias",
  g."default_cwd",
  g."granted_by",
  g."granted_by_name",
  g."created_at",
  h."user_id" as "host_user_id",
  h."name" as "host_name",
  h."kind" as "host_kind",
  h."os" as "host_os",
  h."arch" as "host_arch",
  h."hostname" as "host_hostname",
  h."last_connected_at" as "host_last_connected_at"
from "project_env_grant" g
join "user_env_host" h on h."id" = g."host_id"
where g."project_id" = :project_id
order by g."alias" asc
