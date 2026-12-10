insert into disk_chunks (chunk_id, present_lo, present_hi, zero_lo, zero_hi, data)
values (:chunkId, :presentLo, :presentHi, :zeroLo, :zeroHi, :data)
on conflict (chunk_id) do update set
  present_lo = excluded.present_lo,
  present_hi = excluded.present_hi,
  zero_lo = excluded.zero_lo,
  zero_hi = excluded.zero_hi,
  data = excluded.data
