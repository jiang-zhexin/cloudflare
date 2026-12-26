update "user_mcp_server"
set
  "cached_tools_json" = coalesce(:cached_tools_json::nullable(text), "cached_tools_json"),
  "cached_instructions" = case
    when :has_instructions::integer = 1 then :cached_instructions::nullable(text)
    else "cached_instructions"
  end,
  "tools_synced_at" = coalesce(:tools_synced_at::nullable(integer), "tools_synced_at"),
  "auth_required" = :auth_required,
  "last_error" = :last_error::nullable(text),
  "updated_at" = :updated_at
where "id" = :id
  and "config_json" = :config_json
  and "tools_synced_at" is :previous_sync::nullable(integer)
  -- Workbench sync has no grant; a live session must still have the one it opened with.
  and (:grant_id::nullable(text) is null or exists (
    select 1 from "project_mcp_grant" g
    where g."id" = :grant_id::nullable(text) and g."mcp_server_id" = "user_mcp_server"."id"
  ))
returning
  "id",
  "auth_required",
  "cached_tools_json",
  "cached_instructions",
  "tools_synced_at",
  "last_error",
  "updated_at"
