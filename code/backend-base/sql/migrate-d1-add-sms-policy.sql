-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 — 기관 D1 에 「문자 발송 규칙」 표를 붙인다 (2026-09-09)
--
-- 왜 필요한가: 관리 콘솔의 자동발송 규칙·문구 템플릿이 그동안 **담당자 브라우저
-- localStorage 에만** 저장됐다(STORE.write({push})). 서버에도, 담당자 PC 프로그램에도
-- 전달되지 않아 화면에서 무엇을 켜도 실제 발송은 옛 config.json 값으로 돌았다.
-- 이 표들이 그 규칙의 **정본** 자리다 — 알림 탭이 여기 쓰고, 담당자 PC 가 여기서 받아 간다.
--
-- 설계 근거: reports/20260909-문자알림-재배치-설계.md
--
-- ★ 두 번, 세 번 걸어도 안전하다. 이 파일에는 ALTER TABLE 이 **한 줄도 없다** —
--   전부 CREATE TABLE IF NOT EXISTS 와 INSERT OR IGNORE 다. 같은 폴더의
--   migrate-control-add-slug.sql 이 ALTER TABLE ADD COLUMN 이어서 두 번째 적용에서
--   "duplicate column name" 으로 **파일 전체가 죽었던** 전례가 있다. 그래서 여기서는
--   sync_status 에 컬럼을 붙이는 대신 auto_status 표를 따로 두었다(아래 주석 참고).
--
-- 적용:
--   cd backend-base/worker
--   npx wrangler d1 execute todaysconnection-pwa --remote --file=../sql/migrate-d1-add-sms-policy.sql
--
-- 확인 (★ LIKE 앞뒤에 % 를 모두 붙일 것 — 인덱스 이름은 ix_ 로 시작한다):
--   SELECT type, name FROM sqlite_master
--    WHERE name LIKE '%sms_policy%' OR name LIKE '%sms_templates%'
--       OR name LIKE '%staff_notified%' OR name LIKE '%push_subscriptions%'
--       OR name LIKE '%auto_status%' OR name LIKE '%auto_sent_log%';
--   SELECT id, delay_min, quiet_from, quiet_to, daily_max FROM sms_policy;   -- 1행 · 90/21/8/50
-- ═══════════════════════════════════════════════════════════════════════════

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
