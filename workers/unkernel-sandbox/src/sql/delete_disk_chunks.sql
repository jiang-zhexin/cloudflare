delete from disk_chunks
where chunk_id in (
  select value
  from json_each(:chunkIds::json('{"type":"array","items":{"type":"integer"}}'))
)
