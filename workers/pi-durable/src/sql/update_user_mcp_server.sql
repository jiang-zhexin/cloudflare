update "user_mcp_server"
set
  "slug" = :slug,
  "url" = :url,
  "auth_type" = :auth_type,
  "custom_headers_json" = :custom_headers_json::nullable(text),
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
returning
  "id",
  "user_id",
  "slug",
  "url",
  "auth_type",
  "custom_headers_json",
  "oauth_state_json",
  "cached_tools_json",
  "tools_synced_at",
  "last_error",
  "created_at",
  "updated_at"
