insert into "user_credential" ("id", "user_id", "name", "provider", "auth_type", "api_key", "created_at", "updated_at")
values (:id, :user_id, :name, :provider, 'api_key', :api_key, :created_at, :updated_at)
returning "id", "user_id", "name", "provider", "auth_type", "api_key", "oauth_account_id", "created_at", "updated_at"
