delete from "user_credential"
where "id" = :id
  and "user_id" = :user_id
returning "id"
