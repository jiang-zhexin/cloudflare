select
  "id",
  "user_id",
  "target_host_id",
  "transport",
  "access_client_id",
  "access_client_secret",
  "ssh_host",
  "ssh_port",
  "ssh_username",
  "host_key_algorithm",
  "host_key_fingerprint",
  "host_key_public",
  "key_algorithm",
  "public_key",
  "public_key_fingerprint",
  "private_key",
  "expires_at",
  "created_at"
from "ssh_setup_pending"
where "id" = :id
  and "user_id" = :user_id
