create table disk_meta (
  id integer primary key check (id = 1),
  identity text not null,
  uid text not null,
  gen integer not null default 0,
  initialized integer not null default 0 check (initialized in (0, 1))
) strict;

create table disk_chunks (
  chunk_id integer primary key,
  present_lo integer not null,
  present_hi integer not null,
  zero_lo integer not null,
  zero_hi integer not null,
  data blob not null
) strict;
