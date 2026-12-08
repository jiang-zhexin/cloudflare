update "user_credential"
set
  "cached_models_json" = :cached_models_json::nullable(text),
  "models_synced_at" = :models_synced_at::nullable(integer),
  "updated_at" = :updated_at
where "id" = :id
