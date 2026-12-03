-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 — 이미 만들어진 컨트롤 DB 에 institution_sms 표를 붙인다 (2026-09-07)
--
-- 왜 필요한가: 문자 발송 자격이 워커 전역 시크릿 한 벌(SENS_SERVICE_ID/ACCESS_KEY/
-- SECRET_KEY/FROM_NUMBER)에서 **기관마다 한 벌**로 바뀌었다. 전역 한 벌로 두면 기관이
-- 늘어나는 순간 A 기관 담당자가 누른 발송이 B 기관 발신번호로 나가고, 문자는 되돌릴 수
-- 없다. 그 자격을 담을 표가 컨트롤 DB 에 있어야 하는데, 이미 돌고 있는 컨트롤 DB 에는
-- 그 표가 없다. 이 파일이 그 표만 붙인다.
--
-- 언제 쓰나: **이미 만들어져 돌고 있는** 컨트롤 DB 에 딱 한 번(또는 아래처럼 몇 번이든).
-- 새로 만드는 DB 는 schema-control.sql 만 걸면 이 표까지 함께 생기므로 이 파일이 필요 없다.
--
-- ★ 두 번 걸어도 안전하다. 여기 있는 것은 CREATE TABLE IF NOT EXISTS 하나뿐이라, 표가
--   이미 있으면 아무 일도 하지 않고 지나간다(기존 행도 건드리지 않는다).
--   같은 폴더의 migrate-control-add-slug.sql 과 이 점이 다르다 — 그쪽은
--   ALTER TABLE ADD COLUMN 이어서 두 번째 적용에서 "duplicate column name: slug" 로
--   **파일 전체가 죽었다.** 그래서 그 파일은 "딱 한 번" 이라고 못 박아 두었다.
--   이 표는 컬럼 추가가 아니라 표 신설이라 그런 제약이 없다.
--   (그래서 사실 schema-control.sql 을 **다시 적용**해도 이 표는 그대로 붙는다 —
--    sync_keys·institution_slugs 때와 같다. 이 파일은 "표 하나만 붙이고 싶을 때" 의
--    최소 스크립트이고, 어느 쪽을 걸어도 결과는 같다.)
--
-- 적용:
--   cd backend-base/worker
--   npx wrangler d1 execute todaysconnection-pwa-control --remote --file=../sql/migrate-control-add-sms.sql
--
-- 표를 붙인 뒤 **행을 손으로 넣지 마라.** access_key·secret_key 는 worker/src/secretbox.js
-- 의 봉투 암호문(`v1.<iv>.<ct>` · AES-256-GCM)이어야 하고, AAD 로 기관ID+항목명이 묶여
-- 있어서 평문이나 남의 기관 암호문을 넣으면 복호가 실패해 발송이 400/500 으로 죽는다.
-- 등록은 기관 담당자가 관리 › 문자 화면(PUT /api/sms/config)에서 직접 한다.
--
-- ★ 그 전에 워커 시크릿 SENS_KEK 를 반드시 넣어야 한다(32바이트 난수의 base64url).
--   이 열쇠가 없으면 표는 있어도 자격을 봉할 수도 열 수도 없다 — 화면에 kek:false 로 나온다.
--     npx wrangler secret put SENS_KEK
--   옛 전역 시크릿(SENS_SERVICE_ID/ACCESS_KEY/SECRET_KEY/FROM_NUMBER)은 이제 쓰이지 않는다.
--   워커는 env 에서 SENS_KEK 하나만 읽고, 자격이 없는 기관은 400 으로 막는다(전역 폴백 없음).
--   기관마다 등록을 마친 뒤 옛 시크릿은 지우는 편이 맞다(남겨 두면 오해의 소지만 남는다).
--     npx wrangler secret delete SENS_SERVICE_ID   (ACCESS_KEY·SECRET_KEY·FROM_NUMBER 도 같이)
--
-- 표를 왜 컨트롤 DB 에 두는지, 왜 평문·해시가 아닌 가역 암호인지, 왜 inst_id 가 PK 인지는
-- sql/schema-control.sql 의 institution_sms 블록 주석에 길게 적어 두었다.
-- ═══════════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS institution_sms (
  inst_id       INTEGER NOT NULL PRIMARY KEY,  -- institutions.id · 기관당 한 벌
  service_id    TEXT    NOT NULL,              -- ncp:sms:kr:... (비밀 아님 · 평문)
  access_key    TEXT    NOT NULL,              -- 봉투 암호문 v1.<iv>.<ct>
  secret_key    TEXT    NOT NULL,              -- 봉투 암호문 v1.<iv>.<ct>
  from_number   TEXT    NOT NULL,              -- 숫자만
  updated_at    TEXT    NOT NULL,
  updated_by    TEXT    NULL,                  -- 등록한 관리자 이메일
  last_ok_at    TEXT    NULL,
  last_error    TEXT    NULL,
  last_error_at TEXT    NULL
);
