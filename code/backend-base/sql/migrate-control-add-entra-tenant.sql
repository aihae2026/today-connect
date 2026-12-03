-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-09-08) — institutions.entra_tenant_id 컬럼을 붙인다.
--
-- 왜: Entra 앱이 단일 테넌트(yhsenior)에서 **다중 테넌트**(connectnai 소유)로 바뀌었다.
--     이제 어느 조직 계정이든 로그인 화면까지는 오므로, "이 사람의 조직이 이 기관의
--     조직인가" 를 서버가 대조해야 한다. 그 대조 상대가 이 컬럼이다.
--
-- ★ ALTER TABLE ADD COLUMN 은 **두 번 걸면 죽는다**("duplicate column name").
--   그래서 schema-control.sql(재적용 안전) 과 갈라 두었다. 딱 한 번만 실행할 것.
--   같은 폴더의 migrate-control-add-slug.sql 과 같은 사정이다.
--
-- 적용 (PM 터미널 · 원격 쓰기):
--   cd backend-base/worker
--   npx wrangler d1 execute CONTROL --remote --file=../sql/migrate-control-add-entra-tenant.sql
--
-- ※ 기관을 등록하기 **전에** 걸어야 한다. 컬럼이 없으면 등록이
--   "no such column: entra_tenant_id" 로 죽는다.
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE institutions ADD COLUMN entra_tenant_id TEXT COLLATE NOCASE;

-- 이미 등록된 기관이 있다면 기관 등록 화면에서 테넌트 ID 를 채운다.
