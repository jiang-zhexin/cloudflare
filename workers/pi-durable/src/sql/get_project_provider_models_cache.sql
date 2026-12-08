select
  uc."id" as "credential_id",
  uc."cached_models_json",
  uc."models_synced_at"
from "project_credential" pc
join "user_credential" uc on uc."id" = pc."credential_id"
where pc."project_id" = :project_id
  and pc."provider" = :provider
