-- 조수 기록 (2026-12-02 사장님 지시): 고객 PC의 미라클 조수가 AI에게 물은 문장과 그 결과를 모은다. 덧붙이기만 한다.
-- 모은 말은 미라클의 자체 해석기가 AI 없이 알아듣는 표현을 늘리는 데 쓴다. 도면·오더·고객 자료는 받지 않는다.
CREATE TABLE IF NOT EXISTS assistant_log (
  id TEXT PRIMARY KEY,              -- 활성화 id + 프로그램이 붙인 줄 id의 해시. 같은 줄을 두 번 보내도 한 번만 남는다.
  license_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  sentence TEXT NOT NULL,           -- 작업자가 검색창에 적은 문장
  result TEXT NOT NULL,             -- 조수가 읽은 뜻(또는 못 읽은 까닭)
  request_json TEXT NOT NULL DEFAULT '{}',
  understood INTEGER NOT NULL CHECK(understood IN (0, 1)),
  executed INTEGER NOT NULL CHECK(executed IN (0, 1)),
  said_at TEXT NOT NULL,            -- 고객 PC의 시각
  received_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_assistant_log_received ON assistant_log(received_at);
CREATE INDEX IF NOT EXISTS idx_assistant_log_activation ON assistant_log(activation_id, received_at);
CREATE INDEX IF NOT EXISTS idx_assistant_log_sentence ON assistant_log(sentence);
