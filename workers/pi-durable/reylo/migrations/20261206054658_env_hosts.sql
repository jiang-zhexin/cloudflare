create table "env_enrollment_code" (
  "code_hash" text not null primary key,
  "user_id" text not null,
  "target_host_id" text,
  "default_name" text,
  "expires_at" integer not null,
  "created_at" integer not null
);
create table "user_env_host" (
  "id" text not null primary key,
  "user_id" text not null,
  "name" text not null,
  "access_token_hash" text not null,
  "access_expires_at" integer not null,
  "refresh_token_hash" text not null,
  "os" text,
  "arch" text,
  "hostname" text,
  "last_connected_at" integer,
  "created_at" integer not null,
  "updated_at" integer not null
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
create index "env_enrollment_code_user_id_idx" on "env_enrollment_code" ("user_id");
create index "project_env_grant_host_id_idx" on "project_env_grant" ("host_id");
create index "project_env_grant_project_id_idx" on "project_env_grant" ("project_id");
create unique index "user_env_host_refresh_token_hash_idx" on "user_env_host" ("refresh_token_hash");
create index "user_env_host_user_id_idx" on "user_env_host" ("user_id");
