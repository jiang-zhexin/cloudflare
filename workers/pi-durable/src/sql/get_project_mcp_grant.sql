select
  "id",
  "project_id",
  "mcp_server_id",
  "alias",
  "granted_by",
  "granted_by_name",
  "created_at"
from "project_mcp_grant"
where "id" = :id
  and "project_id" = :project_id
