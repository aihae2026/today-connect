-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 — 이미 만들어진 기관 DB(DB_YH 등)에 결석 개입 기록 표를 붙인다 (2026-09-08)
--
-- absence_interventions = "이 사람(회원번호)의 이 날 이 수업 결석에 대해 담당자가 무엇을 했나(코드)".
-- ★ 자유 텍스트 컬럼이 없다. 그리고 **앞으로도 두지 않는다** — 2026-09-08 PM 확정으로 메모·특이사항
--    서버 보관안은 폐기됐다. 통화 내용은 담당자 PC 프로그램의 화면(127.0.0.1:8788)에서 적어
--    그 PC 의 `연락메모.csv` 에만 쌓는다(전화번호가 PC 를 떠나지 않는 기존 구조와 같은 이유).
--    이 표에 TEXT 자유칸을 더하고 싶어지면, 그것은 그 결정을 뒤집는 일이라 PM 확정이 먼저다.
-- ★ absence_notices(어르신 본인이 결석 **전** 제출 · UNIQUE 1건 · D25)와는 행위자·시점·개수가 달라 별표다.
-- ★ attendance.id 를 참조하지 않는다 — C2 정정은 attendance 행 삭제(attendance.js C2 계약)라 FK 를 걸면
--    "전화했다"는 사실이 함께 사라진다. 결석계와 같은 자연키(class_id, member_no, session_date)로 붙인다.
-- ★ action 에 CHECK 를 두지 않는다 — 어휘(PM 확정 전)가 바뀔 때 SQLite 표 재생성을 피한다.
--    화이트리스트는 워커(interventions.js VALID_ACTION)가 막는다.
-- ★ UNIQUE 없음 — 한 결석에 연락함 → 보류 → 대면함 여러 줄이 정상이다.
-- ★ 두 번 걸어도 안전하다(IF NOT EXISTS 만). 기존 표에 손대는 문장이 없다.
--
-- 적용:
--   cd backend-base/worker
--   npx wrangler d1 execute todaysconnection-pwa --local  --file=../sql/migrate-d1-add-interventions.sql   (시험)
--   npx wrangler d1 execute todaysconnection-pwa --remote --file=../sql/migrate-d1-add-interventions.sql   (라이브 · 사용자 터미널)
-- 순서: 표 → 워커 배포 → 프론트 배포 → 에이전트 재빌드. 표 없이 워커만 나가면 /api/interventions 가 500.
--
-- 걸린 뒤 확인(표 1 + 인덱스 2 = 3행):
--   SELECT type, name FROM sqlite_master WHERE name LIKE '%absence_interventions%';
--   ★ 앞의 % 를 빼면 1행만 나온다 — 인덱스 이름이 ix_ 로 시작한다(2026-09-09 실측).
--
-- 로컬 실측(node:sqlite 3.x · D1 과 같은 FK 기본 강제):
--   · 두 번 걸어도 안전  · session_date '2026-9-8' 거부  · 없는 수업 FK 거부
--   · action 은 표가 막지 않는다(임의 문자열 통과) → 워커 VALID_ACTION 이 유일한 방어선
--   · 한 결석에 여러 줄 허용(UNIQUE 없음)
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS absence_interventions (
  id            INTEGER PRIMARY KEY,
  class_id      TEXT    NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  member_no     TEXT    NOT NULL REFERENCES members(member_no),
  session_date  TEXT    NOT NULL CHECK (session_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  action        TEXT    NOT NULL,                                   -- 연락함·대면함·가족연락·보류·이상없음 (워커 VALID_ACTION)
  recorded_by   TEXT    NOT NULL,                                   -- 관리자 이메일(attendance.recorded_by 관례). export 로 내려보내지 않는다.
  recorded_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),   -- export 커서(삭제 포함 모든 변경)
  deleted_at    TEXT    NULL,                                       -- soft-delete: 화면 [취소] · export 삭제:'Y'
  row_version   INTEGER NOT NULL DEFAULT 1
);
-- export 커서용 — ix_attendance_recorded_at(schema-d1.sql)과 같은 이유.
CREATE INDEX IF NOT EXISTS ix_absence_interventions_updated_at ON absence_interventions (updated_at);
-- "이 결석에 개입이 있나" 조회 축(화면 t2·t3, 에이전트 결합 키와 같은 세 값).
CREATE INDEX IF NOT EXISTS ix_absence_interventions_key ON absence_interventions (class_id, member_no, session_date);
