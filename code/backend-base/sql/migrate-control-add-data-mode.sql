-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-10-13) — institutions 에 PC 원본 전환 상태 세 칸을 붙인다.
--   설계안 부록 E: data_mode · pc_install_id · pc_mode_changed_at
--
-- data_mode
--   'server'        지금 그대로(기본). PC 받은편지함·조회 대행·수업 종료 이관 코드가 **전부 휴면**한다.
--   'pc-migrating'  [원본 PC로 전환 시작] 을 누른 뒤 ~ bootstrap/done 전. 받은편지함 기록이 시작되고
--                   수업 삭제는 이관 절차를 탄다. 개입 기록은 아직 D1 에 넣는다(bootstrap 이 가져간다).
--   'pc'            전환 완료. 개입 기록은 서버에 남지 않고 사건으로만 통과한다.
-- pc_install_id   이 기관의 원본 PC 설치 식별자. NULL 이면 다음 PC 요청의 X-PC-Install 로 묶인다.
--
-- ★ ALTER TABLE ADD COLUMN 은 두 번 걸면 죽는다("duplicate column name") — 이 파일은 **1회성**이다.
--   같은 폴더의 migrate-control-add-text-size.sql 과 같은 틀.
--   새로 만드는 컨트롤 DB 는 schema-control.sql 만 걸면 이 세 칸까지 함께 생기므로 이 파일이 필요 없다.
-- ★ 순서: 운영 컨트롤 DB(yh·demo)는 migrate-control-app-ratio-half.sql(표 재생성)을 2026-09-18 에 이미 지났으므로
--   **이 파일만** 걸면 된다. half 를 아직 안 건 DB 가 있다면 — half 의 현재 판은 이 세 칸을 이름으로 복사하므로 —
--   이 파일을 **먼저** 걸고 half 를 건다.
-- ★ DEFAULT 'server' 라 기존 기관(yh · demo) 행은 자동으로 'server' = 지금 동작 그대로다.
--   칸이 아직 없는 컨트롤 DB 에서도 워커는 탐침으로 'server' 로 곱게 퇴행한다(tenant.js dataModeFor).
--
-- 적용 (PM 터미널 · 원격 쓰기 · 딱 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute CONTROL --remote --file=../sql/migrate-control-add-data-mode.sql
-- 확인:
--   npx wrangler d1 execute CONTROL --remote --command="PRAGMA table_info(institutions)"
--   npx wrangler d1 execute CONTROL --remote --command="SELECT domain, data_mode, pc_install_id FROM institutions"
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE institutions ADD COLUMN data_mode TEXT NOT NULL DEFAULT 'server'
  CHECK (data_mode IN ('server','pc-migrating','pc'));
ALTER TABLE institutions ADD COLUMN pc_install_id TEXT NULL;
ALTER TABLE institutions ADD COLUMN pc_mode_changed_at TEXT NULL;
