select id, name, email, image
from "user"
where id in (select value from json_each(:ids::json))
