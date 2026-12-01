insert into "project_member" ("project_id", "user_id", "role", "joined_at")
values (:project_id, :user_id, :role, :joined_at)
on conflict ("project_id", "user_id") do nothing
