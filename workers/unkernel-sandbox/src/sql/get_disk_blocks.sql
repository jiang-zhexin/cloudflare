select blk, data
from disk_blocks
where blk in (
  select value
  from json_each(:blocks::json('{"type":"array","items":{"type":"integer"}}'))
)
