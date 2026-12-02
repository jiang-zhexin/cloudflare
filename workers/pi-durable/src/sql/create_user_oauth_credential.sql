insert into "user_credential" (
  "id",
  "user_id",
  "name",
  "provider",
  "auth_type",
  "api_key",
  "oauth_access",
  "oauth_refresh",
  "oauth_expires",
  "oauth_account_id",
  "created_at",
  "updated_at"
)
values (
  :id,
  :user_id,
  :name,
  :provider,
  'oauth',
  '',
  :oauth_access,
  :oauth_refresh,
  :oauth_expires,
  :oauth_account_id,
  :created_at,
  :updated_at
)
returning "id", "user_id", "name", "provider", "auth_type", "api_key", "oauth_account_id", "created_at", "updated_at"
