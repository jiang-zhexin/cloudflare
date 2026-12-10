insert into disk_blocks (blk, data)
values (:blk, :data)
on conflict (blk) do update set data = excluded.data
