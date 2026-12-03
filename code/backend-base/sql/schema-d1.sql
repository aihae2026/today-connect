-- 오늘의연결 — Cloudflare D1(SQLite) 스키마.
-- 기관 하나가 자기 DB 를 통째로 쓰는 것을 전제로 한 스키마다.
-- 출발점은 SQL Server 판 스키마였고, 설계·테이블·컬럼 의미는 그대로 두되
-- 아래 항목만 SQLite 문법으로 바꿨다(2026-08-29):
--
--   NVARCHAR(n)/NCHAR(n)/NVARCHAR(MAX) → TEXT   (SQLite는 길이 인자를 무시하고, UTF-8이 기본이라
--                                                 한글에 N'' 접두사가 필요 없다)
--   INT/BIGINT IDENTITY PRIMARY KEY    → INTEGER PRIMARY KEY  (rowid 별칭 = 자동 증가.
--                                                 `INT PRIMARY KEY`로 쓰면 자동증가가 안 되므로
--                                                 반드시 INTEGER 로 적는다)
--   DATETIME2 / DATE / TIME            → TEXT (ISO-8601 문자열로 통일)
--   SYSUTCDATETIME()                   → strftime('%Y-%m-%dT%H:%M:%fZ','now')  (SQLite의 now 는 UTC)
--   BIT                                → INTEGER 0/1 + CHECK
--   ROWVERSION(동시쓰기 방어)          → INTEGER row_version, 애플리케이션이 UPDATE 시 +1 하고
--                                        WHERE row_version = ? 로 조건부 갱신한다(D1에는 자동
--                                        증가하는 rowversion 타입이 없다)
--   IF OBJECT_ID(...) IS NULL          → CREATE TABLE IF NOT EXISTS (재실행 안전, 원본과 같은 의도)
--
-- ⚠️ 대소문자 구분 주의: SQL Server 기본 콜레이션은 대소문자를 구분하지 않지만 SQLite 기본은
--    구분한다. 이메일처럼 대소문자 무시 조회가 필요한 컬럼은 COLLATE NOCASE 를 명시했다
--    (NOCASE 는 ASCII만 접어주므로, 애플리케이션에서도 소문자로 정규화해 저장한다).

-- ═══════════════════════════════════════════════════════════════════════════
-- ★ 이 파일은 **기관 한 곳의 DB** 스키마다 (2026-09-01 PM 확정 · D31)
--
-- 기관마다 D1 인스턴스를 **따로** 만든다. 이 파일을 그 새 DB 에 통째로 적용하면 그 기관의
-- 데이터베이스가 완성된다. 그래서 표에 기관을 구분하는 컬럼이 **한 칸도 없다** —
-- 이 DB 안의 모든 행이 그 기관의 것이기 때문이다.
--
-- (2026-09-01 낮에 "DB 하나 + 표마다 inst_id" 방향으로 한 번 갔다가 같은 날 PM 이 뒤집었다.
--  그때 붙었던 inst_id 컬럼·복합 PK·복합 외래키·기관별 인덱스는 전부 걷어냈다. 다시 넣지 말 것 —
--  기관 구분은 **D1 인스턴스 자체**가 하고, 어느 인스턴스를 쓸지는 worker/src/db.js 가 고른다.)
--
-- 어느 기관인지는 SQL 이 아니라 **바인딩**이 정한다:
--   wrangler.toml 에 기관마다 `DB_<슬러그대문자>` 로 d1_databases 를 하나씩 적고,
--   worker/src/db.js 가 요청의 기관 슬러그로 그 바인딩을 골라 준다.
--   바인딩이 없으면 503 으로 거절한다 — 기본 DB 로 조용히 떨어지면 남의 기관 DB 에 쓰게 된다.
--
-- 기관을 늘리는 절차는 backend-base/README.md 의 "기관 증설(6단계)" 를 볼 것.
--
-- ⚠️ 이 파일에 **일부러 만들지 않은 표**가 있다. 아래 각 자리의 주석을 볼 것.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── admins — 만들지 않는다 (2026-09-01) ───────────────────────────────────────
-- 워커가 이 표를 한 번도 조회하지 않는다. 관리자 판정은 컨트롤 DB 의 institution_admins 가
-- 전부 한다(control.js 의 isInstitutionAdmin). 관리자 명단이 두 곳에 있으면 "어느 쪽이
-- 진짜인가" 를 매번 따져야 하므로, 쓰지 않는 쪽을 여기서 없앤다.

-- ── app_config — 만들지 않는다 (2026-09-01) ──────────────────────────────────
-- 미사용. 켤 때는 옛 정의(단일 행 CHECK (id = 1))를 그대로 되살리면 된다 —
-- DB 가 기관마다 하나라 "한 기관에 설정 한 줄" 이 곧 "이 DB 에 한 줄" 이다.

