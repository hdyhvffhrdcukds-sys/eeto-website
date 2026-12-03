-- 기계 복사 승인 (2026-12-04 사장님 지시): 관리자 화면에서 승인하면 1시간 동안 그 업체의 PC가
-- 비밀번호 없이 기계 설정을 받아올 수 있다. 업체(라이선스)마다 한 줄, 승인 끝 시각만 둔다. 덧붙이기만 한다.
CREATE TABLE IF NOT EXISTS machine_copy_approvals (
  license_id TEXT PRIMARY KEY,
  approved_until TEXT NOT NULL,
  approved_at TEXT NOT NULL
);
