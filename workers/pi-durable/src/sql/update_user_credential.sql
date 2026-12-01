update "user_credential"
set
  "name" = coalesce(:name::nullable(text), "name"),
  "api_key" = coalesce(:api_key::nullable(text), "api_key"),
  "updated_at" = :updated_at
where "id" = :id
  and "user_id" = :user_id
returning "id", "user_id", "name", "provider", "api_key", "created_at", "updated_at"
