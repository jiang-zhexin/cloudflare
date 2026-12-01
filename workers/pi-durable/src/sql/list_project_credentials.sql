select
  pc."provider",
  pc."credential_id",
  uc."name" as "credential_name",
  uc."api_key",
  pc."granted_by",
  pc."created_at"
from "project_credential" pc
join "user_credential" uc on uc."id" = pc."credential_id"
where pc."project_id" = :project_id
order by pc."provider" asc
