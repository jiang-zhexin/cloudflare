select "oauth_host_id"
from "user_credential"
where "user_id" = :user_id
  and "provider" = :provider
  and "auth_type" = 'oauth'
  and "oauth_host_id" is not null
order by "created_at" asc
limit 1
