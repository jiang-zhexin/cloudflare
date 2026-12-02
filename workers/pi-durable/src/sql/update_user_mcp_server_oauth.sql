update "user_mcp_server"
set
  "oauth_state_json" = :oauth_state_json::nullable(text),
  "last_error" = null,
  "updated_at" = :updated_at
where "id" = :id
