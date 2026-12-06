update "user_env_host"
set
  "name" = coalesce(:name, "name"),
  "access_token_hash" = :access_token_hash,
  "access_expires_at" = :access_expires_at,
  "refresh_token_hash" = :refresh_token_hash,
  "updated_at" = :updated_at
where "id" = :id
returning
  "id",
  "user_id",
  "name",
  "updated_at"
