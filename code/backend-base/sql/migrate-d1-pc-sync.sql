-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-10-13) — PC 원본 전환: 기관 DB 에 "PC 받은편지함" 표 다섯 + 정리 이력 표.
--   계약: docs/pc-original-design-appendix.md 부록 C
--
-- 전부 CREATE … IF NOT EXISTS 라 **재적용이 안전**하다(기존 표는 한 칸도 건드리지 않는다).
-- 표가 없는 DB 에서도 워커는 죽지 않는다 — data_mode='server'(컨트롤 DB) 인 기관은 이 표를
-- 아예 열지 않는다(worker/src/pc-outbox.js). 그래서 이 이행은 배포 전·후 어느 순서로 걸어도 된다.
-- 단, 모드를 'pc-migrating' 으로 올리기 **전에는** 반드시 걸려 있어야 한다(없으면 쓰기 batch 가 통째로 실패한다).
--
-- 적용 (PM 터미널 · 원격 쓰기 · 기관마다 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute DB_YH  --remote --file=../sql/migrate-d1-pc-sync.sql
--   npx wrangler d1 execute DB_DEMO --remote --file=../sql/migrate-d1-pc-sync.sql
-- 확인 (성공 메시지를 믿지 말고 직접 읽는다):
--   npx wrangler d1 execute DB_YH --remote --command="SELECT name FROM sqlite_master WHERE name IN ('pc_outbox','pc_sync_state','pc_applied_ops','pc_queries','class_handover','retention_runs')"
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 받은편지함(서버 → PC) ───────────────────────────────────────────────────
-- 웹 쓰기 라우트가 **같은 batch 안에서** 한 행씩 넣는다(트랜잭셔널 아웃박스). seq 는 AUTOINCREMENT —
-- ack 로 지운 뒤에도 번호를 재사용하지 않아야 PC 커서(after)가 어긋나지 않는다.
-- payload 는 JSON. roster.upsert 의 name 은 **봉투 암호문 그대로** 들어가고, inbox 응답에서만 연다.
CREATE TABLE IF NOT EXISTS pc_outbox (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  op_id         TEXT    NOT NULL UNIQUE,
  kind          TEXT    NOT NULL,
  key           TEXT    NOT NULL,
  payload       TEXT    NOT NULL,
  origin        TEXT    NOT NULL DEFAULT 'web' CHECK (origin IN ('web','pc')),
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  acked_at      TEXT    NULL,
  -- immediate: intervention.* / action.* — ack 즉시 삭제(서버 무보관). keep14: ack 뒤 14일 보관(PC 고장 복구용)
  purge_policy  TEXT    NOT NULL DEFAULT 'keep14' CHECK (purge_policy IN ('keep14','immediate'))
);
CREATE INDEX IF NOT EXISTS ix_pc_outbox_acked ON pc_outbox (acked_at);

-- ── 동기화 상태(한 행) ──────────────────────────────────────────────────────
-- head_seq  마지막으로 emit 한 seq. 롱폴은 이 한 행만 2초마다 읽는다.
-- query_seq 조회 대행(pc_queries) 이 들어올 때마다 +1 — 롱폴이 같은 행으로 깨어난다.
-- req_day/req_count  기관별 하루(UTC) PC 요청 수. 상한을 넘으면 429 + Retry-After.
CREATE TABLE IF NOT EXISTS pc_sync_state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  mode            TEXT    NULL,
  head_seq        INTEGER NOT NULL DEFAULT 0,
  query_seq       INTEGER NOT NULL DEFAULT 0,
  last_ack_seq    INTEGER NOT NULL DEFAULT 0,
  pc_install_id   TEXT    NULL,
  last_seen_at    TEXT    NULL,
  last_backup_at  TEXT    NULL,
  bootstrap_at    TEXT    NULL,
  approval_hash   TEXT    NULL,
  approval_exp    TEXT    NULL,
  approval_fails  INTEGER NOT NULL DEFAULT 0,   -- 승인 코드 실패 횟수. 5회면 코드 폐기(S-9)
  delivered_seq   INTEGER NOT NULL DEFAULT 0,   -- inbox/push 응답으로 PC 에 실제 내려간 마지막 seq. ack 는 이 값을 넘지 못한다(S-6)
  req_day         TEXT    NULL,
  req_count       INTEGER NOT NULL DEFAULT 0,
  bootstrap_iv_max INTEGER NULL                 -- 부트스트랩 done 재집계 때 본 개입 기록 최대 id. 재개 done 은 이보다 큰 id 를 사건으로 PC 에 넘긴다
);
INSERT OR IGNORE INTO pc_sync_state (id) VALUES (1);

-- ── PC → 서버 올림의 멱등 기록 ─────────────────────────────────────────────
-- 같은 op_id · 같은 hash → 저장된 result 를 그대로 돌려준다. 같은 op_id · 다른 hash → 거절.
-- key 는 수업 종료 이관(C9) 때 "이 수업을 건드린 올림이 이관 응답 뒤에 있었나" 를 보는 데 쓴다.
CREATE TABLE IF NOT EXISTS pc_applied_ops (
  op_id   TEXT NOT NULL PRIMARY KEY,
  kind    TEXT NOT NULL,
  key     TEXT NOT NULL,
  hash    TEXT NOT NULL,
  result  TEXT NOT NULL,
  at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ix_pc_applied_ops_at ON pc_applied_ops (at);

-- ── 조회 대행(웹 → PC → 웹) ────────────────────────────────────────────────
-- 서버 무보관 개입 기록을 웹이 볼 때 쓴다. 답은 웹이 가져가면(또는 60초 뒤) 지운다.
CREATE TABLE IF NOT EXISTS pc_queries (
  id          TEXT NOT NULL PRIMARY KEY,
  kind        TEXT NOT NULL,
  params      TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  delivered_at TEXT NULL,   -- PC 가 inbox 로 받아 간 시각. 롱폴은 **아직 전달 안 된** 조회로만 깬다(답 없는 조회가 PC 를 공회전시키지 않게)
  reply       TEXT NULL,
  replied_at  TEXT NULL
);

-- ── 수업 종료 이관(§2-8) ───────────────────────────────────────────────────
-- 웹의 수업 삭제는 pc 모드에서 하드 DELETE 가 아니라 이 행 + class.end 사건이 된다.
-- served_at: PC 가 마지막으로 GET handover 를 받아 간 시각(C9 판정용). acked_at 은 설계 호환용으로 남겨 둔다
-- (ack 가 성공하면 행 자체가 삭제된다).
CREATE TABLE IF NOT EXISTS class_handover (
  class_id      TEXT NOT NULL PRIMARY KEY,
  requested_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  requested_by  TEXT NOT NULL,
  counts        TEXT NOT NULL,
  hash          TEXT NOT NULL,
  served_at     TEXT NULL,
  acked_at      TEXT NULL
);

-- ── 학기 정리 이력(§3 · server-retention 담당이 쓴다) ──────────────────────
-- 칸 모양은 server-retention 담당과 맞춰야 한다 [확인 필요]. 여기서는 설계안 C-6 의 commit 요청·응답에서
-- 바로 읽히는 값만 두었다.
CREATE TABLE IF NOT EXISTS retention_runs (
  run_id        TEXT NOT NULL PRIMARY KEY,
  proposal_id   TEXT NOT NULL,
  terms_hash    TEXT NULL,
  hashes        TEXT NOT NULL,
  counts        TEXT NOT NULL,
  backup_at     TEXT NULL,
  committed_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
