select
  g."id",
  g."project_id",
  g."mcp_server_id",
  g."alias",
  g."granted_by",
  g."granted_by_name",
  g."created_at",
  s."name" as "server_name",
  s."user_id" as "owner_id",
  s."config_json",
  s."oauth_state_json",
  s."auth_required",
  s."cached_tools_json",
  s."cached_instructions",
  s."tools_synced_at",
  s."last_error"
from "project_mcp_grant" g
join "user_mcp_server" s on s."id" = g."mcp_server_id"
where g."project_id" = :project_id
order by g."alias" asc
