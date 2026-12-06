delete from "user_env_host"
where "id" = :id
  and "user_id" = :user_id
returning "id"
