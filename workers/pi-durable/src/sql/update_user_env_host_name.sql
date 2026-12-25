update "user_env_host"
set
  "name" = :name,
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
returning
  "id",
  "user_id",
  "name",
  "kind",
  "os",
  "arch",
  "hostname",
  "last_connected_at",
  "created_at",
  "updated_at"
