-- 주기 확인과 자동 만료 (2026-12-12). 덧붙이기만 한다: 예전 서버 코드와 예전 프로그램은 이 칸을 모른 채 그대로 돈다.
-- last_seen_at: 주기 확인을 보내는 프로그램만 적는다. NULL(예전 프로그램)이면 만료되지 않는다.
-- expired: 주기 확인이 끊겨 서버가 스스로 푼 세션(1). 자리가 남아 있으면 같은 세션을 되살린다. 종료·관리자 해제는 0.
ALTER TABLE license_sessions ADD COLUMN last_seen_at TEXT;
ALTER TABLE license_sessions ADD COLUMN expired INTEGER NOT NULL DEFAULT 0;
