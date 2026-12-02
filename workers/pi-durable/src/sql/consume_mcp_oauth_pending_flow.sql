delete from "mcp_oauth_pending_flow"
where "state" = :state
  and "user_id" = :user_id
returning
  "state",
  "user_id",
  "mcp_server_id",
  "redirect_url",
  "authorization_url",
  "authorization_redirect_url",
  "scope",
  "expires_at"
