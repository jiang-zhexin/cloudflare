insert into "oauth_device_pending_flow" (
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
)
values (
  :id,
  :user_id,
  :provider,
  :device_code,
  :user_code,
  :verification_uri,
  :interval_seconds,
  :next_poll_at,
  :meta_json::nullable(text),
  :expires_at,
  :created_at
)
