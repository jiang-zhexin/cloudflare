create index "env_enrollment_code_expires_at_idx" on "env_enrollment_code" ("expires_at");
create index "mcp_oauth_pending_flow_expires_at_idx" on "mcp_oauth_pending_flow" ("expires_at");
create index "mcp_oauth_pending_flow_mcp_server_id_idx" on "mcp_oauth_pending_flow" ("mcp_server_id");