-- ── 수업(반) ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS classes (
  id          TEXT NOT NULL PRIMARY KEY,
  name        TEXT NOT NULL,
  term        TEXT NULL,
  day         TEXT NOT NULL CHECK (day IN ('월','화','수','목','금','토','일')),
  recurrence  TEXT NOT NULL DEFAULT 'weekly' CHECK (recurrence IN ('weekly','daily','biweekly')),
  anchor_date TEXT NULL,
  time        TEXT NOT NULL DEFAULT '',
  start_time  TEXT NULL,
  end_time    TEXT NULL,
  place       TEXT NULL,
  tch         TEXT NULL,
  mgr         TEXT NULL,
  cap         INTEGER NOT NULL CHECK (cap >= 0),
  enr         INTEGER NOT NULL DEFAULT 0 CHECK (enr >= 0),
  wait        INTEGER NOT NULL DEFAULT 0 CHECK (wait >= 0),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ⚠️ 자연키 인덱스 (수업명, 요일, 시간) — **끝내 만들지 않기로 했다** (2026-09-02).
--   이유가 사라졌다. 엑셀 반입에 자연키가 필요했던 것은 "파일에 수업 id 가 없다" 는 전제 때문인데,
--   폴더로 내보내는 파일의 첫 열이 **수업ID** 가 되면서 그 전제가 없어졌다. 되읽기는 그 id 로
--   UPSERT 하고(worker/src/catalog.js), id 가 빈 줄만 새 수업으로 만든다.
--   그래서 아래 UNIQUE 는 이득 없이 위험만 남는다 — 같은 이름·요일·시간의 A반/B반을 한 행으로
--   합쳐 버린다. 넣지 말 것.
-- CREATE UNIQUE INDEX IF NOT EXISTS ux_classes_natural ON classes(name, day, time);

-- ── 강사 코드 ────────────────────────────────────────────────────────────────
-- code 의 UNIQUE 는 이 DB 안, 즉 **이 기관 안**에서의 유일성이다. 기관마다 DB 가 다르므로
-- 다른 기관이 같은 여섯 자리를 쓰는 것은 아무 문제가 되지 않는다(코드 공간을 나눠 쓰지 않는다).
CREATE TABLE IF NOT EXISTS instructor_codes (
  class_id   TEXT NOT NULL PRIMARY KEY REFERENCES classes(id) ON DELETE CASCADE,
  code       TEXT NOT NULL UNIQUE,
  issued_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d','now')),
  exp        TEXT NULL
);

-- ── 회원(이 기관 안의 식별자) ────────────────────────────────────────────────
-- ★ 2026-09-11 — name 은 **평문이 아니다.** 봉투 암호문(AES-256-GCM)이 들어간다.
--   PM 확정: "서버에는 이름 실명이 없이, 기관에서 관리자와 사용자만 이름을 볼 수 있도록
--   하고, 서버에 이름이 올라올 때는 암호/복호화 상태 또는 회원번호 ID 기준으로 구분할
--   수 있도록 해야 한다."
--
--   형식        v1.<iv(b64url)>.<ct(b64url)>       — src/namebox.js
--   열쇠        워커 시크릿 NAME_KEK (DB 밖에 있다. D1 덤프만으로는 못 푼다)
--   AAD         tc-name:<기관ID>:<회원번호>        — 다른 회원 행이나 다른 기관 DB 로
--               암호문을 옮겨 심으면 복호가 그 자리에서 실패한다
--
--   ⚠️ 이 칸을 **SQL 로 정렬하지 말 것**(옛 `ORDER BY m.name` 은 지웠다). 암호문을
--      정렬하면 뜻 없는 순서가 나온다. 가나다순은 복호한 뒤 namebox.js openNames 가 매긴다.
--   ⚠️ 이 칸에 평문을 넣지 말 것. 쓰는 경로는 catalog.js upsertRoster 하나뿐이고, 그
--      함수는 열쇠가 없으면 **평문으로 떨어지는 대신 503 으로 거절한다.** 폴백을 하나라도
--      만들면 그 경로로 평문이 다시 쌓이고 개인정보처리방침이 거짓이 된다.
--   ⚠️ 되살리는 경로도 하나뿐이다 — attendance.js 의 출석부 조회. 그 요청은 강사코드
--      또는 관리자 로그인을 이미 통과했다. 그 밖의 어디에도 이름이 나가지 않는다
--      (반출 API 는 애초에 회원번호만 내보낸다 — export.js).
--   ⚠️ 이관 전 평문 행은 봉투가 없으므로 그대로 읽힌다(전환기 분기 · namebox.js).
--      `GET /api/admin/member-names/status` 의 평문 값이 0 이 되면 그 분기를 지운다.
CREATE TABLE IF NOT EXISTS members (
  member_no             TEXT NOT NULL PRIMARY KEY,
  name                  TEXT NOT NULL,   -- 봉투 암호문. 위 주석을 반드시 읽을 것
  -- ★ 아래 두 칸은 **쓰이지 않는다**(2026-09-11 확인 — 워커에 참조 구문 0건).
  --   phone 은 어떤 코드도 읽거나 쓰지 않고, 2026-09-10 실측으로 199/199 NULL 이었다.
  --   문자 수신번호는 발송 시점에 기관 PC 가 요청 본문(messages[].to)으로 보내며
  --   서버에 기록되지 않는다(sms.js). phone_tail 은 출석부 조회가 관리자에게만
  --   내려보내지만 채우는 코드가 없어 늘 NULL 이다.
  --   ⚠️ 여기에 번호를 넣기 시작하지 말 것 — 개인정보처리방침 제5조는 "전화번호는
  --      서버에 저장되지 않습니다" 라고 고지하고 있다. 넣는 순간 그 고지가 거짓이 된다.
  --      필요해지면 방침을 먼저 고치고, 이름과 같은 봉투를 씌울 것.
  phone                 TEXT NULL,
  phone_tail            TEXT NULL,
  consent_confirmed     INTEGER NOT NULL DEFAULT 0 CHECK (consent_confirmed IN (0,1)),
  consent_confirmed_at  TEXT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ── 등록 ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS enrollments (
  id          INTEGER PRIMARY KEY,
  class_id    TEXT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  member_no   TEXT NOT NULL REFERENCES members(member_no),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (class_id, member_no)
);

-- ── 출결 ─────────────────────────────────────────────────────────────────────
-- ★ 참여자 이름은 이 표에 한 칸도 없다(2026-09-01 확인). 사람은 enrollment_id → member_no 로만
--   가리키고, 실명 결합은 담당자 PC 의 로컬 프로그램 안에서만 일어난다.
--   recorded_by 는 **기록한 사람**(직원 이메일 또는 강사코드 진입 표시)이지 참여자가 아니다.
CREATE TABLE IF NOT EXISTS attendance (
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
-- ★ 2026-11-11 [1-1 후속] 유일 키에 날짜를 넣었다(예전 UNIQUE(enrollment_id, round_no)).
--   매주 수업의 같은 주 보강은 회차 번호가 정규 수업과 같다 — 날짜가 달라 이제 행이 따로 남는다.
--   이미 도는 DB 는 migrate-d1-attendance-makeup.sql(표 다시 만들기)로 옮긴다.
--   session_date NULL 인 옛 행은 그대로 둔다(SQLite 는 NULL 을 서로 다르게 본다 — 새 쓰기는 언제나 날짜가 있다).
-- 로컬 동기화 내보내기(export.js)는 recorded_at 을 커서로 훑는다(since 이후만, 오름차순).
-- 그 질의가 전체 스캔이 되지 않도록 커서 컬럼에만 인덱스를 둔다.
CREATE INDEX IF NOT EXISTS ix_attendance_recorded_at ON attendance (recorded_at);

-- ── 사전 결석계 제출 유무(사유 내용은 보관하지 않는다 — D25) ──────────────────
CREATE TABLE IF NOT EXISTS absence_notices (
  id            INTEGER PRIMARY KEY,
  class_id      TEXT NOT NULL REFERENCES classes(id),
  member_no     TEXT NOT NULL REFERENCES members(member_no),
  session_date  TEXT NOT NULL,
  submitted_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  method        TEXT NULL,
  UNIQUE (class_id, member_no, session_date)
);

-- ── 결석 개입 기록(담당자 사후 조치 · 코드만 · 자유 텍스트 없음) ─────────────
-- "이 사람의 이 날 이 수업 결석에 대해 담당자가 무엇을 했나(코드 한 단어)".
-- ★ 위 absence_notices 와 별표다 — 그쪽은 어르신 본인이 결석 **전** 제출(한 결석에 1건),
--   이쪽은 담당자가 결석 **후** 조치(한 결석에 여러 줄이 정상 · UNIQUE 없음).
-- ★ attendance.id 를 참조하지 않는다 — C2 정정이 attendance 행 삭제라, FK 를 걸면
--   "전화했다"는 사실이 함께 사라진다. 결석계와 같은 자연키로 붙인다.
-- ★ action 에 CHECK 를 두지 않는다(어휘가 바뀔 때 SQLite 표 재생성 회피).
--   화이트리스트는 워커(interventions.js VALID_ACTION)가 막는 것이 유일한 방어선이다.
-- ★ reasons 는 **코드만** 담는다(쉼표 이음). 어휘는 워커 VALID_REASON 이고 밖의 토큰은 400 이라
--   이 칸에 문장이 들어갈 수 없다. 타입이 TEXT 인 것은 SQLite 에 열거형이 없기 때문이다.
--   ⚠️ 여기에 memo·note·특이사항 같은 칸을 더하지 말 것 — 그것이 자유 텍스트다.
-- ★ 자유 텍스트 컬럼이 없고 앞으로도 두지 않는다 — 2026-09-08 PM 확정(메모 서버 보관안 폐기).
--   통화 내용은 담당자 PC 의 `연락메모.csv` 에만 쌓인다. 여기에 TEXT 칸을 더하는 것은 결정을
--   뒤집는 일이다.
-- 이미 만들어진 기관 DB 에는 sql/migrate-d1-add-interventions.sql 로 같은 3문을 건다.
CREATE TABLE IF NOT EXISTS absence_interventions (
  id            INTEGER PRIMARY KEY,
  class_id      TEXT    NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  member_no     TEXT    NOT NULL REFERENCES members(member_no),
  session_date  TEXT    NOT NULL CHECK (session_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  action        TEXT    NOT NULL,
  reasons       TEXT    NULL,
  recorded_by   TEXT    NOT NULL,
  recorded_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at    TEXT    NULL,
  row_version   INTEGER NOT NULL DEFAULT 1
);
-- 로컬 동기화 내보내기(export.js)의 커서 컬럼 — 삭제까지 포함한 모든 변경이 updated_at 을 민다.
CREATE INDEX IF NOT EXISTS ix_absence_interventions_updated_at ON absence_interventions (updated_at);
-- "이 결석에 개입이 있나" 조회 축(화면 t2·t3 · 에이전트 결합 키와 같은 세 값).
CREATE INDEX IF NOT EXISTS ix_absence_interventions_key ON absence_interventions (class_id, member_no, session_date);

-- ── SMS 계열 4개 표 — 만들지 않는다 (2026-09-01) ─────────────────────────────
-- notification_outbox · notification_audit · sms_credit_balance · sms_credit_ledger.
-- 워커의 어느 라우트도 아직 쓰지 않는다(NCP 계정 없음). 검증할 수 없는 표를 늘리지 않는다.
-- SMS 를 켤 때는 git 이력의 옛 정의를 그대로 되살리면 된다 — DB 가 기관마다 하나라
-- sms_credit_balance 의 단일 행 구조(CHECK (id = 1))도 손댈 필요가 없다.

-- ═══════════════════════════════════════════════════════════════════════════
-- code_attempts — 강사 코드 입력 시도 기록 (2026-09-01)
--
-- 강사는 로그인하지 않고 코드만으로 들어온다(POST /api/public/:slug/instructor-codes/session).
-- 로그인 없이 열리는 유일한 창구라 여기만 무차별 대입에 노출되므로, 10분 창 안의
-- **실패 횟수**를 IP·수업별로 세어 막는다. 성공은 세지 않는다.
--
-- IP 는 이 목적으로만 쓰고 1시간이 지나면 지운다(코드가 성공/실패할 때마다 함께 청소).
-- 참여자 정보는 한 줄도 들어가지 않는다.
--
-- 이 표는 기관 DB 안에 있으므로 시도 횟수는 기관 단위로 센다 — 기관마다 DB 가 따로인
--    격리 구조의 당연한 귀결이다. 여러 기관에 걸친 전역 차단은 애플리케이션 층이 아니라
--    Cloudflare 의 Rate Limiting(엣지)에서 잡는다. 계층을 나눠 둔 것이 제자리다.
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS code_attempts (
  ip        TEXT    NOT NULL,
  class_id  TEXT    NOT NULL,
  at        TEXT    NOT NULL,          -- ISO8601 (UTC)
  ok        INTEGER NOT NULL DEFAULT 0 -- 1 = 성공(세지 않음) · 0 = 실패
);
CREATE INDEX IF NOT EXISTS ix_code_attempts_at    ON code_attempts (at);
CREATE INDEX IF NOT EXISTS ix_code_attempts_ip    ON code_attempts (ip, at);
CREATE INDEX IF NOT EXISTS ix_code_attempts_class ON code_attempts (class_id, at);

-- ═══════════════════════════════════════════════════════════════════════════
-- sync_status — 기관 담당자 PC 의 "로컬 동기화 프로그램" 이 살아 있는지 한 줄로 보여 준다.
--
-- 그 프로그램은 1시간마다 GET /api/export/attendance 로 **가명 출결**(회원번호·수업명·
-- 회차·날짜·상태)만 받아, PC 안의 로컬 회원명부와 결합해 실명 출석부를 만든다.
-- 서버에는 전화번호가 없고, 그 응답에도 이름이 들어가지 않는다.
--
-- ★ 인증에 쓰는 **동기화 키(sync_keys)는 이 파일에 없다.** 컨트롤 DB 에 있다(schema-control.sql).
--   이유: 키 하나만 들고 오는 요청에서 "이 키가 어느 기관인가" 를 먼저 알아내야 어느 D1
--   바인딩을 쓸지 정할 수 있다. 키가 기관 DB 안에 있으면 그걸 알아내려고 전 기관 DB 를
--   훑어야 하고, 그것은 하면 안 되는 짓이다(남의 기관 DB 를 매 요청 여는 셈).
--
-- 이력을 쌓지 않는 것이 의도다 — 필요한 것은 "지금 돌고 있나"뿐이고, 쌓아 두면 기관 PC 의
-- 접속 이력을 서버가 계속 들고 있게 된다. error 는 프로그램이 보낸 문구라 사람 정보가 섞일 수
-- 있어, 애플리케이션에서 길이를 자르고 다음 하트비트가 그대로 덮어쓴다.
-- "rows" 는 SQLite 키워드(ROWS)와 겹쳐 항상 따옴표로 쓴다.
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS sync_status (
  -- DB 가 기관마다 하나라 이 표도 한 줄이면 충분하다. CHECK 로 두 줄이 되는 것을 막는다.
  id          INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  last_at     TEXT    NULL,                     -- 프로그램이 알려 온 마지막 동기화 시각(ISO, UTC 로 정규화)
  "rows"      INTEGER NOT NULL DEFAULT 0,       -- 그때 받아 간 건수
  error       TEXT    NOT NULL DEFAULT '',      -- 마지막 오류(없으면 빈 문자열)
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ═══ 문자 발송 규칙 · 직원 알림(웹 푸시) · 자동발송 상태 (2026-09-09) ══════════
-- 관리 › [알림] 탭이 쓰고, 담당자 PC 프로그램이 받아 간다. 이행 파일과 같은 내용이며
-- 근거·적용법은 migrate-d1-add-sms-policy.sql 머리말에 있다.
-- ── 발송 규칙 (한 행) ────────────────────────────────────────────────────────
-- DB 자체가 기관 하나이므로 기관을 구분하는 컬럼이 없다 — sync_status 와 같은 모양이다.
--
-- ★ 값 범위(delay_min 60~1440 등)를 CHECK 로 걸지 않은 것은 의도다. 범위는 정책이라
--   바뀌고, 바뀔 때마다 표를 다시 만들 수는 없다. 검증은 워커 상수(sms.js POLICY_LIMITS)와
--   에이전트 settings.mjs 허용표가 한다 — 그 둘은 **같은 값이어야 한다**(설계서 §8 대조표).
--   0/1 뿐인 값에만 CHECK 를 건다. 그건 정책이 아니라 자료형이다.
CREATE TABLE IF NOT EXISTS sms_policy (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  -- 자동발송 장치 스위치. 켜는 곳은 관리 › 문자 탭 하나다(끄는 곳은 담당자 PC 에도 있다).
  auto_on        INTEGER NOT NULL DEFAULT 0 CHECK (auto_on IN (0,1)),
  -- ★ 기준시각은 attendance.recorded_at = 강사가 [수업 종료·출석체크 제출]을 누른 시각이다.
  --   결석이 '일어난' 시각이 아니라 '저장된' 시각이다. 90 = 1시간 30분(2026-09-09 PM 확정).
  delay_min      INTEGER NOT NULL DEFAULT 90,
  -- 발송금지 구간(KST 시 단위 0~23). 21~8 은 밤에 어르신께 문자가 가지 않게 하는 값이다.
  -- ★ 시(hour) 단위인 것은 담당자 PC 프로그램 auto.mjs 발송금지중() 이 정수 시로만 판정하기
  --   때문이다. 분 단위를 받으면 저장은 되고 동작은 안 한다 — 화면도 시 단위로 받아야 한다.
  quiet_from     INTEGER NOT NULL DEFAULT 21,
  quiet_to       INTEGER NOT NULL DEFAULT 8,
  daily_max      INTEGER NOT NULL DEFAULT 50,
  -- ★ 자동발송이 쓸 문구의 '값' 이다. sms_templates.id 를 가리키는 FK 가 **아니다.**
  --   참조로 두면 관리자가 그 템플릿을 지운 날 자동발송이 조용히 빈 문구를 보낸다.
  --   알림 탭에서 템플릿을 고르면 그 순간 본문이 여기로 복사된다.
  tpl_absence    TEXT    NOT NULL,
  -- ── 직원 즉시 알림 (웹 푸시) ─────────────────────────────────────────────
  -- 결석이 저장되면 서버가 등록된 기기로 **깨우기 신호**를 보낸다. 담당자 PC 와 무관하고
  -- (참여자 문자 자동발송과 다른 점이다) 요금도 없다.
  -- ★ 받는 주소 칸이 없는 것에 유의 — 기기 구독은 아래 push_subscriptions 표가 들고 있다.
  --   직원이 자기 폰·PC 에서 [알림 받기]를 눌러야 생기는 값이라 관리자가 대신 적을 수 없다.
  -- ★ '알림에 이름 포함' 스위치는 **일부러 만들지 않았다**(2026-09-09 PM 확정).
  --   애초에 알림에 본문을 싣지 않으므로(payload-less) 실을 자리 자체가 없다.
  staff_push_on  INTEGER NOT NULL DEFAULT 0 CHECK (staff_push_on IN (0,1)),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by     TEXT    NULL           -- 바꾼 관리자 이메일(감사용)
);

-- 기본 한 행. 이미 있으면 건드리지 않는다 — 재적용이 관리자가 바꾼 값을 되돌리면 안 된다.
INSERT OR IGNORE INTO sms_policy (id, tpl_absence)
VALUES (1, '{이름} 님, 오늘 {수업} 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.');

-- ── 문구 템플릿 ─────────────────────────────────────────────────────────────
-- 관리자가 알림 탭에서 만들고, 문자 탭의 [결석자 발송]·[임의 발송]에서 골라 쓴다.
-- 담당자 PC 로는 내려보내지 않는다 — 자동발송이 쓰는 문구는 sms_policy.tpl_absence 하나뿐이고,
-- 목록은 사람이 화면에서 고르는 물건이다. 안 쓰는 값을 그 PC 파일에 쌓지 않는다.
CREATE TABLE IF NOT EXISTS sms_templates (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  body       TEXT    NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ix_sms_templates_sort ON sms_templates(sort, id);

-- ── 직원 알림 중복 방지 ─────────────────────────────────────────────────────
-- 회차 하나에 알림 한 번. 강사가 [제출]을 두 번 눌러도 두 번 울리지 않는다.
--
-- ★ absent_key 는 그 회차 결석 회원번호를 정렬해 이은 문자열의 SHA-256 이다.
--   회원번호를 그대로 담지 않는 것은 의도다 — 이 표의 용도는 "직전과 같은가" 뿐이고,
--   누가 결석했는지는 attendance 가 이미 알고 있다. 같은 사실을 두 곳에 두지 않는다.
-- ★ 결석자가 정정으로 **바뀌면** 키가 달라져 한 번 더 울린다. 그것이 맞다 —
--   직원은 정정을 알아야 한다.
CREATE TABLE IF NOT EXISTS staff_notified (
  class_id     TEXT NOT NULL,
  session_date TEXT NOT NULL,
  absent_key   TEXT NOT NULL,
  sent_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (class_id, session_date)
);

-- ── 알림 받는 기기 (웹 푸시 구독) ───────────────────────────────────────────
-- 직원이 자기 폰·PC 에서 [알림 받기]를 누르면 한 줄이 생긴다.
--
-- ★ **기기 암호키(p256dh·auth)를 저장하지 않는다.** 본문 없는 푸시(깨우기 신호만)라
--   암호화할 것이 없기 때문이다. 필요 없는 비밀을 두지 않는 것이 가장 확실한 보호다.
--   ⚠️ 나중에 알림에 내용을 실으려면 그 두 칸이 필요해진다 — 그때는 컬럼을 더하는 일이
--     아니라 "알림에 참여자 정보를 싣는다" 는 결정부터 다시 받아야 한다.
-- ★ endpoint 자체가 특정 기기를 가리키는 식별자다. 로그에 남기지 않는다(push.js).
-- ★ email 은 "누가 등록했나" 다. 자기 기기 목록만 화면에 보여 주는 데 쓴다 —
--   관리자라도 남의 기기 목록을 볼 이유가 없다.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint    TEXT NOT NULL PRIMARY KEY,   -- 푸시 서버 주소(브라우저가 준다)
  label       TEXT NULL,                   -- 사람이 알아볼 이름("사무실 PC" 등 · 40자)
  email       TEXT NULL,                   -- 등록한 관리자
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- ── 자동발송 장치 상태 (한 행) ──────────────────────────────────────────────
-- 담당자 PC 프로그램이 하트비트에 실어 보내는 값. 관리 › 문자 탭의 [자동 발송 장치] 카드가
-- 이것을 읽어 "지금 진짜로 돌고 있나" 를 보여 준다.
--
-- ★ 왜 sync_status 에 컬럼을 붙이지 않고 표를 따로 두었나 — ALTER TABLE ADD COLUMN 은
--   두 번째 적용에서 "duplicate column name" 으로 **파일 전체를 죽인다**(add-slug 전례).
--   표를 따로 두면 이 이행 파일이 몇 번이든 안전해진다. 하트비트가 upsert 두 번을 하는
--   비용은 1시간에 한 번이라 무시할 수 있다.
-- ★ reason 에는 프로그램이 만든 문구가 들어온다. 워커가 저장 직전에 길이를 자르고
--   \d{9,11} 을 마스킹한다 — SENS 오류 원문이 참여자 전화번호를 물고 들어온 전례가 있다
--   (2026-09-07 markSmsError 결함). 같은 실수를 같은 파일에서 두 번 하지 않는다.
CREATE TABLE IF NOT EXISTS auto_status (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  auto_on     INTEGER NOT NULL DEFAULT 0 CHECK (auto_on IN (0,1)),  -- 그 PC 가 실제로 켜져 있다고 보고한 값
  local_stop  INTEGER NOT NULL DEFAULT 0 CHECK (local_stop IN (0,1)),-- 담당자가 그 PC 에서 비상 정지했나
  last_at     TEXT    NULL,      -- 마지막 자동점검 시각
  sent_today  INTEGER NOT NULL DEFAULT 0,
  reason      TEXT    NULL,      -- 마지막 결과 한 줄(마스킹됨)
  updated_at  TEXT    NULL
);
INSERT OR IGNORE INTO auto_status (id) VALUES (1);

-- ── 자동발송 기록 (하루 상한 · 중복 방지) ───────────────────────────────────
-- POST /api/sms/send-auto 가 실제로 내보낸 건만 쌓는다.
--
-- ★ 왜 서버가 세는가 — 이 라우트는 **동기화 키**로 열린다. 그 키는 그전까지 읽기 전용이라
--   새어도 "가명 출결이 샌다" 였지만, 발송이 붙으면 "문자가 나간다" 가 된다(기관 요금 ·
--   수신자 피해 · 되돌릴 수 없음). 담당자 PC 가 보낸 숫자를 믿고 상한을 재면 그 방어가
--   그 PC 안에만 있는 셈이라 아무것도 막지 못한다. 상한은 **서버가 자기 기록으로** 센다.
-- ★ (수업·회원·날짜) 가 PK 라 같은 결석에 두 번 보내지지 않는다 — 그 PC 의 '보낸것' 기록이
--   지워지거나 재설치돼도 서버가 막는다.
-- ★ **전화번호도 문구도 남기지 않는다.** 여기 필요한 것은 '몇 건인가 · 누구에게 이미
--   보냈나' 뿐이다. 이 DB 에 참여자 번호를 새로 들이지 않는다(D31).
-- ★ sent_date 는 KST 날짜다(worker/src/sms.js kstToday). UTC 로 재면 자정 뒤 아홉 시간 동안
--   어제 날짜로 세어 하루 상한이 두 배가 된다.
CREATE TABLE IF NOT EXISTS auto_sent_log (
  class_id     TEXT NOT NULL,
  member_no    TEXT NOT NULL,
  session_date TEXT NOT NULL,
  sent_date    TEXT NOT NULL,          -- KST 기준 발송일 (하루 상한 집계 키)
  sent_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (class_id, member_no, session_date)
);
CREATE INDEX IF NOT EXISTS ix_auto_sent_log_date ON auto_sent_log(sent_date);

-- ── 학사일정 (학기 · 방학 · 수업별 예외) ───────────────────────────────────
-- 출석부의 날짜 판정이 보는 값이다: 학기 기간 밖과 방학 구간에는 회차를 만들지 않는다.
-- 판정 자체는 화면(deploy/index.html termAllows)이 하고, 여기는 그 값의 정본 자리다.
-- 이행 파일: sql/migrate-d1-terms.sql (2026-09-16) · 워커: worker/src/terms.js
--
-- ★ 수업별 예외를 classes 에 컬럼으로 붙이지 않은 이유 — ALTER TABLE ADD COLUMN 은 두 번째
--   적용에서 "duplicate column name" 으로 이행 파일 전체를 죽인다(migrate-control-add-slug
--   전례). 표를 따로 두면 이행이 몇 번이든 안전하다. auto_status 가 sync_status 에 컬럼을
--   붙이지 않고 따로 선 것과 같은 판단이다.
-- ★ 기간의 형식·전후관계·학기끼리의 겹침을 CHECK 로 걸지 않은 것은 의도다. 같은 규칙을
--   화면(validateTermCalendar)과 워커(terms.js normalizeTermCalendar)가 이미 본다 —
--   표에 또 적으면 어긋날 자리가 하나 더 늘어난다. 자료형(scope 의 두 값)만 CHECK 로 건다.
CREATE TABLE IF NOT EXISTS terms (
  id         TEXT    NOT NULL PRIMARY KEY,   -- 화면이 만든 문자열(tm1, tm2 …)을 그대로 쓴다
  name       TEXT    NOT NULL,
  start_date TEXT    NOT NULL,               -- YYYY-MM-DD
  end_date   TEXT    NOT NULL,               -- YYYY-MM-DD
  sort       INTEGER NOT NULL DEFAULT 0,     -- 관리자가 넣은 차례(날짜 순이 아니다)
  updated_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ix_terms_sort ON terms(sort, id);

-- 기관 공통 학기를 쓰지 않고 자기 기간을 갖는 수업. 있으면 기관 공통보다 언제나 우선한다.
-- ★ classes(id) 로의 FOREIGN KEY 를 일부러 걸지 않았다 — D1 은 외래키 강제가 기본으로 꺼져
--   있어 지켜지지 않는 약속이 된다. 대신 PUT /api/terms 가 저장할 때마다 classes 에 없는
--   class_id 를 넣지 않는다(terms.js writeTermCalendar 의 EXISTS 조건).
CREATE TABLE IF NOT EXISTS class_terms (
  class_id   TEXT NOT NULL PRIMARY KEY,
  start_date TEXT NOT NULL,
  end_date   TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- 학기의 방학과 수업별 예외의 방학이 같은 표에 있다 — 모양이 같고 판정하는 코드도 하나다.
-- scope='term' 이면 owner_id 는 terms.id, 'class' 면 classes.id 다.
CREATE TABLE IF NOT EXISTS term_breaks (
  id         INTEGER PRIMARY KEY,
  scope      TEXT    NOT NULL CHECK (scope IN ('term','class')),
  owner_id   TEXT    NOT NULL,
  name       TEXT    NOT NULL DEFAULT '',
  start_date TEXT    NOT NULL,
  end_date   TEXT    NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_term_breaks_owner ON term_breaks(scope, owner_id, sort, id);

-- ═══════════════════════════════════════════════════════════════════════════
-- ★ 2026-10-13 PC 원본 전환 — 받은편지함·동기화 상태·멱등 기록·조회 대행·수업 종료 이관·정리 이력.
--   이미 만들어진 기관 DB 에는 sql/migrate-d1-pc-sync.sql 로 같은 문을 건다(test/pcsync-schema-test.mjs 가 드리프트를 잡는다).
--   data_mode='server'(컨트롤 DB) 기관은 이 표들을 열지 않는다 — 비어 있어도 아무 동작도 바뀌지 않는다.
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

-- ── 학기 정리 제안(§3 · server-retention · 2026-10-14) ───────────────────────
-- 정본은 migrate-d1-retention.sql 과 같은 DDL. commit 은 이 행이 있고·안 만료되고·terms_hash 가 지금 학기표와 같을 때만.
-- committed_run_id 가 차면 같은 제안의 재commit 은 그 run 을 돌려준다(멱등). 코드: worker/src/retention.js
CREATE TABLE IF NOT EXISTS retention_proposals (
  proposal_id       TEXT NOT NULL PRIMARY KEY,
  terms_hash        TEXT NOT NULL,
  keep_from         TEXT NOT NULL,
  as_of             TEXT NOT NULL,
  buckets           TEXT NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at        TEXT NOT NULL,
  committed_run_id  TEXT NULL
);
CREATE INDEX IF NOT EXISTS ix_retention_proposals_exp ON retention_proposals (expires_at);
-- ── 연결 분석 v2 (2026-10-13 · 설계안 §6-4 · Q10/Q19) ───────────────────────
-- 결과는 **한 행(id=1)** 뿐이다 — 새 결과가 이전 결과를 교체한다. 실행 이력·입력 스냅숏은 남기지 않는다.
-- 이미 도는 DB 에는 migrate-d1-analysis-v2.sql 로 건다(옛 analysis_runs 의 최신 1건을 옮기고, 옛 표 DROP 은 승인 후).
CREATE TABLE IF NOT EXISTS analysis_results (
  id           INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  month        TEXT    NOT NULL,
  term_id      TEXT    NULL,
  period_days  INTEGER NOT NULL CHECK (period_days IN (56,112,168)),
  mode         TEXT    NOT NULL CHECK (mode IN ('ai','rules','fallback')),
  source       TEXT    NOT NULL CHECK (source IN ('server','pc')),
  run_id       TEXT    NOT NULL,
  source_hash  TEXT    NOT NULL,
  result_json  TEXT    NOT NULL,
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS analysis_feedback (
  member_no   TEXT NOT NULL PRIMARY KEY,
  decision    TEXT NOT NULL CHECK (decision IN ('needed','not_needed','pending')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS analysis_actions (
  id           TEXT NOT NULL PRIMARY KEY,
  member_no    TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('유선연락','문자회신','대면','보류','이상없음')),
  recorded_by  TEXT NOT NULL,
  recorded_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (member_no, action)
);
CREATE INDEX IF NOT EXISTS ix_analysis_actions_member ON analysis_actions (member_no, recorded_at);
CREATE TABLE IF NOT EXISTS analysis_quota (
  id            INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  day           TEXT    NOT NULL,
  runs          INTEGER NOT NULL DEFAULT 0,
  running_hash  TEXT    NULL,
  running_at    TEXT    NULL
);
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
