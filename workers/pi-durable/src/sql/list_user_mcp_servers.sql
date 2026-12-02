select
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
from "user_mcp_server"
where "user_id" = :user_id
order by "slug" asc, "created_at" asc
