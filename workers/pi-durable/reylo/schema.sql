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
  "oauth_meta_json" text,
  "cached_models_json" text,
  "models_synced_at" integer,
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

create table "oauth_device_pending_flow" (
  "id" text not null primary key,
  "user_id" text not null,
  "provider" text not null,
  "device_code" text not null,
  "user_code" text not null,
  "verification_uri" text not null,
  "interval_seconds" integer not null,
  "next_poll_at" integer not null,
  "meta_json" text,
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
  "name" text not null,
  "config_json" text not null,
  "oauth_state_json" text,
  "oauth_challenge_json" text,
  "auth_required" integer not null default 0,
  "cached_tools_json" text,
  "cached_instructions" text,
  "tools_synced_at" integer,
  "last_error" text,
  "created_at" integer not null,
  "updated_at" integer not null,
  unique ("user_id", "name")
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

create table "user_env_host" (
  "id" text not null primary key,
  "user_id" text not null,
  "name" text not null,
  "kind" text not null default 'agent' check ("kind" in ('agent', 'ssh')),
  "access_token_hash" text,
  "access_expires_at" integer,
  "refresh_token_hash" text,
  "os" text,
  "arch" text,
  "hostname" text,
  "last_connected_at" integer,
  "created_at" integer not null,
  "updated_at" integer not null
);

create table "user_env_ssh_host" (
  "host_id" text not null primary key references "user_env_host" ("id") on delete cascade,
  "ssh_host" text not null,
  "ssh_port" integer not null default 22,
  "ssh_username" text not null,
  "host_key_algorithm" text not null,
  "host_key_fingerprint" text not null,
  "host_key_public" text not null,
  "auth_mode" text not null check ("auth_mode" in ('managed', 'imported')),
  "key_algorithm" text not null,
  "public_key" text not null,
  "public_key_fingerprint" text not null,
  "private_key" text not null,
  "updated_at" integer not null,
  "transport" text not null default 'tcp' check ("transport" in ('tcp', 'cloudflare-tunnel')),
  "access_client_id" text,
  "access_client_secret" text
);

create table "ssh_setup_pending" (
  "id" text not null primary key,
  "user_id" text not null,
  "target_host_id" text,
  "ssh_host" text not null,
  "ssh_port" integer not null,
  "ssh_username" text not null,
  "host_key_algorithm" text not null,
  "host_key_fingerprint" text not null,
  "host_key_public" text not null,
  "key_algorithm" text not null,
  "public_key" text not null,
  "public_key_fingerprint" text not null,
  "private_key" text not null,
  "expires_at" integer not null,
  "created_at" integer not null,
  "transport" text not null default 'tcp' check ("transport" in ('tcp', 'cloudflare-tunnel')),
  "access_client_id" text,
  "access_client_secret" text
);

create table "env_enrollment_code" (
  "code_hash" text not null primary key,
  "user_id" text not null,
  "target_host_id" text,
  "default_name" text,
  "expires_at" integer not null,
  "created_at" integer not null
);

create table "project_env_grant" (
  "id" text not null primary key,
  "project_id" text not null references "project" ("id") on delete cascade,
  "host_id" text not null references "user_env_host" ("id") on delete cascade,
  "alias" text not null,
  "default_cwd" text not null default '',
  "granted_by" text not null,
  "granted_by_name" text not null,
  "created_at" integer not null,
  unique ("project_id", "alias")
);

create index "project_member_user_id_idx" on "project_member" ("user_id");
create index "user_credential_user_id_idx" on "user_credential" ("user_id");
create index "oauth_pending_flow_user_id_idx" on "oauth_pending_flow" ("user_id");
create index "oauth_device_pending_flow_user_id_idx" on "oauth_device_pending_flow" ("user_id");
create index "project_credential_credential_id_idx" on "project_credential" ("credential_id");
create index "user_mcp_server_user_id_idx" on "user_mcp_server" ("user_id");
create index "mcp_oauth_pending_flow_user_id_idx" on "mcp_oauth_pending_flow" ("user_id");
create index "mcp_oauth_pending_flow_mcp_server_id_idx" on "mcp_oauth_pending_flow" ("mcp_server_id");
create index "mcp_oauth_pending_flow_expires_at_idx" on "mcp_oauth_pending_flow" ("expires_at");
create index "project_mcp_grant_project_id_idx" on "project_mcp_grant" ("project_id");
create index "project_mcp_grant_mcp_server_id_idx" on "project_mcp_grant" ("mcp_server_id");
create index "user_env_host_user_id_idx" on "user_env_host" ("user_id");
create unique index "user_env_host_refresh_token_hash_idx" on "user_env_host" ("refresh_token_hash");
create index "env_enrollment_code_user_id_idx" on "env_enrollment_code" ("user_id");
create index "env_enrollment_code_expires_at_idx" on "env_enrollment_code" ("expires_at");
create index "project_env_grant_project_id_idx" on "project_env_grant" ("project_id");
create index "project_env_grant_host_id_idx" on "project_env_grant" ("host_id");
create index "ssh_setup_pending_user_id_idx" on "ssh_setup_pending" ("user_id");
create index "ssh_setup_pending_expires_at_idx" on "ssh_setup_pending" ("expires_at");
