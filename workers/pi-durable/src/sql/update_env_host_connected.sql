update "user_env_host"
set
  "last_connected_at" = :last_connected_at,
  "updated_at" = :updated_at
where "id" = :id
