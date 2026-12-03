-- 2026-10-14 — pc_sync_state.bootstrap_iv_max (부트스트랩 done 재개 때 개입 기록 손실 방지)
-- migrate-d1-pc-sync.sql 을 **이미 실행한** 기관 DB 에만 건다(새로 만드는 DB·아직 안 한 DB 는 그 파일이 칸을 함께 만든다).
-- 확인: SELECT name FROM pragma_table_info('pc_sync_state') WHERE name = 'bootstrap_iv_max';  (결과 없으면 실행)
-- 칸이 없어도 서버는 돈다 — 재개 done 이 남은 개입 전부를 사건으로 넘기는 쪽(손실 0)으로 물러난다.
ALTER TABLE pc_sync_state ADD COLUMN bootstrap_iv_max INTEGER NULL;
