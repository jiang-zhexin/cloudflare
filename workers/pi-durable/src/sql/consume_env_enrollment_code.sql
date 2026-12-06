delete from "env_enrollment_code"
where "code_hash" = :code_hash
  and "expires_at" > :now
returning
  "code_hash",
  "user_id",
  "target_host_id",
  "default_name",
  "expires_at",
  "created_at"
