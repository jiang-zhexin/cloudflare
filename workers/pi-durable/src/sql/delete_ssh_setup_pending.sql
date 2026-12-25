delete from "ssh_setup_pending"
where "id" = :id
  and "user_id" = :user_id
