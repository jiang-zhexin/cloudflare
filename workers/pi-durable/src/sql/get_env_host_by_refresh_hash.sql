select
  "id",
  "user_id",
  "name",
  "kind",
  "access_token_hash",
  "access_expires_at",
  "refresh_token_hash",
  "os",
  "arch",
  "hostname",
  "last_connected_at",
  "created_at",
  "updated_at"
from "user_env_host"
where "refresh_token_hash" = :refresh_token_hash
  and "kind" = 'agent'
