select
  "id",
  "user_id",
  "provider",
  "device_code",
  "user_code",
  "verification_uri",
  "interval_seconds",
  "next_poll_at",
  "meta_json",
  "expires_at",
  "created_at"
from "oauth_device_pending_flow"
where "id" = :id
  and "user_id" = :user_id
