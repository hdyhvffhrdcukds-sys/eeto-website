-- 업체 기계 설정 백업 (2026-12-08 사장님 지시: "포스트 백업은 업체의 기계 설정(포스트·조건)을 말합니다 … 파일 형식으로 보관하고 그것을 불러 올 수 있어야 합니다.
-- 백업은 지금 업체별로 관리하는 서버에 보관", 올리는 때는 "네, 자동으로").
-- 업체 PC의 미라클이 기계 설정을 저장하면 설정 파일(.set, gzip으로 줄인 것)을 올린다. PC마다 최근 것만 남긴다.
CREATE TABLE IF NOT EXISTS machine_backups (
  id TEXT PRIMARY KEY,
  license_id TEXT NOT NULL,
  customer_name TEXT,                -- 올릴 때의 업체 이름: 업체(라이선스)를 지워도 백업은 남기므로 누구 것인지 알 수 있게 적어 둔다
  activation_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,         -- 기기 지문: PC를 다시 등록해도 같은 PC로 본다
  device_label TEXT,
  app_version TEXT,
  machines TEXT,                     -- 기계 이름들(관리 화면에 보이는 글)
  bytes INTEGER NOT NULL,            -- 풀었을 때 설정 파일 크기
  stored_chars INTEGER NOT NULL,     -- 서버에 둔 글자 수(gzip + base64)
  sha256 TEXT NOT NULL,              -- 올린 내용의 지문: 같은 내용을 다시 올리면 새로 두지 않는다
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_backups_license ON machine_backups(license_id, created_at);
CREATE INDEX IF NOT EXISTS machine_backups_device ON machine_backups(license_id, device_hash, created_at);
CREATE TABLE IF NOT EXISTS machine_backup_chunks (
  backup_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (backup_id, seq)
);
