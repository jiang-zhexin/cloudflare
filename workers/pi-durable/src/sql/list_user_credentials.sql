select "id", "user_id", "name", "provider", "auth_type", "api_key", "oauth_account_id", "created_at", "updated_at"
from "user_credential"
where "user_id" = :user_id
order by "updated_at" desc
