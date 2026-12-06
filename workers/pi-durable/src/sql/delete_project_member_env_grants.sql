delete from "project_env_grant"
where "project_id" = :project_id
  and "granted_by" = :user_id
returning "id", "host_id"
