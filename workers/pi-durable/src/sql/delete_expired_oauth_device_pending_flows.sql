delete from "oauth_device_pending_flow"
where "user_id" = :user_id
  and "expires_at" <= :now
