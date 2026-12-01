insert into "project" ("id", "name", "owner_id", "created_at", "updated_at")
values (:id, :name, :owner_id, :created_at, :updated_at)
returning "id", "name", "owner_id", "created_at", "updated_at"
