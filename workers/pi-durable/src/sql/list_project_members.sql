select "user_id", "role", "joined_at"
from "project_member"
where "project_id" = :project_id
order by case when "role" = 'owner' then 0 else 1 end, "joined_at" asc
