update "user_env_ssh_host"
set
  "transport" = :transport,
  "access_client_id" = :access_client_id,
  "access_client_secret" = :access_client_secret,
  "ssh_host" = :ssh_host,
  "ssh_port" = :ssh_port,
  "ssh_username" = :ssh_username,
  "host_key_algorithm" = :host_key_algorithm,
  "host_key_fingerprint" = :host_key_fingerprint,
  "host_key_public" = :host_key_public,
  "auth_mode" = :auth_mode,
  "key_algorithm" = :key_algorithm,
  "public_key" = :public_key,
  "public_key_fingerprint" = :public_key_fingerprint,
  "private_key" = :private_key,
  "updated_at" = :updated_at
where "host_id" = :host_id
