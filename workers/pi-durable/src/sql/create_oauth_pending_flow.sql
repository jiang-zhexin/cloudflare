insert into "oauth_pending_flow" (
  "state",
  "user_id",
  "provider",
  "credential_id",
  "host_id",
  "code_verifier",
  "nonce",
  "redirect_uri",
  "expires_at",
  "created_at"
)
values (
  :state,
  :user_id,
  :provider,
  :credential_id,
  :host_id,
  :code_verifier,
  :nonce,
  :redirect_uri,
  :expires_at,
  :created_at
)
