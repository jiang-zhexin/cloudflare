update "user_credential"
set
  "oauth_access" = :oauth_access,
  "oauth_refresh" = :oauth_refresh,
  "oauth_expires" = :oauth_expires,
  "oauth_account_id" = :oauth_account_id,
  "updated_at" = :updated_at
where "id" = :id
  and "auth_type" = 'oauth'
returning "id", "provider", "auth_type", "oauth_access", "oauth_refresh", "oauth_expires", "oauth_account_id"
