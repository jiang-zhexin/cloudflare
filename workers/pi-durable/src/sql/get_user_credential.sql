select "id", "user_id", "name", "provider", "auth_type", "api_key",
       "oauth_access", "oauth_refresh", "oauth_expires", "oauth_meta_json",
       "oauth_client_id", "oauth_host_id", "oauth_account_id", "created_at", "updated_at"
from "user_credential"
where "id" = :id
  and "user_id" = :user_id
