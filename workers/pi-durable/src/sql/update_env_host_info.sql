update "user_env_host"
set
  "os" = :os,
  "arch" = :arch,
  "hostname" = :hostname,
  "updated_at" = :updated_at
where "id" = :id
