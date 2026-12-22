delete from "user_env_host"
where "id" = :id
  and "user_id" = :user_id
  and "refresh_token_hash" = coalesce(:refresh_token_hash::nullable(text), "refresh_token_hash")
returning "id"
