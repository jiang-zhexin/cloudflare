select "id", "user_id", "name", "provider", "api_key", "created_at", "updated_at"
from "user_credential"
where "user_id" = :user_id
order by "updated_at" desc
