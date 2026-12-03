-- loses data: user_mcp_server.auth_type
-- loses data: user_mcp_server.custom_headers_json
-- loses data: user_mcp_server.url
-- "config_json" is not null with no default, so the copy fails on a table that has rows: give it a default, or add it nullable, fill it, then make it not null
create table new_user_mcp_server (
  "id" text not null primary key,
  "user_id" text not null,
  "slug" text not null,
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
  unique ("user_id", "slug")
);
create table new_mcp_oauth_pending_flow (
  "state" text not null primary key,
  "user_id" text not null,
  "mcp_server_id" text not null references new_user_mcp_server ("id") on delete cascade,
  "redirect_url" text not null,
  "authorization_url" text not null,
  "authorization_redirect_url" text not null,
  "scope" text,
  "expires_at" integer not null,
  "created_at" integer not null
);
create table new_project_mcp_grant (
  "id" text not null primary key,
  "project_id" text not null references "project" ("id") on delete cascade,
  "mcp_server_id" text not null references new_user_mcp_server ("id") on delete cascade,
  "alias" text not null,
  "granted_by" text not null,
  "granted_by_name" text not null,
  "created_at" integer not null,
  unique ("project_id", "mcp_server_id"),
  unique ("project_id", "alias")
);
insert into new_user_mcp_server (
  rowid, "id", "user_id", "slug", "config_json", "oauth_state_json", "auth_required", "cached_tools_json", "tools_synced_at", "last_error", "created_at", "updated_at"
)
select
  rowid,
  "id",
  "user_id",
  "slug",
  case
    when "auth_type" = 'headers' and "custom_headers_json" is not null and json_valid("custom_headers_json")
      then json_object('url', "url", 'headers', json("custom_headers_json"))
    else json_object('url', "url")
  end,
  "oauth_state_json",
  case
    when "auth_type" = 'oauth' and "oauth_state_json" is null then 1
    else 0
  end,
  "cached_tools_json",
  "tools_synced_at",
  "last_error",
  "created_at",
  "updated_at"
from user_mcp_server;
insert into new_mcp_oauth_pending_flow (rowid, "state", "user_id", "mcp_server_id", "redirect_url", "authorization_url", "authorization_redirect_url", "scope", "expires_at", "created_at") select rowid, "state", "user_id", "mcp_server_id", "redirect_url", "authorization_url", "authorization_redirect_url", "scope", "expires_at", "created_at" from mcp_oauth_pending_flow;
insert into new_project_mcp_grant (rowid, "id", "project_id", "mcp_server_id", "alias", "granted_by", "granted_by_name", "created_at") select rowid, "id", "project_id", "mcp_server_id", "alias", "granted_by", "granted_by_name", "created_at" from project_mcp_grant;
drop table project_mcp_grant;
drop table mcp_oauth_pending_flow;
drop table user_mcp_server;
alter table new_user_mcp_server rename to user_mcp_server;
alter table new_mcp_oauth_pending_flow rename to mcp_oauth_pending_flow;
alter table new_project_mcp_grant rename to project_mcp_grant;
create index "user_mcp_server_user_id_idx" on "user_mcp_server" ("user_id");
create index "mcp_oauth_pending_flow_user_id_idx" on "mcp_oauth_pending_flow" ("user_id");
create index "project_mcp_grant_project_id_idx" on "project_mcp_grant" ("project_id");
create index "project_mcp_grant_mcp_server_id_idx" on "project_mcp_grant" ("mcp_server_id");
alter table user_mcp_server rename column "slug" to "name";
