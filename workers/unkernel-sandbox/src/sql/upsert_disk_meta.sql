insert into disk_meta (id, identity, uid, gen, initialized)
values (1, :identity, :uid, 0, 0)
on conflict (id) do update set
  identity = excluded.identity,
  uid = excluded.uid,
  gen = 0,
  initialized = 0
