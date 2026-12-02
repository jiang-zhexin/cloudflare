update "user_mcp_server"
set
  "oauth_state_json" = null,
  "cached_tools_json" = null,
  "tools_synced_at" = null,
  "last_error" = null,
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
