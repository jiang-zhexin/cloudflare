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
create index "project_member_user_id_idx" on "project_member" ("user_id");
