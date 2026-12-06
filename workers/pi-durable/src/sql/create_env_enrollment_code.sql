insert into "env_enrollment_code" (
  "code_hash",
  "user_id",
  "target_host_id",
  "default_name",
  "expires_at",
  "created_at"
)
values (
  :code_hash,
  :user_id,
  :target_host_id,
  :default_name,
  :expires_at,
  :created_at
)
