update "user_mcp_server"
set
  "cached_tools_json" = coalesce(:cached_tools_json::nullable(text), "cached_tools_json"),
  "tools_synced_at" = coalesce(:tools_synced_at::nullable(integer), "tools_synced_at"),
  "last_error" = :last_error::nullable(text),
  "updated_at" = :updated_at
where "id" = :id
returning
  "id",
  "cached_tools_json",
  "tools_synced_at",
  "last_error",
  "updated_at"
