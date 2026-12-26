update "user_mcp_server"
set
  "name" = :name,
  "config_json" = :config_json,
  "cached_tools_json" = case when :reset_catalog::integer then null else "cached_tools_json" end,
  "cached_instructions" = case when :reset_catalog::integer then null else "cached_instructions" end,
  "tools_synced_at" = case when :reset_catalog::integer then null else "tools_synced_at" end,
  "auth_required" = case when :reset_catalog::integer then 0 else "auth_required" end,
  "last_error" = case when :reset_catalog::integer then null else "last_error" end,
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
