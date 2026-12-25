alter table ssh_setup_pending add column "transport" text not null default 'tcp' check ("transport" in ('tcp', 'cloudflare-tunnel'));
alter table ssh_setup_pending add column "access_client_id" text;
alter table ssh_setup_pending add column "access_client_secret" text;
alter table user_env_ssh_host add column "transport" text not null default 'tcp' check ("transport" in ('tcp', 'cloudflare-tunnel'));
alter table user_env_ssh_host add column "access_client_id" text;
alter table user_env_ssh_host add column "access_client_secret" text;
