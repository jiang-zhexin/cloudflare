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
  s."access_client_secret",
  s."ssh_host",
  s."ssh_port",
  s."ssh_username",
  s."host_key_algorithm",
  s."host_key_fingerprint",
  s."host_key_public",
  s."auth_mode",
  s."key_algorithm",
  s."public_key",
  s."public_key_fingerprint",
  s."private_key"
from "user_env_host" h
join "user_env_ssh_host" s on s."host_id" = h."id"
where h."id" = :id
  and h."kind" = 'ssh'
