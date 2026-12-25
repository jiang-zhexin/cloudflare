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
  "created_at" integer not null
);
create table new_user_env_host (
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
create table new_project_env_grant (
  "id" text not null primary key,
  "project_id" text not null references "project" ("id") on delete cascade,
  "host_id" text not null references new_user_env_host ("id") on delete cascade,
  "alias" text not null,
  "default_cwd" text not null default '',
  "granted_by" text not null,
  "granted_by_name" text not null,
  "created_at" integer not null,
  unique ("project_id", "alias")
);
create unique index new_user_env_host_refresh_token_hash_idx on new_user_env_host ("refresh_token_hash");
insert into new_user_env_host (rowid, "id", "user_id", "name", "access_token_hash", "access_expires_at", "refresh_token_hash", "os", "arch", "hostname", "last_connected_at", "created_at", "updated_at") select rowid, "id", "user_id", "name", "access_token_hash", "access_expires_at", "refresh_token_hash", "os", "arch", "hostname", "last_connected_at", "created_at", "updated_at" from user_env_host;
insert into new_project_env_grant (rowid, "id", "project_id", "host_id", "alias", "default_cwd", "granted_by", "granted_by_name", "created_at") select rowid, "id", "project_id", "host_id", "alias", "default_cwd", "granted_by", "granted_by_name", "created_at" from project_env_grant;
drop table project_env_grant;
drop table user_env_host;
alter table new_user_env_host rename to user_env_host;
alter table new_project_env_grant rename to project_env_grant;
drop index new_user_env_host_refresh_token_hash_idx;
create index "user_env_host_user_id_idx" on "user_env_host" ("user_id");
create unique index "user_env_host_refresh_token_hash_idx" on "user_env_host" ("refresh_token_hash");
create index "project_env_grant_project_id_idx" on "project_env_grant" ("project_id");
create index "project_env_grant_host_id_idx" on "project_env_grant" ("host_id");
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
  "updated_at" integer not null
);
create index "ssh_setup_pending_expires_at_idx" on "ssh_setup_pending" ("expires_at");
create index "ssh_setup_pending_user_id_idx" on "ssh_setup_pending" ("user_id");
