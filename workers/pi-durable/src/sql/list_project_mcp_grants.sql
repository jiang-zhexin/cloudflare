select
  g."id",
  g."project_id",
  g."mcp_server_id",
  g."alias",
  g."granted_by",
  g."granted_by_name",
  g."created_at",
  s."slug" as "server_slug",
  s."url",
  s."auth_type",
  s."oauth_state_json",
  s."cached_tools_json",
  s."tools_synced_at",
  s."last_error"
from "project_mcp_grant" g
join "user_mcp_server" s on s."id" = g."mcp_server_id"
where g."project_id" = :project_id
order by g."alias" asc
