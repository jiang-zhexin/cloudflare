update "project"
set "name" = :name, "updated_at" = :updated_at
where "id" = :id
returning "id", "name", "owner_id", "created_at", "updated_at"
