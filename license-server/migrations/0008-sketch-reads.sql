-- 그린 도면 사진 읽기 (2026-12-05): PC마다 하루에 몇 번 읽었는지 세고 사용료를 본다. 사진은 남기지 않는다.
CREATE TABLE IF NOT EXISTS sketch_reads (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  status TEXT NOT NULL,
  seconds INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER
);
CREATE INDEX IF NOT EXISTS sketch_reads_activation_time ON sketch_reads(activation_id, requested_at);
CREATE INDEX IF NOT EXISTS sketch_reads_time ON sketch_reads(requested_at);
