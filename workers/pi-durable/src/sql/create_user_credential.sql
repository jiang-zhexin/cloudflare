insert into "user_credential" ("id", "user_id", "name", "provider", "api_key", "created_at", "updated_at")
values (:id, :user_id, :name, :provider, :api_key, :created_at, :updated_at)
returning "id", "user_id", "name", "provider", "api_key", "created_at", "updated_at"
