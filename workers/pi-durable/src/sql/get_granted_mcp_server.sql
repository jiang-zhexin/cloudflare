select s."config_json", s."auth_required", s."tools_synced_at", s."oauth_state_json"
from "project_mcp_grant" g
join "user_mcp_server" s on s."id" = g."mcp_server_id"
where g."project_id" = :project_id
  and g."id" = :grant_id
  and s."id" = :server_id
  and s."user_id" = :owner_id
  and g."alias" = :alias
limit 1
