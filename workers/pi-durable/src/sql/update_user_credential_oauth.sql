update "user_credential"
set
  "name" = coalesce(:name::nullable(text), "name"),
  "oauth_access" = :oauth_access,
  "oauth_refresh" = :oauth_refresh,
  "oauth_expires" = :oauth_expires,
  "oauth_account_id" = :oauth_account_id,
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
  and "auth_type" = 'oauth'
returning "id", "user_id", "name", "provider", "auth_type", "api_key", "oauth_account_id", "created_at", "updated_at"
