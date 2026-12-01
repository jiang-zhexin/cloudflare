create table "user_credential" (
  "id" text not null primary key,
  "user_id" text not null,
  "name" text not null,
  "provider" text not null,
  "api_key" text not null,
  "created_at" integer not null,
  "updated_at" integer not null
);
create table "project_credential" (
  "project_id" text not null references "project" ("id") on delete cascade,
  "provider" text not null,
  "credential_id" text not null references "user_credential" ("id") on delete cascade,
  "granted_by" text not null,
  "created_at" integer not null,
  primary key ("project_id", "provider")
);
create index "project_credential_credential_id_idx" on "project_credential" ("credential_id");
create index "user_credential_user_id_idx" on "user_credential" ("user_id");
