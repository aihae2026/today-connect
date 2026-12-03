-- ═══════════════════════════════════════════════════════════════════════════
-- 컨트롤 DB 스키마 — Cloudflare D1 `todaysconnection-pwa-control`
--
-- D31(PM 명시적 확정): "기관 데이터가 한곳에 보관되거나 섞이면 절대 안 된다."
-- 이 DB 에는 **참여자 데이터가 한 줄도 들어가지 않는다.** 회원·출결·수업·전화번호 금지.
-- 여기 있는 것은 오직 "어느 도메인이 어느 기관이고, 그 기관의 관리자는 누구인가" 뿐이다.
--
-- 기관마다의 실제 데이터(회원·출결·수업)는 **기관마다 따로 만든 D1**에 들어간다
-- (2026-09-01 PM 확정 · D31). 이 DB 에는 그 데이터가 한 줄도 없고, 반대로 기관 DB 에는
-- 기관을 구분하는 컬럼이 한 칸도 없다 — DB 자체가 기관 하나이기 때문이다.
-- 어느 기관이 어느 D1 인가는 wrangler.toml 의 `DB_<슬러그대문자>` 바인딩이 정하고,
-- worker/src/db.js 가 아래 slug 로 그 바인딩을 고른다. 기관 DB 스키마는 sql/schema-d1.sql.
--
-- 적용:
--   cd backend-base/worker
--   npx wrangler d1 execute todaysconnection-pwa-control --remote --file=../sql/schema-control.sql
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 기관 ────────────────────────────────────────────────────────────────────
-- 생성 절차(2026-08-31 PM 확정):
--   ① 개발자 모드가 도메인을 등록한다 → status='pending', name 은 비어 있다
--   ② 그 도메인으로 처음 로그인한 사람이 기관명·로고를 입력한다 → status='active',
--      동시에 그 사람이 institution_admins 에 들어가 이 기관의 첫 관리자가 된다
--   ③ 이후 같은 도메인으로 로그인하는 사람은 전부 이 기관에 묶인다
-- 등록되지 않은 도메인은 로그인 자체가 거부된다(아무나 기관을 만들 수 없다).
CREATE TABLE IF NOT EXISTS institutions (
  id            INTEGER PRIMARY KEY,
  domain        TEXT    NOT NULL COLLATE NOCASE,   -- "yhsenior.or.kr" (@ 없이, 소문자)
  -- 기관마다 주소를 하나씩 준다(2026-09-01 PM 확정). 예: https://…pages.dev/yh
  -- 로그인 **전에는** 이 값만으로 기관이 갈린다 — 이 컬럼이 없으면 공개 라우트(오늘의 수업·
  -- 강사 코드)는 어느 기관인지 알 방법이 아예 없다. domain 과는 별개 값이다
  -- (yhsenior.or.kr → yh). 도메인을 바꿔도 주소는 그대로 둘 수 있어야 하기 때문이다.
  --
  -- ★ 이 값이 곧 **그 기관 D1 바인딩의 이름**이다: slug 'yh' → wrangler.toml 의 DB_YH.
  --   그래서 두 가지가 절대 규칙이 된다 —
  --     ① slug 를 바꾸면 wrangler.toml 의 바인딩 이름도 같이 바꿔 재배포해야 한다.
  --        안 바꾸면 그 기관은 503 으로 막힌다(조용히 다른 DB 로 가지는 않는다 — db.js).
  --     ② **쓰던 slug 를 다른 기관에 다시 주지 않는다.** 옛 바인딩이 남아 있으면 새 기관이
  --        옛 기관 DB 에 그대로 쓰게 된다. 이 사고를 막으려고 기관 행을 물리 삭제하지 않고
  --        status='suspended' 로만 내린다(control.js 의 deleteInstitution).
  -- NULL 이면 아직 주소를 안 준 기관이고, 그 기관은 공개 경로로도 데이터 경로로도 열리지 않는다.
  slug          TEXT    COLLATE NOCASE,
  name          TEXT,                              -- 최초 관리자가 채운다. NULL = 아직 미설정
  logo_mime     TEXT,                              -- "image/png" 등
  logo_data     TEXT,                              -- base64 본문(data URI 접두사 제외)
  status        TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','active','suspended')),
  registered_by TEXT    NOT NULL,                  -- 도메인을 등록한 개발자 이메일
  named_by      TEXT,                              -- 기관명을 채운 최초 관리자 이메일
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  -- D1 에 자동증가 타입이 없어 앱이 UPDATE 시 직접 +1 한다 (기존 attendance 와 같은 방식)
  row_version   INTEGER NOT NULL DEFAULT 1,
  -- ★ 2026-09-08 — 이 기관이 어느 Microsoft 조직(Entra 테넌트)에 속하는가.
  --   앱이 다중테넌트가 되면서 "이메일 도메인이 맞다" 만으로는 부족해졌다. 남의 조직이 같은
  --   도메인을 자기 테넌트에 등록하면 그 조직 계정이 이 기관 사람으로 보이기 때문이다.
  --   도메인 등록 시 login.microsoftonline.com/{domain}/v2.0/.well-known 에서 자동 조회한다.
  --   NULL = Entra 를 쓰지 않는 기관(Google·초대 전용)이거나 조회 실패 → 그 기관의 첫
  --   Microsoft 로그인 때 자동으로 묶고 감사에 institution.bind-tenant 로 남긴다.
  entra_tenant_id TEXT COLLATE NOCASE,
  -- ★ 2026-09-16 — 이 기관 **강사 화면 글씨 크기의 기본값**(보통 1배 · 크게 1.5배 · 아주 크게 2배).
  --   강사가 기기에서 누르는 값(localStorage `todaysconnection.ui.v1`)과는 다른 층이다 —
  --   여기 있는 것은 "그 기관에 처음 들어온 기기가 무엇으로 시작하는가" 이고, 관리자가
  --   관리 설정에서 바꾼다(PUT /api/institution · institutions.js).
  --   기기 설정이 이기되, **관리자가 이 값을 바꾸면 모든 기기가 새 값으로 다시 맞춰진다**
  --   (기기가 "그때 본 기관 기본값" 을 함께 기억해 두고 달라지면 버린다 — deploy/index.html).
  --
  --   왜 기관 DB 가 아니라 여기인가: sync_keys · institution_sms 와 같은 사정이다. 참여자에
  --   관한 값이 아니라 기관 신원에 붙는 설정이고, 이 행은 이미 로그인 응답으로 내려가므로
  --   (control.js 의 publicInstitution) 새 API 도 새 조회도 필요 없다.
  --
  --   ⚠️ 이 값은 세 글자 중 하나만 들어간다. 화면의 세 단계(0·1·2)와 한 벌이므로 값을 늘리려면
  --     CHECK · control.js 의 TEXT_SIZES · deploy/index.html 의 TEXT_SIZE_CLASSES 를 함께 고친다.
  --   (이미 만들어진 컨트롤 DB 에 이 컬럼을 붙이는 것은 sql/migrate-control-add-text-size.sql
  --    이 한다 — ALTER 라 재적용이 안 되므로 여기 CREATE TABLE 과 갈라 두었다. slug 때와 같다.)
  text_size     TEXT    NOT NULL DEFAULT 'normal'
                CHECK (text_size IN ('normal','large','xlarge')),
  -- ★ 2026-09-17 · 2026-09-18 개정 — 이 기관 **앱 화면의 폭 상한**
  --   ('half' · '5:3' · '4:3' · '3:2' · 'none'). 기본값은 **'half'** 다.
  --
  --   ★ 'half' = 본문 폭이 **창 폭의 절반(50vw)** 이고 가운데 선다. 1025px 이상에서만 걸리고
  --     휴대폰·태블릿 세로에서는 아무것도 걸리지 않는다. 나머지 세 값과 달리 **높이를 보지
  --     않는다** — 그래서 deploy/index.html 의 APP_RATIO_WH 사전에는 'none' 과 마찬가지로
  --     들어 있지 않다(숫자 비가 아니라 뷰포트 폭 기준이기 때문이다).
  --     2026-09-17 에는 프런트 안에만 있던 토큰이었으나, 서버가 값을 내려보내는 순간 프런트
  --     기본값이 밀려나 어느 기관에도 걸리지 않았다. 그래서 정식 값으로 올렸다
  --     (이행: sql/migrate-control-app-ratio-half.sql — 표 재생성이다. CHECK 는 ALTER 로 못 바꾼다).
  --
  --   앱이 넓은 모니터에서 화면 끝까지 늘어지지 않고 **노트처럼 세로로 긴 모양**으로 가운데
  --   서게 하는 값이다. 값은 **세로:가로** 순서로 읽는다 — '5:3' 은 세로 5 · 가로 3 이고,
  --   CSS 는 그 역수(가로/세로 = 0.6)를 --app-wh 로 받아 폭 상한을
  --   min(기존 상한, calc(100dvh * 0.6)) 으로 건다(deploy/index.html).
  --   'none' 은 상한을 아예 걸지 않는다 = 이 기능이 생기기 전과 같은 화면.
  --
  --   ⚠️ **높이를 고정하지 않는다. 폭 상한만 건다.** aspect-ratio 로 높이까지 묶으면
  --     큰글씨(text_size='xlarge', --tscale 2배)와 강사 화면(height:100dvh)이 잘린다.
  --
  --   왜 기관 DB 가 아니라 여기인가: text_size 와 **글자 그대로 같은 사정**이다(바로 위 주석).
  --   참여자에 관한 값이 아니라 기관 신원에 붙는 화면 설정이고, 이 행은 이미 로그인 응답과
  --   로그인 전 공개 응답으로 내려간다. 그래서 두 설정은 control.js 에서 뼈대(instSetting)를
  --   **공유한다** — 목록·검증·탐침·퇴행을 두 벌 만들지 않았다.
  --
  --   ⚠️ 값을 늘리거나 바꾸려면 **세 곳을 함께** 고친다: 여기 CHECK · control.js 의 APP_RATIOS ·
  --     deploy/index.html 의 <select id="instAppRatio"> 옵션(순서까지 같아야 한다).
  --     APP_RATIO_WH 사전은 그 목록에서 'half' 와 'none' 을 뺀 것이다.
  --   (이미 만들어진 컨트롤 DB 에 이 컬럼을 **붙이는** 것은 sql/migrate-control-add-app-ratio.sql,
  --    그 뒤 'half' 를 값 목록에 **넣는** 것은 sql/migrate-control-app-ratio-half.sql 이 한다 —
  --    둘 다 재적용이 안 되므로 여기 CREATE TABLE 과 갈라 두었다. text_size 때와 같다.
  --    ⚠️ 두 이행 모두 text_size 이행과 달리 **거는 순간 기존 기관의 화면이 실제로 바뀐다.**)
  app_ratio     TEXT    NOT NULL DEFAULT 'half'
                CHECK (app_ratio IN ('half','5:3','4:3','3:2','none')),
  -- ★ 2026-10-13 — PC 원본 전환 상태(설계안 부록 E). 'server' 가 기본 = 지금 동작 그대로(새 코드 휴면).
  --   'pc-migrating' 부터 받은편지함(pc_outbox) 기록이 시작되고, 'pc' 에서 개입 기록이 서버를 떠난다.
  --   pc_install_id 는 이 기관의 원본 PC 설치 식별자(X-PC-Install 헤더와 대조). NULL = 다음 PC 요청에서 묶는다.
  --   (이미 만들어진 컨트롤 DB 에 붙이는 것은 sql/migrate-control-add-data-mode.sql — ALTER 라 갈라 두었다.
  --    migrate-control-app-ratio-half.sql 의 재생성 INSERT 목록에도 이 세 칸이 들어 있다 — 칸을 더하면 그쪽도 함께.)
  data_mode     TEXT    NOT NULL DEFAULT 'server'
                CHECK (data_mode IN ('server','pc-migrating','pc')),
  pc_install_id       TEXT NULL,
  pc_mode_changed_at  TEXT NULL,
  -- ★ 2026-10-14 — 기관별 접속 IP 고정(선택 · 기본 꺼짐). 켜지면 기관 관리자·운영자를 뺀 전원(담당자·강사 코드·원본 PC)이
  --   ip_allow(JSON 배열 · IPv4/IPv6 단일 또는 CIDR) 의 공인 IP 에서만 기관 데이터에 닿는다. 판정은 worker/src/iplock.js.
  --   (이미 만들어진 컨트롤 DB 에 붙이는 것은 sql/migrate-control-add-ip-lock.sql — ALTER 라 갈라 두었다.
  --    migrate-control-app-ratio-half.sql 의 재생성 목록에도 이 네 칸이 들어 있다 — 칸을 더하면 그쪽도 함께.)
  ip_lock             INTEGER NOT NULL DEFAULT 0 CHECK (ip_lock IN (0, 1)),
  ip_allow            TEXT NULL,
  ip_lock_changed_at  TEXT NULL,
  ip_lock_changed_by  TEXT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_institutions_domain ON institutions(domain);
CREATE INDEX IF NOT EXISTS ix_institutions_status ON institutions(status);
-- UNIQUE 인덱스는 NULL 을 여러 개 허용한다 — 아직 주소를 안 준 기관들이 NULL 로 공존할 수 있다.
-- (이미 만들어진 DB 에 이 컬럼을 붙이는 것은 sql/migrate-control-add-slug.sql 이 한다.
--  여기 CREATE TABLE 은 새로 만드는 DB 용이라 ALTER 를 넣지 않는다 — 넣으면 이 파일을
--  두 번째 적용할 때 "duplicate column name" 으로 파일 전체가 죽는다.)
CREATE UNIQUE INDEX IF NOT EXISTS ux_institutions_slug ON institutions(slug);

-- ── 주소 이력 — 한 번 쓴 주소는 영원히 그 기관의 것 ─────────────────────────
-- 위 ux_institutions_slug 는 "지금 두 기관이 같은 주소" 만 막는다. 그런데 주소는 바꿀 수
-- 있고(control.js 의 setInstitutionSlug — 개발자 화면의 정상 기능이다), A 기관이 yh → new
-- 로 옮기는 순간 'yh' 가 **다시 비어** UNIQUE 인덱스는 B 기관에 'yh' 를 내주는 것을 막지
-- 못한다. 그 순간 wrangler.toml 의 DB_YH 는 여전히 A 의 D1 이므로, B 관리자가 A 의 수업과
-- 참여자 실명을 읽고 A 의 DB 에 출결을 쓴다. 오류도 경고도 나지 않는다.
-- (2026-09-01 실측 재현: B 관리자 토큰으로 GET /api/classes 가 A 기관 수업을,
--  GET /api/classes/:id/roster 가 A 기관 참여자 실명을 200 으로 돌려주었다.)
--
-- institutions 행을 지우지 않는 규칙(status='suspended')은 **삭제**만 막았지 **개명**은
-- 막지 못했다. 그래서 "누가 그 주소를 쓴 적이 있는가" 를 별도 표에 남긴다. slug 가 PK 라
-- 한 주소는 평생 한 기관에만 묶이고, 놓아 준 주소도 다른 기관에는 못 간다.
CREATE TABLE IF NOT EXISTS institution_slugs (
  slug           TEXT    NOT NULL PRIMARY KEY COLLATE NOCASE,  -- 곧 D1 바인딩 이름(yh → DB_YH)
  institution_id INTEGER NOT NULL,                              -- institutions.id. 바뀌지 않는다
  claimed_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  claimed_by     TEXT                                           -- 주소를 부여한 개발자 이메일
);
CREATE INDEX IF NOT EXISTS ix_institution_slugs_inst ON institution_slugs(institution_id);

-- 이미 주소가 있는 기관의 이력을 채운다. 새로 만드는 DB 에서는 0건이고, 이미 돌고 있는
-- 컨트롤 DB 에 이 파일을 **다시 적용**하면 현재 쓰는 주소가 그 기관 것으로 잠긴다.
-- OR IGNORE 라 몇 번을 다시 걸어도 안전하다(이미 잠긴 주소를 덮어쓰지 않는다).
INSERT OR IGNORE INTO institution_slugs (slug, institution_id, claimed_by)
  SELECT slug, id, registered_by FROM institutions WHERE slug IS NOT NULL AND slug <> '';

-- ── 기관 관리자 ─────────────────────────────────────────────────────────────
-- 관리자 판정을 기관 DB(dbo.admins)가 아니라 여기서 하는 이유:
-- 로그인 시점에는 아직 "이 사람이 어느 기관인지"만 알 뿐 그 기관 DB 를 열기 전이다.
-- 테넌시 판정은 컨트롤 DB 가 해야 순서가 맞는다.
CREATE TABLE IF NOT EXISTS institution_admins (
  id         INTEGER PRIMARY KEY,
  domain     TEXT NOT NULL COLLATE NOCASE,
  email      TEXT NOT NULL COLLATE NOCASE,
  -- 'first-login'(최초 관리자가 스스로) 또는 부여한 관리자의 이메일
  granted_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_institution_admins ON institution_admins(domain, email);
CREATE INDEX IF NOT EXISTS ix_institution_admins_domain ON institution_admins(domain);

-- ── 조작 이력 ───────────────────────────────────────────────────────────────
-- 기관 등록·기관명 변경·관리자 부여처럼 되돌리기 어려운 조작만 남긴다.
-- 참여자 관련 이력은 여기 오지 않는다(기관 DB 의 audit 로 간다).
CREATE TABLE IF NOT EXISTS control_audit (
  id     INTEGER PRIMARY KEY,
  at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  actor  TEXT NOT NULL,     -- 행위자 이메일
  action TEXT NOT NULL,     -- 'institution.register' | 'institution.setup' | 'institution.update' | ...
  target TEXT,              -- 대상 도메인
  detail TEXT               -- 사람이 읽는 한 줄 설명(민감정보 금지)
);
CREATE INDEX IF NOT EXISTS ix_control_audit_at ON control_audit(at);

-- ── 초대(도메인이 다른 사람) ────────────────────────────────────────────────
-- 2026-08-31 PM 지시: "사용자는 동일 도메인이 아니어도, 관리자가 이메일로 추가하면
-- 가입 후 로그인하여 사용할 수 있도록 하라."
--
-- 기본 규칙은 여전히 도메인이다(같은 도메인 = 같은 기관). 초대는 그 예외다 —
-- 외부 강사처럼 기관 메일 주소가 없는 사람을 이름으로 붙여 주기 위한 것이다.
--
-- ★ email 에 UNIQUE 를 건다. 한 사람이 두 기관에 동시에 초대되면 로그인할 때 어느 기관으로
--   보내야 할지 알 수 없다. 그런 상황 자체를 만들지 않는다.
CREATE TABLE IF NOT EXISTS institution_invites (
  id          INTEGER PRIMARY KEY,
  domain      TEXT NOT NULL COLLATE NOCASE,   -- 소속될 기관
  email       TEXT NOT NULL COLLATE NOCASE,   -- 초대된 이메일(도메인 무관)
  role        TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','adm')),
  invited_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  accepted_at TEXT                            -- 초대받은 사람이 처음 로그인한 시각
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_invites_email ON institution_invites(email);
CREATE INDEX IF NOT EXISTS ix_invites_domain ON institution_invites(domain);

-- ── 동기화 키 — 기관 담당자 PC 의 로컬 동기화 프로그램용 자격증명 ─────────────
-- (2026-09-01. 참여자 데이터가 아니다 — 여기 들어가는 것은 해시 한 줄과 기관ID·관리자 이메일뿐.)
--
-- ★ 왜 기관 DB 가 아니라 여기인가:
--   그 프로그램은 키 하나만 들고 온다. 주소도 기관명도 보내지 않는다(사람이 앉아 있지 않은
--   프로그램이라 그렇게 만들었다). 그러면 서버는 **어느 D1 바인딩을 열지 정하기 전에**
--   "이 키가 어느 기관인가" 를 먼저 알아야 한다. 키가 기관 DB 안에 있으면 그걸 알아내려고
--   전 기관 DB 를 훑어야 하는데, 그것은 하면 안 되는 짓이다(남의 기관 DB 를 매 요청 여는 셈).
--   기관이 정해지기 전에 볼 수 있는 DB 는 컨트롤 DB 하나뿐이라 여기가 제자리다.
--
-- ⚠️ 평문 키는 **저장하지 않는다.** DB 를 열어 본 사람이 그대로 동기화를 흉내 낼 수 있으면
--    안 되므로 SHA-256 해시(소문자 hex)만 남긴다. 검증도 "받은 키를 해시해서 이 표에서 찾는"
--    방식이라 문자열 비교가 없다(타이밍 공격 여지도 없다).
--    평문은 발급 응답에 딱 한 번 나가고 어디에도 남지 않는다 — 잃어버리면 재발급뿐이다.
CREATE TABLE IF NOT EXISTS sync_keys (
  key_hash      TEXT    NOT NULL PRIMARY KEY,   -- SHA-256(평문 키) 의 hex. 해시는 전역 유일이라 PK 그대로
  inst_id       INTEGER NOT NULL,               -- institutions.id. 검증 결과가 곧 그 요청의 기관이 된다
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  created_by    TEXT    NULL,                   -- 발급한 관리자 이메일(감사용)
  last_used_at  TEXT    NULL                    -- 마지막으로 이 키가 통한 시각. 갱신 실패해도 동기화는 막지 않는다
);
-- 기관마다 동기화 PC 는 한 대라는 원칙을 표가 직접 지킨다. 이 인덱스가 없으면 재발급이
-- "전 기관 DELETE" 로 흐르기 쉽고, 한 기관의 재발급 한 번에 **모든 기관의 동기화가 죽는다.**
CREATE UNIQUE INDEX IF NOT EXISTS ux_sync_keys_inst ON sync_keys(inst_id);

-- ── 문자 발송 자격 — 기관마다 자기 네이버 클라우드 SENS 계정 ─────────────────
-- (2026-09-07. 참여자 데이터가 아니다 — 여기 들어가는 것은 그 기관의 SENS 계정 정보뿐이고,
--  받는 사람 번호나 문자 내용은 한 줄도 남지 않는다.)
--
-- 전에는 SENS 자격이 워커 전역 시크릿 한 벌(SENS_SERVICE_ID/ACCESS_KEY/SECRET_KEY/
-- FROM_NUMBER)이었다. 기관이 하나일 때는 그것으로 됐지만, 기관이 늘어나는 순간
-- **A 기관 담당자가 누른 발송이 B 기관 발신번호로 나간다.** 문자는 되돌릴 수 없고,
-- 받은 어르신에게는 남의 기관 이름으로 도착한다. 그래서 자격을 기관마다 갈라 여기 둔다.
-- 등록은 기관 담당자가 /<slug> 화면에서 직접 한다(개발자는 그 값을 보지 못한다).
--
-- ★ 왜 기관 DB 가 아니라 여기인가:
--   자격은 참여자에 관한 값이 아니라 그 기관의 **신원에 붙는 설정**이다. "이 기관은 어느
--   SENS 계정으로, 어느 번호로 문자를 보내는 기관인가" 는 institutions 행의 연장이지
--   회원·출결과 나란히 놓을 것이 아니다. 같은 이유로 sync_keys 가 이미 여기 있다(선례) —
--   그쪽도 "이 기관은 어느 키로 동기화하는 기관인가" 라는 신원 설정이었다.
--   기관 DB 는 참여자·출결 전용으로 남긴다(D31). 그 DB 에 자격을 섞으면, 참여자 데이터를
--   다루려고 여는 DB 안에 "문자를 보낼 수 있는 권한" 이 같이 들어앉게 된다.
--
-- ⚠️ 평문으로 넣지 않는다. sms.js 옛 머리말의 우려 — "DB 를 열어 본 사람이 그대로 문자를
--    보낼 수 있는 경로를 만들지 않는다" — 는 자격이 컨트롤 DB 로 옮겨온 뒤에도 그대로 옳다.
--    그래서 access_key·secret_key 는 worker/src/secretbox.js 의 봉투 암호문
--    (`v1.<iv>.<ct>` · AES-256-GCM)만 넣는다. 열쇠(SENS_KEK)는 DB 가 아니라 워커 시크릿에
--    따로 있으므로, DB 백업 한 벌만 손에 넣어서는 복호할 수 없다. AAD 로 기관ID+항목명을
--    묶어 두었으니 남의 기관 행에 암호문을 옮겨 붙여도 열리지 않는다.
--
-- ⚠️ 해시가 아니라 되살릴 수 있는 암호인 이유:
--    sync_keys 는 "받은 키가 맞는지" 만 보면 되니 SHA-256 해시로 충분했다. 여기는 다르다 —
--    발송할 때마다 secret_key **원문**으로 HMAC-SHA256 서명을 만들어 네이버에 보내야 한다.
--    해시로 두면 서명을 만들 수 없으니 애초에 발송이 불가능하다. 그래서 가역 암호를 쓰고,
--    대신 열쇠를 DB 밖(워커 시크릿)에 둬서 위험을 옮겨 놓는다.
--
-- service_id 와 from_number 는 비밀이 아니라 평문이다. 서비스 ID 는 그것만으로 아무것도
-- 못 하고, 발신번호는 문자를 받은 사람이면 누구나 아는 값이다. 화면에는 발신번호 뒷자리만
-- 돌려준다(sms.js 의 fromTail) — 응답에 자격을 흘리지 않는 synckey.js 의 결을 따른다.
CREATE TABLE IF NOT EXISTS institution_sms (
  -- inst_id 가 그대로 PRIMARY KEY 다. "기관당 자격 한 벌" 이라는 규칙을 표가 직접 지킨다 —
  -- 두 벌이 들어갈 자리가 아예 없으므로 "어느 쪽으로 보낼까" 를 앱이 고민할 일도, 옛 자격이
  -- 남아 엉뚱한 번호로 나갈 일도 생기지 않는다. sync_keys 는 PK 가 키 해시라서 기관 유일성을
  -- ux_sync_keys_inst 라는 별도 UNIQUE 인덱스로 따로 지켜야 했지만, 여기는 기관ID 자체가
  -- 행의 신원이라 PK 하나로 끝난다(저장도 saveSmsConf 의 DELETE+INSERT 한 벌로 단순해진다.
  -- 그 DELETE 에는 `WHERE inst_id = ?1` 이 반드시 붙는다 — 빠지면 전 기관 자격이 날아간다).
  inst_id       INTEGER NOT NULL PRIMARY KEY,  -- institutions.id · 기관당 한 벌
  service_id    TEXT    NOT NULL,              -- ncp:sms:kr:... (비밀 아님 · 평문)
  access_key    TEXT    NOT NULL,              -- 봉투 암호문 v1.<iv>.<ct>
  secret_key    TEXT    NOT NULL,              -- 봉투 암호문 v1.<iv>.<ct>
  from_number   TEXT    NOT NULL,              -- 숫자만
  updated_at    TEXT    NOT NULL,
  updated_by    TEXT    NULL,                  -- 등록한 관리자 이메일
  -- 마지막 결과를 행에 남긴다. 전에는 실패 이유가 워커 인스턴스 메모리에만 있어서 워커가
  -- 재시작하면 사라졌고, 담당자가 "왜 안 갔나" 를 물어도 답할 근거가 없었다. 여기 적어 두면
  -- 관리 › 문자 화면이 다음 접속에도 같은 이유를 보여 준다. 기록 실패가 발송을 막지는 않는다.
  last_ok_at    TEXT    NULL,
  last_error    TEXT    NULL,
  last_error_at TEXT    NULL
);

