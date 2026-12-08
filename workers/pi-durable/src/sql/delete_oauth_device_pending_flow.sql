delete from "oauth_device_pending_flow"
where "id" = :id
  and "user_id" = :user_id
