insert into "mcp_oauth_pending_flow" (
  "state",
  "user_id",
  "mcp_server_id",
  "redirect_url",
  "authorization_url",
  "authorization_redirect_url",
  "scope",
  "expires_at",
  "created_at"
)
values (
  :state,
  :user_id,
  :mcp_server_id,
  :redirect_url,
  :authorization_url,
  :authorization_redirect_url,
  :scope::nullable(text),
  :expires_at,
  :created_at
)
