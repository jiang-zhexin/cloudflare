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
alter table user_credential add column "oauth_client_id" text;
alter table user_credential add column "oauth_host_id" text;
create index "oauth_pending_flow_user_id_idx" on "oauth_pending_flow" ("user_id");
delete from "project_credential" where "provider" = 'openai-codex';
delete from "user_credential" where "provider" = 'openai-codex';
