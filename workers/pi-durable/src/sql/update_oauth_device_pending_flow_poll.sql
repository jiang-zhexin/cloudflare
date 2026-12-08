update "oauth_device_pending_flow"
set
  "interval_seconds" = :interval_seconds,
  "next_poll_at" = :next_poll_at
where "id" = :id
  and "user_id" = :user_id
