select
  h."id",
  h."user_id",
  h."name",
  h."os",
  h."arch",
  h."hostname",
  h."last_connected_at",
  h."created_at",
  h."updated_at",
  (
    select count(*)
    from "project_env_grant" g
    where g."host_id" = h."id"
  ) as "grant_count"
from "user_env_host" h
where h."user_id" = :user_id
order by h."created_at" desc
