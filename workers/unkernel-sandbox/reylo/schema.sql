create table disk_meta (
  id integer primary key check (id = 1),
  identity text not null,
  uid text not null,
  gen integer not null default 0,
  initialized integer not null default 0 check (initialized in (0, 1))
) strict;

create table disk_blocks (
  blk integer primary key,
  data blob not null
) strict;
