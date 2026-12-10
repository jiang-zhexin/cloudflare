select chunk_id, present_lo, present_hi, zero_lo, zero_hi, data
from disk_chunks
where chunk_id in (
  select value
  from json_each(:chunkIds::json('{"type":"array","items":{"type":"integer"}}'))
)
