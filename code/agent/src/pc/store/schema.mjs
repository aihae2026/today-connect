// PC 원본 SQLite 스키마 v2 — 설계안 부록 D 의 DDL 을 그대로 옮겼다.
// 다른 담당(sync-client·excel-pc·migration·analysis-adapt)이 표·열 이름을 그대로 기대하므로 바꾸지 말 것.
// 바꿔야 하면 architect 에게 올려 설계안을 먼저 고친다.
export const SCHEMA_VERSION = 2;

export const PRAGMAS = 'PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;';

export const DDL = `
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL, term TEXT, day TEXT, recurrence TEXT, anchor_date TEXT, time TEXT,
  start_time TEXT, end_time TEXT, place TEXT, tch TEXT, mgr TEXT, cap INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','ended')), ended_at TEXT, ended_by TEXT,
  server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE members(member_no TEXT PRIMARY KEY, name TEXT NOT NULL, name_broken INTEGER NOT NULL DEFAULT 0, phone TEXT, opt_out INTEGER NOT NULL DEFAULT 0,
  server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE enrollments(class_id TEXT NOT NULL REFERENCES classes(id), member_no TEXT NOT NULL REFERENCES members(member_no),
  status TEXT NOT NULL CHECK(status IN ('active','inactive','waiting')), server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(class_id, member_no));
CREATE TABLE enrollment_events(seq INTEGER PRIMARY KEY, class_id TEXT, member_no TEXT, status TEXT, effective TEXT, actor TEXT,
  source TEXT CHECK(source IN ('web','pc','excel','bootstrap')), reason TEXT);
CREATE TABLE attendance(class_id TEXT NOT NULL, member_no TEXT NOT NULL, session_date TEXT NOT NULL, round_no INTEGER,
  status TEXT CHECK(status IN ('출석','결석','공결') OR status IS NULL), recorded_at TEXT, recorded_by TEXT,
  deleted_at TEXT, deleted_by TEXT, server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(class_id, member_no, session_date));
CREATE INDEX ix_att_date ON attendance(session_date);
CREATE TABLE absence_notices(class_id TEXT, member_no TEXT, session_date TEXT, submitted_at TEXT, method TEXT, PRIMARY KEY(class_id, member_no, session_date));
CREATE TABLE interventions(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, member_no TEXT NOT NULL, session_date TEXT NOT NULL,
  action TEXT NOT NULL, reasons TEXT, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL, source TEXT CHECK(source IN ('web','pc','bootstrap','csv')),
  deleted_at TEXT, deleted_by TEXT);
CREATE INDEX ix_iv_key ON interventions(class_id, member_no, session_date);
CREATE INDEX ix_iv_member ON interventions(member_no, recorded_at);
CREATE TABLE memos(id INTEGER PRIMARY KEY, written_at TEXT NOT NULL, session_date TEXT, class_id TEXT, member_no TEXT, memo TEXT NOT NULL, written_by TEXT);
CREATE TABLE analysis_actions(id TEXT PRIMARY KEY, member_no TEXT, action TEXT, recorded_by TEXT, recorded_at TEXT, result_month TEXT);
CREATE TABLE sms_log(key TEXT PRIMARY KEY, sent_at TEXT, first_seen_at TEXT, kind TEXT);
CREATE TABLE terms(id TEXT PRIMARY KEY, name TEXT, start_date TEXT, end_date TEXT, sort INTEGER);
CREATE TABLE class_terms(class_id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT);
CREATE TABLE term_breaks(id INTEGER PRIMARY KEY, scope TEXT, owner_id TEXT, name TEXT, start_date TEXT, end_date TEXT, sort INTEGER);
CREATE TABLE analysis_context(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE analysis_inputs(month TEXT PRIMARY KEY, period_days INTEGER, input_json TEXT, submitted_at TEXT);
CREATE TABLE analysis_results(month TEXT PRIMARY KEY, result_json TEXT, received_at TEXT);
CREATE TABLE pc_outbox(op_id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, base_rev INTEGER,
  created_at TEXT NOT NULL, pushed_at TEXT, result TEXT);
CREATE TABLE inbox_cursor(id INTEGER PRIMARY KEY CHECK(id=1), last_seq INTEGER NOT NULL, acked_seq INTEGER NOT NULL);
CREATE TABLE pending_deletes(key TEXT PRIMARY KEY, kind TEXT, from_seq INTEGER, seen_at TEXT, decided TEXT CHECK(decided IN ('delete','keep') OR decided IS NULL));
CREATE TABLE conflicts(id INTEGER PRIMARY KEY, key TEXT, field TEXT, pc_value TEXT, web_value TEXT, chosen TEXT, at TEXT);
CREATE TABLE handover_log(class_id TEXT PRIMARY KEY, requested_at TEXT, received_at TEXT, counts TEXT, hash TEXT, acked_at TEXT, status TEXT CHECK(status IN ('pending','received','acked','mismatch')));
CREATE TABLE retention_log(run_id TEXT PRIMARY KEY, proposal_id TEXT, committed_at TEXT, counts TEXT, hashes TEXT);
CREATE TABLE operations(id TEXT PRIMARY KEY, device TEXT, hash TEXT, result TEXT, at TEXT);
CREATE TABLE audit(seq INTEGER PRIMARY KEY, at TEXT, actor TEXT, op TEXT, key TEXT, detail TEXT);
CREATE TABLE backups(at TEXT PRIMARY KEY, path TEXT, ack_seq INTEGER, db_hash TEXT);
`;

/** 부록 D 의 표 이름 전체 — 테스트가 1:1 대조에 쓴다. */
export const TABLES = ['meta','classes','members','enrollments','enrollment_events','attendance','absence_notices','interventions','memos',
  'analysis_actions','sms_log','terms','class_terms','term_breaks','analysis_context','analysis_inputs','analysis_results','pc_outbox',
  'inbox_cursor','pending_deletes','conflicts','handover_log','retention_log','operations','audit','backups'];

export const ATTENDANCE_STATUS = ['출석','결석','공결'];
export const ENROLLMENT_STATUS = ['active','inactive','waiting'];
export const EVENT_SOURCE = ['web','pc','excel','bootstrap'];
export const INTERVENTION_SOURCE = ['web','pc','bootstrap','csv'];
