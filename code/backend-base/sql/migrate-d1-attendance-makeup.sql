-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-11-11) — 출결 유일 키에 날짜를 넣는다(전문가 피드백 1-1 후속, 같은 주 보강).
--   예전: UNIQUE (enrollment_id, round_no)                → 같은 주 보강이 정규 회차를 덮었다(관리자) / 403(그 밖)
--   지금: UNIQUE (enrollment_id, round_no, session_date)  → 정규·보강 기록이 따로 남는다
--
-- SQLite·D1 은 UNIQUE 제약을 고칠 수 없어 표를 다시 만든다: 새 표 → 전부 복사(id 그대로) → 옛 표 지우기 → 이름 바꾸기 → 인덱스.
--   · 칸·형·기본값·CHECK·외래키(ON DELETE CASCADE)·인덱스 ix_attendance_recorded_at 은 schema-d1.sql 과 같다.
--   · 행 수·내용(id·row_version 포함)이 그대로다. 내보내기 커서(a.id)·학기 정리 지문(a.id||row_version…)도 그대로.
--   · session_date NULL 인 옛 행은 **고치지 않고** 그대로 옮긴다(NULL 은 유일 키에서 서로 다르게 취급 —
--     옛 키에서 (등록, 회차)마다 하나뿐이었으니 새 키에서도 겹치지 않는다).
--
-- 두 번 걸어도 안전하다:
--   · 다 끝난 DB 에 다시 걸면 → 같은 표를 같은 내용으로 한 번 더 만든다(결과 동일).
--   · 중간에 끊겨 attendance_makeup_new 가 남아 있으면 → 첫 줄 CREATE TABLE 에서 바로 멈춘다(아무것도 안 바뀜).
--     그때는 아래 '먼저 확인' ③ 으로 상태를 보고 PM 이 판단한다(임의로 지우지 않는다).
--
-- ⚠ 이 이행과 워커 배포는 붙여서 한다. 옛 워커는 ON CONFLICT(enrollment_id, round_no) 라 이행 뒤에는 출결 저장이 500,
--   새 워커는 ON CONFLICT(enrollment_id, round_no, session_date) 라 이행 전에는 저장이 500 이다(쓰기는 실패할 뿐 덮이지 않는다).
--   deploy-worker.sh 1b 단계가 원격 attendance 표에 새 키가 없으면 배포를 멈춘다.
--
-- 먼저 확인 (PM 터미널 · 읽기만):
--   ① 지문(이행 뒤 같은 값이어야 한다):
--      SELECT COUNT(*) n, COALESCE(SUM(id),0) s_id, COALESCE(MAX(id),0) max_id, COALESCE(SUM(enrollment_id),0) s_e, COALESCE(SUM(round_no),0) s_r,
--             COALESCE(SUM(row_version),0) s_v, SUM(session_date IS NULL) n_null,
--             COALESCE(SUM(length(COALESCE(session_date,''))+length(COALESCE(status,''))+length(COALESCE(recorded_at,''))+length(COALESCE(recorded_by,''))),0) s_len
--        FROM attendance
--   ② 외래키가 깨진 행(0 이어야 한다 — 아니면 멈추고 PM 판단):
--      SELECT COUNT(*) FROM attendance a LEFT JOIN enrollments e ON e.id = a.enrollment_id WHERE e.id IS NULL
--   ③ 지금 키·남은 임시표(첫 실행 전: 옛 키 · 0줄):
--      SELECT sql FROM sqlite_master WHERE name IN ('attendance','attendance_makeup_new')
--
-- 적용 (PM 터미널 · 원격 쓰기 · 기관 DB 마다 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute DB_YH --remote --file=../sql/migrate-d1-attendance-makeup.sql
-- 확인: ① 이 이행 전과 같은 값 · ③ 이 attendance 한 줄이고 UNIQUE (enrollment_id, round_no, session_date) · 인덱스 1줄
--   SELECT name FROM sqlite_master WHERE type='index' AND name='ix_attendance_recorded_at'
-- ═══════════════════════════════════════════════════════════════════════════

PRAGMA defer_foreign_keys = true;

CREATE TABLE attendance_makeup_new (
  id             INTEGER PRIMARY KEY,
  enrollment_id  INTEGER NOT NULL REFERENCES enrollments(id) ON DELETE CASCADE,
  round_no       INTEGER NOT NULL,
  session_date   TEXT NULL,
  status         TEXT NULL CHECK (status IN ('출석','결석','공결') OR status IS NULL),
  recorded_at    TEXT NULL,
  recorded_by    TEXT NULL,
  row_version    INTEGER NOT NULL DEFAULT 1,
  UNIQUE (enrollment_id, round_no, session_date)
);

INSERT INTO attendance_makeup_new (id, enrollment_id, round_no, session_date, status, recorded_at, recorded_by, row_version)
  SELECT id, enrollment_id, round_no, session_date, status, recorded_at, recorded_by, row_version FROM attendance;

DROP TABLE attendance;

ALTER TABLE attendance_makeup_new RENAME TO attendance;

CREATE INDEX IF NOT EXISTS ix_attendance_recorded_at ON attendance (recorded_at);
