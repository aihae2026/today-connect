-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-09-18) — institutions.app_ratio 에 'half' 를 정식 값으로 올린다.
--   · CHECK  : ('5:3','4:3','3:2','none')  →  ('half','5:3','4:3','3:2','none')
--   · DEFAULT: '5:3'                       →  'half'
--   · 기존 행: 전부 'half' 로 바꾼다(아래 ⚠️ 를 반드시 읽을 것)
--
-- ───────────────────────────────────────────────────────────────────────────
-- ① 왜 ALTER 가 아니라 **표 재생성**인가
-- ───────────────────────────────────────────────────────────────────────────
-- SQLite 는 CHECK 제약을 ALTER TABLE 로 바꾸지 못한다. ALTER TABLE 이 할 수 있는 것은
-- RENAME · ADD COLUMN · DROP COLUMN · RENAME COLUMN 뿐이고, 제약을 고치는 문법은 없다.
-- 그래서 SQLite 공식 문서가 적어 둔 표준 12단계 절차(https://sqlite.org/lang_altertable.html
-- 의 "Making Other Kinds Of Table Schema Changes")를 그대로 쓴다 —
--   새 표를 만들고 → 값을 옮기고 → 옛 표를 지우고 → 이름을 바꾸고 → 인덱스를 다시 만든다.
--
-- ⚠️ **이 표는 전 기관 로그인이 지나가는 자리다.** control.js 의 resolveAccess ·
--    getInstitution · getInstitutionBySlug · tenantFromSlug 가 전부 이 한 표를 읽는다.
--    재생성에서 컬럼·인덱스를 하나라도 빠뜨리면 그 순간 **모든 기관의 로그인이 멈춘다**
--    (기관 DB 와 달리 컨트롤 DB 는 한 곳이라 한 기관이 아니라 전부가 막힌다).
--
-- 재생성 전에 전수 확인한 것(2026-09-18):
--   · 컬럼 22개(2026-10-14 부터 · data_mode·pc_install_id·pc_mode_changed_at · ip_lock·ip_allow·ip_lock_changed_at·ip_lock_changed_by 포함) — id · domain · slug · name · logo_mime · logo_data · status ·
--     registered_by · named_by · created_at · updated_at · row_version ·
--     entra_tenant_id · text_size · app_ratio
--     (schema-control.sql 의 CREATE TABLE 정의 전문을 그대로 옮겼다. 타입 · NOT NULL ·
--      DEFAULT · COLLATE NOCASE · CHECK · PRIMARY KEY 를 한 글자씩 대조했다.)
--   · 인덱스 3개 — ux_institutions_domain(UNIQUE, domain) · ix_institutions_status(status) ·
--     ux_institutions_slug(UNIQUE, slug). DROP TABLE 이 함께 지우므로 아래에서 다시 만든다.
--   · 트리거 — **없다**(sql/ 전체에 institutions 를 향한 CREATE TRIGGER 가 한 줄도 없다).
--   · 뷰 — **없다**(sql/ 전체에 CREATE VIEW 가 없다).
--   · 이 표를 가리키는 외래키 — **없다.** institution_slugs.institution_id 와
--     control_audit · institution_sms · sync_keys 의 inst_id 는 주석으로만 "institutions.id"
--     라고 적혀 있을 뿐 FOREIGN KEY 제약이 걸려 있지 않다(D1 은 외래키 강제가 기본으로 꺼져
--     있어 이 저장소는 컨트롤 DB 에 FK 를 쓰지 않는다). 그래도 안전을 위해 PRAGMA 로 끄고 켠다.
--
-- ───────────────────────────────────────────────────────────────────────────
-- ② ⚠️⚠️ 이 이행은 **화면을 실제로 바꾼다** ⚠️⚠️
-- ───────────────────────────────────────────────────────────────────────────
-- 지금 라이브 실측값(공개 API 응답):
--   /yh  → app_ratio = '4:3'   (높이 기준 폭 상한)
--   /demo → app_ratio = 'none'  (상한 없음 — 화면 끝까지 늘어난다)
-- 이 파일을 걸면 **두 기관 모두 'half'** 가 된다 = 본문 폭이 창 폭의 절반, 가운데.
-- 1920px 창이면 960px 이다. (1024px 이하 화면에서는 아무것도 걸리지 않는다 —
--  50vw 규칙이 @media (min-width:1025px) 안에 있다. 휴대폰 화면은 지금과 같다.)
-- 사용자(PM)가 "두 기관 모두 960px 가운데" 로 확정한 사항이다(2026-09-18).
-- → **걸기 전에 두 기관 담당자에게 화면 폭이 바뀐다는 것을 먼저 알릴 것.**
--
-- ───────────────────────────────────────────────────────────────────────────
-- ③ ★ 배포 순서 — 어기면 관리 설정 저장이 400 으로 막힌다
-- ───────────────────────────────────────────────────────────────────────────
--   1. **이 이행 SQL 먼저**(원격 컨트롤 DB).
--      이때 배포돼 있는 옛 워커는 'half' 를 모르지만, control.js 의 normalizeAppRatio 가
--      모르는 값을 fallback('5:3')으로 **접어서** 내려보낸다. 그래서 이 창(窓) 동안 화면은
--      5:3 으로 보일 뿐 **깨지지 않는다**(로그인도 저장도 정상이다).
--   2. **그 다음 워커 배포**(npx wrangler deploy). 이제 서버가 'half' 를 안다.
--   3. **마지막에 프런트(Pages) 배포.** 관리 설정 셀렉터에 「화면 절반 (기본)」 옵션이 생긴다.
--   ※ 반대로 프런트를 먼저 내보내면, 그 사이 관리자가 「화면 절반」을 골라 저장할 때
--     옛 워커의 validateAppRatio 가 모르는 값이라 **400** 을 돌려준다.
--
-- ───────────────────────────────────────────────────────────────────────────
-- ④ ★ D1 의 트랜잭션 거동 — 2026-09-18 실측 (추측 아님)
-- ───────────────────────────────────────────────────────────────────────────
-- 처음 이 파일은 표준 12단계대로 SQL 트랜잭션 문(여는 문장·닫는 문장)과 PRAGMA 로
-- 감싸고 있었다. **그러면 D1 에서 실행 자체가 실패한다.** 로컬 D1 로 직접 걸어 확인했다.
--
-- 두 번 막힌다 — 둘 다 실측했다:
--   (1) D1 이 SQL 로 트랜잭션을 여는 문장을 거부한다. 오류는 "state.storage.transaction()
--       이나 transactionSync() API 를 쓰라" 고 안내한다.
--   (2) 더 고약한 것 — wrangler 는 **주석 안에 적힌 그 단어까지 세어서**
--       "... as it contains several transactions." 로 파일을 통째로 거부한다.
--       실행문에서 빼도 설명에 적어 두면 막힌다.
--       ★ 그래서 이 파일은 주석에서도 그 두 단어를 쓰지 않는다. 고칠 때 되살리지 말 것.
--
-- 그리고 감쌀 필요도 없다 — **`--file` 로 들어온 여러 문장은 이미 원자적이다.** 같은 방식으로
-- 확인했다: 「CREATE TABLE → INSERT → 없는 표에 INSERT(실패)」 를 한 파일로 걸었더니 오류가 나고
-- **앞의 CREATE 까지 통째로 되돌아갔다**(sqlite_master 에 아무것도 남지 않았다).
-- 즉 이 파일은 전부 적용되거나 전부 적용되지 않는다. 중간에 institutions 가 사라진 채 멈추는
-- 일은 없다.
--
-- PRAGMA foreign_keys 도 뺐다. 이 표를 가리키는 외래키가 **하나도 없고**(위 ③ 참고),
-- D1 문서상 PRAGMA 는 현재 트랜잭션에만 적용되어 여기서는 아무 일도 하지 않는다.
--
-- ⚠️ 위 실측은 **로컬 D1**(`--local`)에서 한 것이다. 원격이 다르게 굴 가능성은 낮지만,
--    실행 뒤 아래 ⑥ 검증 쿼리로 **반드시 눈으로 확인할 것.** 이 표가 멈추면 전 기관
--    로그인이 멈춘다.
--
-- ⑤ ★ 실행 **전** — 백업 확인 쿼리 (반드시 눈으로 보고 값을 적어 둘 것)
-- ───────────────────────────────────────────────────────────────────────────
--   cd backend-base/worker
--   npx wrangler d1 execute CONTROL --remote \
--     --command="SELECT id,domain,name,status,app_ratio FROM institutions;"
--   npx wrangler d1 execute CONTROL --remote --command="SELECT COUNT(*) AS n FROM institutions;"
--   → 나온 행 수(n)와 각 행의 app_ratio 를 **따로 적어 둔다.** 되돌릴 때 그 값이 필요하다.
--     (2026-09-18 기준 예상: 2행 · yh='4:3' · demo='none')
--
-- 적용 (PM 터미널 · 원격 쓰기 · 딱 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute CONTROL --remote --file=../sql/migrate-control-app-ratio-half.sql
--
-- ───────────────────────────────────────────────────────────────────────────
-- ⑥ ★ 실행 **후** — 검증 쿼리 세 가지
-- ───────────────────────────────────────────────────────────────────────────
--   (1) 행 수가 실행 전과 **같은가** (한 행도 잃지 않았는가)
--       npx wrangler d1 execute CONTROL --remote --command="SELECT COUNT(*) AS n FROM institutions;"
--   (2) 값이 전부 half 인가 · 다른 컬럼이 그대로인가
--       npx wrangler d1 execute CONTROL --remote \
--         --command="SELECT id,domain,name,status,app_ratio FROM institutions;"
--   (3) 새 CHECK 과 DEFAULT 가 실제로 표에 박혔는가 · 인덱스 3개가 돌아왔는가
--       npx wrangler d1 execute CONTROL --remote \
--         --command="SELECT type,name,sql FROM sqlite_master WHERE tbl_name='institutions';"
--       → institutions 의 sql 안에 DEFAULT 'half' 와
--         CHECK (app_ratio IN ('half','5:3','4:3','3:2','none')) 이 보여야 하고,
--         ux_institutions_domain · ix_institutions_status · ux_institutions_slug 세 줄이
--         함께 나와야 한다. institutions_new 라는 이름이 남아 있으면 안 된다.
--   (4) 로그인이 살아 있는가 — 실제 계정으로 /yh 에 한 번 들어가 본다(쿼리로는 못 보는 것이다).
--
-- ───────────────────────────────────────────────────────────────────────────
-- ⑦ ★ 되돌리기 절차
-- ───────────────────────────────────────────────────────────────────────────
-- 되돌릴 일은 두 가지로 갈린다.
--
--   (가) **값만 되돌리고 싶다**(화면이 너무 좁다) — 이쪽이 거의 항상 정답이다.
--        · 사람이 하는 법: 관리 설정 › 기관 정보에서 「제한 없음」 또는 옛 비율을 고르고 저장.
--        · 명령으로 하는 법(⑤에서 적어 둔 값으로):
--          npx wrangler d1 execute CONTROL --remote \
--            --command="UPDATE institutions SET app_ratio='4:3' WHERE domain='yhsenior.or.kr';"
--          npx wrangler d1 execute CONTROL --remote \
--            --command="UPDATE institutions SET app_ratio='none' WHERE domain='<demo 도메인>';"
--        · 이때 스키마(CHECK·DEFAULT)는 그대로 두어도 아무 문제가 없다 —
--          새 목록은 옛 목록의 **상위 집합**이라 옛 값이 전부 그대로 들어간다.
--
--   (나) **스키마까지 되돌리고 싶다**(CHECK 에서 'half' 를 다시 빼고 DEFAULT 를 '5:3' 으로).
--        이 파일을 거꾸로 한 벌 더 써야 한다. 순서를 반드시 지킨다:
--          ① 먼저 'half' 로 저장된 행이 한 줄도 없게 만든다(위 (가)). 남아 있으면 옛 CHECK 에
--             걸려 INSERT 가 통째로 실패한다.
--          ② 프런트 → 워커 순으로 **옛 판을 되돌려 배포한다**(배포 순서도 거꾸로다).
--          ③ 그 뒤에 아래 본문과 같은 모양으로, app_ratio 정의만
--             `DEFAULT '5:3' CHECK (app_ratio IN ('5:3','4:3','3:2','none'))` 으로 바꾼
--             재생성 SQL 을 한 번 건다.
--        ⚠️ ②를 건너뛰면 새 워커가 'half' 를 저장하려다 CHECK 에 걸려 500 이 난다.
--
-- ───────────────────────────────────────────────────────────────────────────
-- ⑧ ⚠️ **1회성이다. 두 번 걸지 마라.**
-- ───────────────────────────────────────────────────────────────────────────
-- 두 번 걸면 무슨 일이 일어나는가:
--   · 문법 오류나 "duplicate column" 같은 **안전한 실패는 나지 않는다.** 두 번째 실행도
--     조용히 성공한다(표를 다시 한 번 재생성할 뿐이다).
--   · 그리고 마지막 UPDATE 가 다시 돌아서, **그 사이 관리자가 골라 저장한 값(예: 「제한 없음」)이
--     아무 경고 없이 'half' 로 덮인다.** 이것이 이 파일의 유일하고 진짜 위험이다.
--   · 실행 전에 ⑥-(3) 의 sqlite_master 조회로 **이미 걸렸는지 먼저 확인할 것.**
--     sql 안에 'half' 가 이미 보이면 이 파일은 걸 필요가 없다.
--   · 새로 만드는 컨트롤 DB 는 schema-control.sql 만 걸면 새 CHECK·DEFAULT 까지 함께 생기므로
--     이 파일이 아예 필요 없다.
--
-- ⚠️ 이 파일은 app_ratio 칸이 **이미 있는** DB 를 전제한다. 칸 자체가 없는 옛 컨트롤 DB 라면
--    먼저 sql/migrate-control-add-app-ratio.sql 로 칸을 붙인 뒤 이 파일을 건다.
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 1단계. 새 표를 만든다 — schema-control.sql 의 institutions 정의와 **한 글자도 다르지 않다**
--    (다른 것은 app_ratio 의 DEFAULT·CHECK 뿐이고, 그것이 이 이행의 목적이다).
CREATE TABLE institutions_new (
  id            INTEGER PRIMARY KEY,
  domain        TEXT    NOT NULL COLLATE NOCASE,
  slug          TEXT    COLLATE NOCASE,
  name          TEXT,
  logo_mime     TEXT,
  logo_data     TEXT,
  status        TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','active','suspended')),
  registered_by TEXT    NOT NULL,
  named_by      TEXT,
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  row_version   INTEGER NOT NULL DEFAULT 1,
  entra_tenant_id TEXT COLLATE NOCASE,
  text_size     TEXT    NOT NULL DEFAULT 'normal'
                CHECK (text_size IN ('normal','large','xlarge')),
  app_ratio     TEXT    NOT NULL DEFAULT 'half'
                CHECK (app_ratio IN ('half','5:3','4:3','3:2','none')),
  -- ★ 2026-10-13 추가(PC 원본 전환 · migrate-control-add-data-mode.sql). 정본과 같은 18칸을 유지하려고 여기도 넣었다.
  --   ⚠️ 이 판은 원본 표에 이 세 칸이 **이미 있어야** 돈다(SELECT 가 이름으로 집는다). 운영 컨트롤 DB 는
  --      2026-09-18 에 옛 판(15칸)으로 이미 지나갔으므로 다시 걸 일이 없다. 아직 안 지난 DB 가 있다면
  --      migrate-control-add-data-mode.sql 을 **먼저** 건 뒤 이 파일을 건다.
  data_mode     TEXT    NOT NULL DEFAULT 'server'
                CHECK (data_mode IN ('server','pc-migrating','pc')),
  pc_install_id       TEXT NULL,
  pc_mode_changed_at  TEXT NULL,
  -- ★ 2026-10-14 추가(접속 IP 고정 · migrate-control-add-ip-lock.sql). 정본과 같은 22칸 — 이 판은 원본 표에
  --   이 네 칸도 **이미 있어야** 돈다. 아직 없는 DB 라면 migrate-control-add-ip-lock.sql 을 먼저 건다.
  ip_lock             INTEGER NOT NULL DEFAULT 0 CHECK (ip_lock IN (0, 1)),
  ip_allow            TEXT NULL,
  ip_lock_changed_at  TEXT NULL,
  ip_lock_changed_by  TEXT NULL
);

-- ── 2단계. 값을 그대로 옮긴다 — 컬럼을 **이름으로 명시**한다.
--    `SELECT *` 를 쓰지 않는 이유: 두 표의 물리적 컬럼 순서가 다를 수 있다(운영 DB 는 ALTER 로
--    칸을 붙여 왔고 새 표는 정본 순서다). 순서가 어긋난 채 성공하면 slug 칸에 기관명이 들어가는
--    식으로 **조용히** 망가진다. 이름으로 적으면 하나라도 틀렸을 때 그 자리에서 실패한다.
--    app_ratio 도 여기서는 **옛 값을 그대로** 옮긴다(새 CHECK 는 옛 목록의 상위 집합이라 전부 통과).
INSERT INTO institutions_new (
  id, domain, slug, name, logo_mime, logo_data, status,
  registered_by, named_by, created_at, updated_at, row_version,
  entra_tenant_id, text_size, app_ratio,
  data_mode, pc_install_id, pc_mode_changed_at,
  ip_lock, ip_allow, ip_lock_changed_at, ip_lock_changed_by
)
SELECT
  id, domain, slug, name, logo_mime, logo_data, status,
  registered_by, named_by, created_at, updated_at, row_version,
  entra_tenant_id, text_size, app_ratio,
  data_mode, pc_install_id, pc_mode_changed_at,
  ip_lock, ip_allow, ip_lock_changed_at, ip_lock_changed_by
FROM institutions;

-- ── 3단계. 기존 기관도 전부 'half' 로 — **app_ratio 컬럼만** 건드린다.
--    (2026-09-18 PM 확정: "두 기관 모두 960px 가운데".)
--    updated_at · row_version 은 일부러 올리지 않는다 — 사람이 관리 화면에서 고친 것이 아니라
--    이행이 한 일이고, 그 사실은 여기 주석과 감사 기록이 아니라 이 파일이 증거다.
--    다른 컬럼은 2단계의 복사 그대로다.
UPDATE institutions_new SET app_ratio = 'half';

-- ── 4단계. 옛 표를 지운다. 이 표에 걸려 있던 인덱스 3개도 함께 사라진다(아래 6단계에서 복구).
DROP TABLE institutions;

-- ── 5단계. 새 표를 제 이름으로 올린다.
ALTER TABLE institutions_new RENAME TO institutions;

-- ── 6단계. 인덱스를 다시 만든다 — schema-control.sql 과 **같은 이름·같은 정의** 세 개.
--    ⚠️ 이 세 줄을 빠뜨리면 같은 도메인·같은 slug 를 가진 기관이 둘 생길 수 있고,
--      slug 중복은 곧 "B 기관이 A 기관 DB 를 읽는다" 이다(schema-control.sql 의 긴 주석).
CREATE UNIQUE INDEX IF NOT EXISTS ux_institutions_domain ON institutions(domain);
CREATE INDEX        IF NOT EXISTS ix_institutions_status ON institutions(status);
CREATE UNIQUE INDEX IF NOT EXISTS ux_institutions_slug   ON institutions(slug);
