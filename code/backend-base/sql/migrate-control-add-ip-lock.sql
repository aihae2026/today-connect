-- ═══════════════════════════════════════════════════════════════════════════
-- 일회성 이행 (2026-10-14 · v49) — institutions 에 기관별 접속 IP 고정(허용 목록) 네 칸을 붙인다.
--
-- ip_lock             0 = 꺼짐(기본 · 지금 동작 그대로) · 1 = 켜짐
-- ip_allow            허용 주소 TEXT JSON 배열. IPv4·IPv6 단일 주소 또는 CIDR(정규형).
--                     예) ["203.0.113.7","2001:db8:1:2::/64"]. 워커가 저장 전에 검사·정규화한다(iplock.js).
-- ip_lock_changed_at  마지막으로 바꾼 시각(ISO)
-- ip_lock_changed_by  마지막으로 바꾼 기관 관리자 이메일
--
-- 켜진 기관에서는 기관 관리자·운영자(개발자 모드·예약 도메인)를 뺀 전원 — 일반 담당자 로그인, 강사 코드 접속,
-- 원본 PC·동기화 프로그램 — 이 허용 목록의 공인 IP 에서만 기관 데이터에 닿는다. 막히면 403 IP_NOT_ALLOWED.
-- 켜기/끄기·목록 편집은 웹 관리 › 보안 › [접속 IP 고정] (기관 관리자).
--
-- ★ ALTER TABLE ADD COLUMN 은 두 번 걸면 죽는다("duplicate column name") — 이 파일은 **1회성**이다.
--   먼저 아래 "실행 전 확인" 결과가 **비어 있을 때만** 건다. migrate-control-add-data-mode.sql 과 같은 틀.
--   새로 만드는 컨트롤 DB 는 schema-control.sql 만 걸면 이 네 칸까지 함께 생기므로 이 파일이 필요 없다.
-- ★ DEFAULT 0 이라 기존 기관(yh · demo) 행은 자동으로 '꺼짐' = 지금 동작 그대로다.
--   칸이 아직 없는 컨트롤 DB 에서도 워커는 탐침으로 '꺼짐' 으로 곱게 동작한다(control.js hasIpLockColumns) —
--   그래서 워커 배포와 이 이행의 순서는 어느 쪽이 먼저여도 된다. 다만 이행 전에는 관리 화면 저장이 409 로 거절된다.
-- ★ migrate-control-app-ratio-half.sql(표 재생성)의 현재 판은 이 네 칸을 이름으로 복사한다. 운영 컨트롤 DB(yh·demo)는
--   half 를 2026-09-18 에 이미 지났으므로 **이 파일만** 걸면 된다. half 를 아직 안 건 DB 가 있다면 이 파일을 먼저 건다.
--
-- 실행 전 확인 (PM 터미널 · 읽기) — 결과가 비어 있어야 실행한다(이미 4줄이면 건너뜀):
--   cd backend-base/worker
--   npx wrangler d1 execute CONTROL --remote --command="SELECT name FROM pragma_table_info('institutions') WHERE name IN ('ip_lock','ip_allow','ip_lock_changed_at','ip_lock_changed_by')"
-- 적용 (PM 터미널 · 원격 쓰기 · 딱 한 번):
--   npx wrangler d1 execute CONTROL --remote --file=../sql/migrate-control-add-ip-lock.sql
-- 확인 (성공 메시지 대신 실제 모양을 본다):
--   npx wrangler d1 execute CONTROL --remote --command="SELECT name, type, \"notnull\", dflt_value FROM pragma_table_info('institutions') WHERE name LIKE 'ip_lock%' OR name = 'ip_allow'"
--     기대: 4줄 — ip_lock INTEGER 1 0 · ip_allow TEXT 0 NULL · ip_lock_changed_at TEXT 0 NULL · ip_lock_changed_by TEXT 0 NULL
--   npx wrangler d1 execute CONTROL --remote --command="SELECT slug, ip_lock, ip_allow FROM institutions"
--     기대: 모든 기관 ip_lock = 0 (아무 기관도 아직 잠기지 않았다)
-- 되돌리기: 칸을 지울 필요가 없다 — 관리 화면에서 끄거나(ip_lock=0), 급하면
--   npx wrangler d1 execute CONTROL --remote --command="UPDATE institutions SET ip_lock = 0 WHERE slug = '<기관>'"
--   (워커 isolate 캐시 때문에 강사 출입증 경로는 최대 30초 뒤에 풀린다.)
-- ═══════════════════════════════════════════════════════════════════════════

ALTER TABLE institutions ADD COLUMN ip_lock INTEGER NOT NULL DEFAULT 0 CHECK (ip_lock IN (0, 1));
ALTER TABLE institutions ADD COLUMN ip_allow TEXT NULL;
ALTER TABLE institutions ADD COLUMN ip_lock_changed_at TEXT NULL;
ALTER TABLE institutions ADD COLUMN ip_lock_changed_by TEXT NULL;
