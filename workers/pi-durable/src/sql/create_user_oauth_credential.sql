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
  "oauth_client_id",
  "oauth_host_id",
  "oauth_account_id",
  "oauth_meta_json",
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
  :oauth_client_id::nullable(text),
  :oauth_host_id::nullable(text),
  :oauth_account_id::nullable(text),
  :oauth_meta_json::nullable(text),
  :created_at,
  :updated_at
)
returning "id", "user_id", "name", "provider", "auth_type", "api_key", "oauth_account_id", "created_at", "updated_at"
