delete from "mcp_oauth_pending_flow"
where "expires_at" <= :now
