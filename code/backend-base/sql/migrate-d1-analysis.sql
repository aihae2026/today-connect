-- Apply separately to each institution D1; no identity or free-text model output is copied.
CREATE TABLE IF NOT EXISTS analysis_runs (
  id TEXT PRIMARY KEY,
  day TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK(slot BETWEEN 1 AND 3),
  period_days INTEGER NOT NULL,
  source_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','complete','failed')),
  result_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(day, slot)
);
CREATE INDEX IF NOT EXISTS ix_analysis_created ON analysis_runs(created_at);
CREATE TABLE IF NOT EXISTS recommendation_feedback (
  run_id TEXT NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  member_no TEXT NOT NULL,
  decision TEXT NOT NULL CHECK(decision IN ('needed','not_needed','pending')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY(run_id,member_no)
);
-- Explicit, institution-confirmed full programme calendar for one member.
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
CREATE TABLE IF NOT EXISTS connection_actions (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
  member_no TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('유선연락','문자회신','대면','보류','이상없음')),
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE(run_id,member_no,action)
);
CREATE INDEX IF NOT EXISTS ix_connection_actions_member ON connection_actions(member_no,recorded_at);
