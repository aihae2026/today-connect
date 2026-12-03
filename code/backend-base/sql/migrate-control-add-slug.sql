-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 — 이미 만들어진 컨트롤 DB 에 institutions.slug 를 붙인다 (2026-09-01)
--
-- 왜 schema-control.sql 에 넣지 않았나: 그 파일은 CREATE TABLE IF NOT EXISTS 로만 되어 있어
-- 몇 번을 다시 걸어도 안전한데, ALTER TABLE ADD COLUMN 은 두 번째 적용에서
-- "duplicate column name: slug" 로 **파일 전체가 죽는다.** 그래서 갈라 둔다.
-- 새로 만드는 DB 는 schema-control.sql 만 걸면 되고 이 파일은 필요 없다.
--
-- ※ 같은 날 컨트롤 DB 에 sync_keys 표도 생겼는데, 그쪽은 CREATE TABLE IF NOT EXISTS 라
--    schema-control.sql 을 **다시 한 번 적용**하면 그대로 붙는다(이 파일과 무관하다).
--    주소 이력 표 institution_slugs 도 마찬가지다(2026-09-01 늦게 추가). 그 파일을 다시
--    적용하면 표가 생기고, 지금 쓰는 주소가 그 기관 것으로 잠긴다(INSERT OR IGNORE 백필).
--    ★ 그 표가 없으면 "쓰던 주소를 다른 기관에 다시 주기" 를 막는 검사가 D1 오류로 죽는다.
--      아래 주소 부여를 하기 **전에** schema-control.sql 을 먼저 다시 적용할 것.
--
-- 적용(딱 한 번):
--   cd backend-base/worker
--   npx wrangler d1 execute todaysconnection-pwa-control --remote --file=../sql/migrate-control-add-slug.sql
--
-- 그다음 기관마다 주소를 하나씩 준다(예시 — 실제 도메인·주소로 바꿔 실행할 것):
--   UPDATE institutions SET slug = 'yh' WHERE domain = 'yhsenior.or.kr';
-- 형식 규칙은 worker/src/control.js 의 validateSlug 가 강제한다(tenant.js 가 그것을 부른다):
-- 소문자·숫자·하이픈, 2~32자, 하이픈으로 시작 금지, 예약어(api·health·admin·dev…) 금지.
--
-- ★ 주소는 표시용 이름이 아니다. 2026-09-01 부터 이 값이 **그 기관 D1 바인딩의 이름**이 된다
--   (slug 'yh' → wrangler.toml 의 DB_YH). 그러므로
--     · 주소를 정하면 wrangler.toml 에 같은 이름의 바인딩을 반드시 함께 추가한다
--       (없으면 그 기관은 503 — 조용히 다른 기관 DB 로 가지는 않는다)
--     · 한 번 쓴 주소는 다른 기관에 다시 주지 않는다
--       (2026-09-01 부터 control.js 가 institution_slugs 로 이것을 막는다. 손으로 UPDATE 하면
--        그 검사를 우회하게 되므로, 주소 변경은 개발자 화면/API 로만 할 것.)
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE institutions ADD COLUMN slug TEXT COLLATE NOCASE;

-- NULL 은 여러 개 허용된다 — 아직 주소를 안 준 기관은 NULL 로 남고, 그 기관은 공개 경로
-- (/api/public/:slug/…)로 열리지 않는다. 주소를 주기 전까지 닫혀 있는 편이 맞다.
CREATE UNIQUE INDEX IF NOT EXISTS ux_institutions_slug ON institutions(slug);
