create table "project" (
  "id" text not null primary key,
  "name" text not null,
  "owner_id" text not null,
  "created_at" integer not null,
  "updated_at" integer not null
);

create table "project_member" (
  "project_id" text not null references "project" ("id") on delete cascade,
  "user_id" text not null,
  "role" text not null check ("role" in ('owner', 'member')),
  "joined_at" integer not null,
  primary key ("project_id", "user_id")
);

create table "user_credential" (
  "id" text not null primary key,
  "user_id" text not null,
  "name" text not null,
  "provider" text not null,
  "auth_type" text not null default 'api_key' check ("auth_type" in ('api_key', 'oauth')),
  "api_key" text not null,
  "oauth_access" text,
  "oauth_refresh" text,
  "oauth_expires" integer,
  "oauth_client_id" text,
  "oauth_host_id" text,
  "oauth_account_id" text,
  "created_at" integer not null,
  "updated_at" integer not null
);

create table "oauth_pending_flow" (
  "state" text not null primary key,
  "user_id" text not null,
  "provider" text not null,
  "credential_id" text,
  "host_id" text not null,
  "code_verifier" text not null,
  "nonce" text not null,
  "redirect_uri" text not null,
  "expires_at" integer not null,
  "created_at" integer not null
);

create table "project_credential" (
  "project_id" text not null references "project" ("id") on delete cascade,
  "provider" text not null,
  "credential_id" text not null references "user_credential" ("id") on delete cascade,
  "granted_by" text not null,
  "created_at" integer not null,
  primary key ("project_id", "provider")
);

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

create index "project_member_user_id_idx" on "project_member" ("user_id");
create index "user_credential_user_id_idx" on "user_credential" ("user_id");
create index "oauth_pending_flow_user_id_idx" on "oauth_pending_flow" ("user_id");
create index "project_credential_credential_id_idx" on "project_credential" ("credential_id");
create index "user_mcp_server_user_id_idx" on "user_mcp_server" ("user_id");
create index "mcp_oauth_pending_flow_user_id_idx" on "mcp_oauth_pending_flow" ("user_id");
create index "project_mcp_grant_project_id_idx" on "project_mcp_grant" ("project_id");
create index "project_mcp_grant_mcp_server_id_idx" on "project_mcp_grant" ("mcp_server_id");
