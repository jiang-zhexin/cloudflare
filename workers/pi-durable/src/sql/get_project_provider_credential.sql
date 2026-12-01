select uc."api_key"
from "project_credential" pc
join "user_credential" uc on uc."id" = pc."credential_id"
where pc."project_id" = :project_id
  and pc."provider" = :provider
