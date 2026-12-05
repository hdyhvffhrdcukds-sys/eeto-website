-- 그린 도면 사장님 PC 확인 (2026-12-05 사장님 지시: API 키 대신 사장님 Max 요금제로, 사장님 할 일은 최소로).
-- 고객 PC가 보낸 사진은 확인이 끝날 때까지만 조각으로 두고, 답을 받으면 지운다. 7일이 지난 작업은 모두 지운다.
CREATE TABLE IF NOT EXISTS sketch_jobs (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  status TEXT NOT NULL,            -- waiting, reading, done, failed
  claimed_at TEXT,
  answered_at TEXT,
  delivered_at TEXT,
  reading TEXT,
  message TEXT
);
CREATE INDEX IF NOT EXISTS sketch_jobs_status ON sketch_jobs(status, requested_at);
CREATE TABLE IF NOT EXISTS sketch_job_chunks (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (job_id, seq)
);
-- 사진을 확인하는 PC(사장님 PC). 관리자 비밀번호(텔레그램 번호)로 한 번 지정한다.
CREATE TABLE IF NOT EXISTS sketch_operators (
  activation_id TEXT PRIMARY KEY,
  registered_at TEXT NOT NULL
);
