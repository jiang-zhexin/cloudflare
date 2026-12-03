update "user_mcp_server"
set
  "name" = :name,
  "config_json" = :config_json,
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
returning
  "id",
  "user_id",
  "name",
  "config_json",
  "oauth_state_json",
  "oauth_challenge_json",
  "auth_required",
  "cached_tools_json",
  "cached_instructions",
  "tools_synced_at",
  "last_error",
  "created_at",
  "updated_at"
