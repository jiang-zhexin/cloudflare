delete from "project_member"
where "project_id" = :project_id
  and "user_id" = :user_id
  and "role" != 'owner'
