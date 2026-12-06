delete from "project_env_grant"
where "id" = :id
  and "project_id" = :project_id
returning "id", "host_id"
