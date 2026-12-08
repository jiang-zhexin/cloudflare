with input as (
  select
    :name::nullable(text) as "name",
    :api_key::nullable(text) as "api_key"
)
update "user_credential"
set
  "name" = coalesce((select "name" from input), "name"),
  "api_key" = coalesce((select "api_key" from input), "api_key"),
  "cached_models_json" = case when (select "api_key" from input) is not null then null else "cached_models_json" end,
  "models_synced_at" = case when (select "api_key" from input) is not null then null else "models_synced_at" end,
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
returning "id", "user_id", "name", "provider", "auth_type", "api_key", "oauth_account_id", "created_at", "updated_at"
