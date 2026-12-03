update "user_mcp_server"
set
  "oauth_state_json" = null,
  "oauth_challenge_json" = null,
  "auth_required" = 0,
  "cached_tools_json" = null,
  "cached_instructions" = null,
  "tools_synced_at" = null,
  "last_error" = null,
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
