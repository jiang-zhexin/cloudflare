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
alter table user_credential add column "oauth_meta_json" text;
create index "oauth_device_pending_flow_user_id_idx" on "oauth_device_pending_flow" ("user_id");
