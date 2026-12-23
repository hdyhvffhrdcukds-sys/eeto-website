-- PC 고유값 (2026-12-23). 덧붙이기만 한다: 예전 프로그램은 이 값을 보내지 않고 그대로 돈다.
-- device_key: 프로그램이 보낸 윈도우 설치 고유값의 해시. NULL이면 아직 묶이지 않은 활성화(예전 프로그램).
-- 서버 코드를 올리기 전에 먼저 적용해야 한다(코드가 이 칸을 읽는다).
ALTER TABLE activations ADD COLUMN device_key TEXT;
