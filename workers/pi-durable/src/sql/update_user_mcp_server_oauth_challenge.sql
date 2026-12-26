update "user_mcp_server"
set
  "oauth_challenge_json" = :oauth_challenge_json::nullable(text),
  "updated_at" = :updated_at
where "id" = :id
  and "config_json" = :config_json
