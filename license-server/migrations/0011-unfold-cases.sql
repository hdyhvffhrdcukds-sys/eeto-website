-- 도면전개 학습 사례 (2026-12-07 사장님 지시: "도면전개 기능을 이것도 AI를 거쳐서 내 서버에 빅데이터를 만드는게 낫지 않을까?" → "니가 말한대로 구현하라",
-- "4번의 안전장치는 풀어라"(고객 동의 없이 모든 PC에서 모은다)).
-- 미라클 도면전개에서 사람이 엔진이 읽은 값을 고친 사례와 엔진이 전개하지 못한 도면(고른 선·읽은 값·고친 값)을 받는다.
-- D1은 라이선스와 같은 무료 데이터베이스라, 사장님 PC가 받아 가면 무거운 내용(case_json)은 지우고 요약 줄만 남긴다.
CREATE TABLE IF NOT EXISTS unfold_cases (
  id TEXT PRIMARY KEY,               -- sha256(활성화 id + ':' + PC가 만든 사례 번호): 다시 보내도 한 번만 남는다
  license_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  app_version TEXT,
  outcome TEXT NOT NULL,             -- corrected(고침), reedited(다시 열어 고침), failed(전개 못 함)
  changes TEXT NOT NULL,             -- 고친 항목 이름들(JSON 배열)
  case_json TEXT NOT NULL,           -- 사례 전체. 사장님 PC가 받아 가면 ''
  bytes INTEGER NOT NULL,            -- 받은 사례 크기(받아 간 뒤에도 남는다)
  received_at TEXT NOT NULL,
  collected_at TEXT
);
CREATE INDEX IF NOT EXISTS unfold_cases_waiting ON unfold_cases(collected_at, received_at);
CREATE INDEX IF NOT EXISTS unfold_cases_activation ON unfold_cases(activation_id, received_at);
