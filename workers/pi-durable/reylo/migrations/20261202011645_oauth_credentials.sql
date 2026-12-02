alter table user_credential add column "auth_type" text not null default 'api_key' check ("auth_type" in ('api_key', 'oauth'));
alter table user_credential add column "oauth_access" text;
alter table user_credential add column "oauth_refresh" text;
alter table user_credential add column "oauth_expires" integer;
alter table user_credential add column "oauth_account_id" text;
