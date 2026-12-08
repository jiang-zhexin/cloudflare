select
  uc."id" as "credential_id",
  uc."auth_type",
  uc."api_key",
  uc."oauth_access",
  uc."oauth_refresh",
  uc."oauth_expires",
  uc."oauth_client_id",
  uc."oauth_account_id",
  uc."oauth_meta_json"
from "project_credential" pc
join "user_credential" uc on uc."id" = pc."credential_id"
where pc."project_id" = :project_id
  and pc."provider" = :provider
