-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 — 기관 D1 에 「학사일정(학기·방학)」 표를 붙인다 (2026-09-16)
--
-- 왜 필요한가: 출석부의 날짜 판정(학기 기간 밖·방학은 회차를 만들지 않는다)이 그동안
-- **담당자 브라우저 localStorage 에만** 있었다(STORE 의 termCalendar 키). 같은 기관의
-- 다른 직원 PC 에서는 학기를 등록해도 보이지 않았고, 브라우저 저장소를 비우면 사라졌다.
-- 이 표들이 그 학사일정의 **정본** 자리다 — 관리 설정 › 수업 관리의 [학사일정] 구역이
-- 여기에 쓰고, 로그인할 때 여기서 받아 간다.
--
-- ★ 두 번, 세 번 걸어도 안전하다. 이 파일에는 ALTER TABLE 이 **한 줄도 없다** —
--   전부 CREATE TABLE IF NOT EXISTS · CREATE INDEX IF NOT EXISTS 다.
--   migrate-control-add-slug.sql 의 ALTER TABLE ADD COLUMN 이 두 번째 적용에서
--   "duplicate column name" 으로 **파일 전체를 죽였던** 전례가 있다. 그래서 수업별 예외도
--   classes 에 컬럼을 붙이지 않고 class_terms 표를 따로 두었다
--   (migrate-d1-add-sms-policy.sql 이 auto_status 를 따로 둔 것과 같은 이유다).
--
-- 적용:
--   cd backend-base/worker
--   npx wrangler d1 execute todaysconnection-pwa --remote --file=../sql/migrate-d1-terms.sql
--
-- 확인:
--   SELECT type, name FROM sqlite_master
--    WHERE name LIKE '%terms%' OR name LIKE '%term_breaks%' OR name LIKE '%class_terms%';
--   SELECT id, name, start_date, end_date FROM terms ORDER BY sort, id;
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 기관 공통 학기 ──────────────────────────────────────────────────────────
-- DB 자체가 기관 하나이므로 기관을 구분하는 컬럼이 없다 — sms_policy 와 같은 모양이다.
--
-- ★ id 는 화면이 만든 문자열(tm1, tm2 …)을 그대로 쓴다. 서버가 번호를 다시 매기면
--   같은 학기가 저장할 때마다 다른 id 를 갖게 되고, 수업별 예외가 학기를 가리키는 날
--   (지금은 가리키지 않는다) 그 참조가 조용히 어긋난다.
-- ★ 기간(start_date·end_date)에 CHECK 를 걸지 않은 것은 의도다. 형식·전후관계·학기끼리의
--   겹침은 화면(validateTermCalendar)과 워커(worker/src/terms.js validateTermCalendar)가
--   **같은 규칙으로** 본다. 표에 또 적으면 세 곳이 어긋날 자리가 하나 더 늘어난다.
-- ★ sort 는 화면에 보이는 차례다. 날짜 순이 아니라 관리자가 넣은 차례를 지킨다.
CREATE TABLE IF NOT EXISTS terms (
  id         TEXT    NOT NULL PRIMARY KEY,
  name       TEXT    NOT NULL,
  start_date TEXT    NOT NULL,          -- YYYY-MM-DD
  end_date   TEXT    NOT NULL,          -- YYYY-MM-DD
  sort       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ix_terms_sort ON terms(sort, id);

-- ── 수업별 예외 기간 ────────────────────────────────────────────────────────
-- 기관 공통 학기를 쓰지 않고 자기 기간을 갖는 수업. 있으면 기관 공통보다 언제나 우선한다
-- (판정은 화면의 termAllows() 하나에서만 한다).
--
-- ★ classes(id) 를 향한 FOREIGN KEY 를 일부러 걸지 않았다 — D1 은 외래키 강제가
--   기본으로 꺼져 있어(PRAGMA foreign_keys) 걸어도 지켜지지 않는 약속이 된다.
--   대신 PUT /api/terms 가 **저장할 때마다** classes 에 없는 class_id 를 지운다
--   (worker/src/terms.js writeTermCalendar 의 고아 청소). 지켜지지 않는 약속보다
--   실제로 도는 청소가 낫다.
CREATE TABLE IF NOT EXISTS class_terms (
  class_id   TEXT NOT NULL PRIMARY KEY,
  start_date TEXT NOT NULL,             -- YYYY-MM-DD
  end_date   TEXT NOT NULL,             -- YYYY-MM-DD
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ── 방학 구간 ───────────────────────────────────────────────────────────────
-- 학기의 방학과 수업별 예외의 방학이 **같은 표**에 있다. 모양이 똑같고(이름·시작·끝),
-- 판정하는 코드도 하나(inTermBreak)라 표를 둘로 나누면 같은 규칙을 두 번 적게 된다.
--
-- ★ scope 로 주인을 가른다. 'term' 이면 owner_id 는 terms.id, 'class' 면 classes.id 다.
-- ★ 방학이 학기 기간 안에 있는지는 표가 아니라 화면·워커의 검증이 본다(위 terms 주석과 같은 이유).
CREATE TABLE IF NOT EXISTS term_breaks (
  id         INTEGER PRIMARY KEY,
  scope      TEXT    NOT NULL CHECK (scope IN ('term','class')),
  owner_id   TEXT    NOT NULL,
  name       TEXT    NOT NULL DEFAULT '',
  start_date TEXT    NOT NULL,          -- YYYY-MM-DD
  end_date   TEXT    NOT NULL,          -- YYYY-MM-DD
  sort       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_term_breaks_owner ON term_breaks(scope, owner_id, sort, id);
