create table disk_chunks (
  chunk_id integer primary key,
  present_lo integer not null,
  present_hi integer not null,
  zero_lo integer not null,
  zero_hi integer not null,
  data blob not null
) strict;

insert into disk_chunks (chunk_id, present_lo, present_hi, zero_lo, zero_hi, data)
select
  blk >> 6 as chunk_id,
  sum(case when (blk & 63) < 32 then (1 << (blk & 63)) else 0 end) as present_lo,
  sum(case when (blk & 63) >= 32 then (1 << ((blk & 63) - 32)) else 0 end) as present_hi,
  sum(case when length(data) = 0 and (blk & 63) < 32 then (1 << (blk & 63)) else 0 end) as zero_lo,
  sum(case when length(data) = 0 and (blk & 63) >= 32 then (1 << ((blk & 63) - 32)) else 0 end) as zero_hi,
  coalesce(
    unhex(group_concat(hex(data), '' order by blk)),
    x''
  ) as data
from disk_blocks
group by blk >> 6;

drop table disk_blocks;
