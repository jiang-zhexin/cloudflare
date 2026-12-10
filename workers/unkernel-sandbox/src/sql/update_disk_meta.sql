update disk_meta
set
  initialized = 1,
  gen = coalesce(:gen::nullable(integer), gen)
where id = 1
