select id, name, email, image
from "user"
where lower(email) = lower(:email::text)
limit 1
