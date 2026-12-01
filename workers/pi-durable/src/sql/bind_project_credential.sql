insert into "project_credential" ("project_id", "provider", "credential_id", "granted_by", "created_at")
values (:project_id, :provider, :credential_id, :granted_by, :created_at)
on conflict ("project_id", "provider") do update set
  "credential_id" = excluded."credential_id",
  "granted_by" = excluded."granted_by",
  "created_at" = excluded."created_at"
