create table "user_mcp_server" (
  "id" text not null primary key,
  "user_id" text not null,
  "slug" text not null,
  "url" text not null,
  "auth_type" text not null default 'none' check ("auth_type" in ('none', 'headers', 'oauth')),
  "custom_headers_json" text,
  "oauth_state_json" text,
  "cached_tools_json" text,
  "tools_synced_at" integer,
  "last_error" text,
  "created_at" integer not null,
  "updated_at" integer not null,
  unique ("user_id", "slug")
);
create table "mcp_oauth_pending_flow" (
  "state" text not null primary key,
  "user_id" text not null,
  "mcp_server_id" text not null references "user_mcp_server" ("id") on delete cascade,
  "redirect_url" text not null,
  "authorization_url" text not null,
  "authorization_redirect_url" text not null,
  "scope" text,
  "expires_at" integer not null,
  "created_at" integer not null
);
create table "project_mcp_grant" (
  "id" text not null primary key,
  "project_id" text not null references "project" ("id") on delete cascade,
  "mcp_server_id" text not null references "user_mcp_server" ("id") on delete cascade,
  "alias" text not null,
  "granted_by" text not null,
  "granted_by_name" text not null,
  "created_at" integer not null,
  unique ("project_id", "mcp_server_id"),
  unique ("project_id", "alias")
);
create index "mcp_oauth_pending_flow_user_id_idx" on "mcp_oauth_pending_flow" ("user_id");
create index "project_mcp_grant_mcp_server_id_idx" on "project_mcp_grant" ("mcp_server_id");
create index "project_mcp_grant_project_id_idx" on "project_mcp_grant" ("project_id");
create index "user_mcp_server_user_id_idx" on "user_mcp_server" ("user_id");
