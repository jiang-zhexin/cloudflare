delete from "env_enrollment_code"
where "expires_at" <= :now
