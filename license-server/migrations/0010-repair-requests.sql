-- AI 수리요청 (2026-12-06 사장님 지시: 업체가 수정 요청을 보내면 어떤 문제인지와 DWG·오더·WS 파일을 받고,
-- 사장님이 승인하면 고쳐 업데이트한 뒤 그 업체에 수정 완료를 알린다).
-- 업체가 붙인 파일은 사장님 PC가 받아 갈 때까지만 조각으로 두고, 받아 가면 지운다. 받아 가지 않은 파일도 14일 뒤 지운다.
CREATE TABLE IF NOT EXISTS repair_requests (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  device_label TEXT,
  app_version TEXT,
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  summary TEXT,
  files_json TEXT NOT NULL,        -- [{name, bytes}]
  status TEXT NOT NULL,            -- new, received, approved, done, rejected
  version TEXT,                    -- 고친 내용이 들어간 버전
  note TEXT,                       -- 업체에게 보여 줄 한마디
  requested_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seen_at TEXT                     -- 업체 PC가 완료(또는 반려) 알림을 띄운 때
);
CREATE INDEX IF NOT EXISTS repair_requests_status ON repair_requests(status, requested_at);
CREATE INDEX IF NOT EXISTS repair_requests_activation ON repair_requests(activation_id, requested_at);
CREATE TABLE IF NOT EXISTS repair_request_chunks (
  request_id TEXT NOT NULL,
  file_index INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (request_id, file_index, seq)
);
