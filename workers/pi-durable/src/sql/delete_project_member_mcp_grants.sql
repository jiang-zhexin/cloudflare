delete from "project_mcp_grant"
where "project_id" = :project_id
  and "granted_by" = :user_id
