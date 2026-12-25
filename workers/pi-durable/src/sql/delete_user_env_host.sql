delete from "user_env_host"
where "id" = :id
  and "user_id" = :user_id
  and (
    :refresh_token_hash::nullable(text) is null
    or "refresh_token_hash" = :refresh_token_hash::nullable(text)
  )
returning "id", "kind"
