select
  "id",
  "user_id",
  "name",
  "os",
  "arch",
  "hostname",
  "last_connected_at",
  "created_at",
  "updated_at"
from "user_env_host"
where "id" = :id
  and "user_id" = :user_id
