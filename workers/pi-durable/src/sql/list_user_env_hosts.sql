select
  h."id",
  h."user_id",
  h."name",
  h."kind",
  h."os",
  h."arch",
  h."hostname",
  h."last_connected_at",
  h."created_at",
  h."updated_at",
  s."transport",
  s."access_client_id",
  s."ssh_host",
  s."ssh_port",
  s."ssh_username",
  s."host_key_algorithm",
  s."host_key_fingerprint",
  s."auth_mode",
  s."key_algorithm",
  s."public_key",
  s."public_key_fingerprint",
  (
    select count(*)
    from "project_env_grant" g
    where g."host_id" = h."id"
  ) as "grant_count"
from "user_env_host" h
left join "user_env_ssh_host" s on s."host_id" = h."id"
where h."user_id" = :user_id
order by h."created_at" desc
