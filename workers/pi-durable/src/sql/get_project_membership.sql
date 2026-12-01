select
  p.id,
  p.name,
  p.owner_id,
  p.created_at,
  p.updated_at,
  pm.role,
  pm.joined_at
from "project_member" pm
join "project" p on p.id = pm.project_id
where pm.project_id = :project_id
  and pm.user_id = :user_id
