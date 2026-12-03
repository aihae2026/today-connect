-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-10-13) — PC 원본 전환 §3 학기 경계 정리: "정리 제안" 표.
--   계약: docs/pc-original-design-appendix.md 부록 C-6
--   코드:   backend-base/worker/src/retention.js
--
-- migrate-d1-pc-sync.sql **뒤에** 건다(retention_runs 는 그 파일에 있다). 전부 IF NOT EXISTS 라 재적용이 안전하다.
-- 표가 없으면 정리 라우트는 503 PC_TABLES_MISSING 으로 거절할 뿐, 다른 라우트는 영향이 없다.
--
-- 적용 (PM 터미널 · 원격 쓰기 · 기관마다 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute DB_YH  --remote --file=../sql/migrate-d1-retention.sql
-- 확인:
--   npx wrangler d1 execute DB_YH --remote --command="SELECT name FROM sqlite_master WHERE name IN ('retention_proposals','retention_runs')"
-- ═══════════════════════════════════════════════════════════════════════════

-- 서버가 낸 정리 제안. commit 은 **이 행이 있고 · 안 만료되고 · terms_hash 가 지금 학기표와 같을 때만** 받는다.
-- buckets 는 제안 당시의 묶음(JSON: [{key, classId, month, kind, counts, hash}]). commit 때 서버가 **다시 계산한** 값과
-- 이 값·PC 가 보낸 값 셋이 전부 같아야 지운다. committed_run_id 가 차면 재commit 은 그 run 을 그대로 돌려준다(멱등).
CREATE TABLE IF NOT EXISTS retention_proposals (
  proposal_id       TEXT NOT NULL PRIMARY KEY,
  terms_hash        TEXT NOT NULL,
  keep_from         TEXT NOT NULL,     -- 기관 공통 보관 하한(YYYY-MM-DD). 수업별 예외는 buckets 계산 때 class_terms 에서 다시 읽는다
  as_of             TEXT NOT NULL,     -- 제안 당시 KST 날짜
  buckets           TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at        TEXT NOT NULL,
  committed_run_id  TEXT NULL
);
CREATE INDEX IF NOT EXISTS ix_retention_proposals_exp ON retention_proposals (expires_at);
