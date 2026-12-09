update "user_credential"
set
  "oauth_access" = :oauth_access,
  "oauth_refresh" = :oauth_refresh,
  "oauth_expires" = :oauth_expires,
  "oauth_client_id" = coalesce(:oauth_client_id::nullable(text), "oauth_client_id"),
  "oauth_account_id" = coalesce(:oauth_account_id::nullable(text), "oauth_account_id"),
  "oauth_meta_json" = coalesce(:oauth_meta_json::nullable(text), "oauth_meta_json"),
  "updated_at" = :updated_at
where "id" = :id
  and "auth_type" = 'oauth'
  and "oauth_refresh" = :previous_refresh
  and "oauth_expires" = :previous_expires
returning "id", "provider", "auth_type", "oauth_access", "oauth_refresh", "oauth_expires", "oauth_client_id", "oauth_account_id", "oauth_meta_json"
