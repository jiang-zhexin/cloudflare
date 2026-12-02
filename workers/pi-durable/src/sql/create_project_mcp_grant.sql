insert into "project_mcp_grant" (
  "id",
  "project_id",
  "mcp_server_id",
  "alias",
  "granted_by",
  "granted_by_name",
  "created_at"
)
values (
  :id,
  :project_id,
  :mcp_server_id,
  :alias,
  :granted_by,
  :granted_by_name,
  :created_at
)
returning
  "id",
  "project_id",
  "mcp_server_id",
  "alias",
  "granted_by",
  "granted_by_name",
  "created_at"
