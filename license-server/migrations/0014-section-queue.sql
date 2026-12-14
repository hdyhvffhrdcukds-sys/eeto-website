-- 도면전개 'AI로 단면 잇기'를 사장님 PC 확인함으로 (2026-12-14 사장님 지시 "내 계정"). 덧붙이기만 한다.
-- sketch_jobs에 무슨 일인지 적는다: NULL은 그린 도면 사진(예전 그대로), 'section'은 끊긴 단면 잇기(조각에 선·글자 JSON).
ALTER TABLE sketch_jobs ADD COLUMN kind TEXT;
