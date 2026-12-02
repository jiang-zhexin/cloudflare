delete from "oauth_pending_flow"
where "state" = :state
  and "user_id" = :user_id
  and "provider" = :provider
returning
  "state",
  "user_id",
  "provider",
  "credential_id",
  "host_id",
  "code_verifier",
  "nonce",
  "redirect_uri",
  "expires_at"
