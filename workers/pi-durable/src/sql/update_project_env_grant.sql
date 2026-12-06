update "project_env_grant"
set
  "alias" = :alias,
  "default_cwd" = :default_cwd
where "id" = :id
  and "project_id" = :project_id
returning
  "id",
  "project_id",
  "host_id",
  "alias",
  "default_cwd",
  "granted_by",
  "granted_by_name",
  "created_at"
