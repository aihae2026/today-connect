-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-10-13) — 연결 분석 v2: "결과 1행만" (설계안 §6-4 · Q10 · Q19 · 부록 C-7)
--
-- 바뀌는 것
--   · analysis_runs(하루 3슬롯 · 90일 · attendanceSnapshot 포함)  →  analysis_results **한 행(id=1)**.
--     새 결과가 오면 이전 결과를 **교체**한다. 실행 이력은 남기지 않는다. result_json 에는
--     전체 입력 스냅숏(attendanceSnapshot)이 없다 — 남는 것: 추천 회원번호·근거코드·순서·설명문·추천 회원 지표.
--   · recommendation_feedback(run_id FK) → analysis_feedback(member_no) — 결과와 함께 보관, 결과가 바뀌면 함께 비운다.
--   · connection_actions(run_id FK)      → analysis_actions(id)        — server 모드 기관만 D1 에 남는다.
--     pc 모드 기관은 D1 에 남기지 않고 action.record 사건으로 PC 에 보낸다(Q3 통과만).
--   · analysis_quota — 하루 실행 횟수(3회)·진행 중 표시 **한 행**. 이력이 아니라 카운터다.
--   · connection_schedule_windows · connection_expected_sessions 는 그대로(설정류 · 서버 정본 · Q2).
--
-- 전부 CREATE … IF NOT EXISTS + INSERT … WHERE NOT EXISTS 라 **재적용이 안전**하다.
-- 옛 표 세 개는 **지우지 않는다**. 아래 DROP 세 줄은 주석이며, 이행·배포·회귀 관찰 뒤 PM 승인 하에
-- 사람이 터미널에서 따로 실행한다(설계안 §8-4 ⑨).
--
-- 적용 (PM 터미널 · 원격 쓰기 · 기관마다 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute DB_YH  --remote --file=../sql/migrate-d1-analysis-v2.sql
--   npx wrangler d1 execute DB_DEMO --remote --file=../sql/migrate-d1-analysis-v2.sql
-- 확인 (성공 메시지를 믿지 말고 직접 읽는다):
--   npx wrangler d1 execute DB_YH --remote --command="SELECT name FROM sqlite_master WHERE name IN ('analysis_results','analysis_feedback','analysis_actions','analysis_quota')"
--   npx wrangler d1 execute DB_YH --remote --command="SELECT id, month, period_days, mode, source, created_at, length(result_json) FROM analysis_results"
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 결과 한 행 ───────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS analysis_results (
  id           INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  month        TEXT    NOT NULL,                    -- 기준 월 'YYYY-MM' (pc: PC 가 보낸 달 · server: asOf 의 달)
  term_id      TEXT    NULL,
  period_days  INTEGER NOT NULL CHECK (period_days IN (56,112,168)),
  mode         TEXT    NOT NULL CHECK (mode IN ('ai','rules','fallback')),
  source       TEXT    NOT NULL CHECK (source IN ('server','pc')),
  run_id       TEXT    NOT NULL,                    -- 이 결과의 식별자(웹의 runId · 피드백·대처 요청이 가리키는 값)
  source_hash  TEXT    NOT NULL,                    -- 입력(input) 해시 — 스냅숏 대신 "원본이 바뀌었나" 를 이것으로 본다
  result_json  TEXT    NOT NULL,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ── 담당자 확인 결과 — 결과와 함께 보관, 결과 교체 시 비운다 ───────────────
CREATE TABLE IF NOT EXISTS analysis_feedback (
  member_no   TEXT NOT NULL PRIMARY KEY,
  decision    TEXT NOT NULL CHECK (decision IN ('needed','not_needed','pending')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ── 대처 기록 — server 모드 기관만. pc 모드는 사건(action.record)으로 통과 ─────
CREATE TABLE IF NOT EXISTS analysis_actions (
  id           TEXT NOT NULL PRIMARY KEY,           -- 웹의 requestId(멱등 키)
  member_no    TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('유선연락','문자회신','대면','보류','이상없음')),
  recorded_by  TEXT NOT NULL,
  recorded_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (member_no, action)
);
CREATE INDEX IF NOT EXISTS ix_analysis_actions_member ON analysis_actions (member_no, recorded_at);

-- ── 하루 실행 한도(3회)·진행 중 표시 — 한 행짜리 카운터 ─────────────────────
CREATE TABLE IF NOT EXISTS analysis_quota (
  id            INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  day           TEXT    NOT NULL,
  runs          INTEGER NOT NULL DEFAULT 0,
  running_hash  TEXT    NULL,
  running_at    TEXT    NULL
);

-- ── 설정류(없는 DB 용 · 기존 migrate-d1-analysis.sql 과 같은 모양) ───────────
CREATE TABLE IF NOT EXISTS connection_schedule_windows (
  member_no TEXT PRIMARY KEY REFERENCES members(member_no),
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS connection_expected_sessions (
  member_no TEXT NOT NULL REFERENCES members(member_no),
  class_id TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  session_date TEXT NOT NULL,
  cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1)),
  PRIMARY KEY(member_no,class_id,session_date)
);

-- ── 옛 결과 중 최신 1건만 옮긴다(스냅숏 제거). analysis_runs 표가 없는 DB 에서는 이 두 문장이 실패하므로
--    그런 DB 에서는 여기까지만 적용하면 된다(위 표는 이미 만들어졌다). ─────────────────────────────────
INSERT INTO analysis_results (id, month, term_id, period_days, mode, source, run_id, source_hash, result_json, created_at)
SELECT 1, substr(day,1,7), NULL, period_days,
       COALESCE(json_extract(result_json,'$.mode'),'rules'), 'server', id, source_hash,
       json_remove(result_json,'$.attendanceSnapshot'), created_at
  FROM analysis_runs
 WHERE status = 'complete' AND result_json IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM analysis_results WHERE id = 1)
 ORDER BY created_at DESC, slot DESC LIMIT 1;

INSERT INTO analysis_feedback (member_no, decision, updated_at)
SELECT f.member_no, f.decision, f.updated_at
  FROM recommendation_feedback f
  JOIN analysis_results r ON r.id = 1 AND r.run_id = f.run_id
 WHERE NOT EXISTS (SELECT 1 FROM analysis_feedback x WHERE x.member_no = f.member_no);

-- ── 사용자 승인 뒤에만(별도 실행 · 설계안 §8-4 ⑨). 지금은 실행하지 않는다. ──────
-- DROP TABLE IF EXISTS connection_actions;
-- DROP TABLE IF EXISTS recommendation_feedback;
-- DROP TABLE IF EXISTS analysis_runs;
