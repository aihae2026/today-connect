# backend-base — 서버(워커)·스키마·검증 도구

오늘의연결 서버 쪽 전부가 여기 있다. 실행체는 Cloudflare Workers 두 개(`worker/`,
`analysis-worker/`)이고, 데이터는 **기관마다 별도의 D1 인스턴스**에 들어간다.
> **직접 운영하려는 기관은 [docs/self-hosting.md](../docs/self-hosting.md) 부터 보십시오.**
> 바꿔야 하는 설정값(화면 `TC_DEPLOY_CONFIG`, `worker/wrangler.toml`), 비밀값 이름, 외부 서비스가 표로 정리돼 있습니다.

| 폴더 | 무엇 |
|---|---|
| `worker/` | 본체 API 워커 — 인증·기관·출결·문자·약관 |
| `analysis-worker/` | 결석 패턴 분석 워커 (별도 배포) |
| `sql/` | 스키마 정본 2개(`schema-d1.sql` 기관 DB · `schema-control.sql` 컨트롤 DB) + 이행(migrate-*) |
| `tools/` | 배포 전 검증 도구 — `node tools/verify-all.mjs` 하나로 전부 돈다 |

## 코드 vs 기관 데이터의 경계

"기관 데이터가 한곳에 보관되거나 섞이면 절대 안 된다" — 도메인 소유자(총괄관리자)는
**코드·기능만 제공**하고, **데이터는 기관마다 별도 소유**한다. 이 폴더에서 그 경계는
이렇게 나뉜다:

| | 소유·관리 | git 추적 |
|---|---|---|
| `sql/*.sql`, `worker/src/*.js` | 도메인 소유자(코드 구조) | **됨** — 다른 기관에 그대로 재사용 |
| 워커 시크릿(`wrangler secret` · 기관별 문자 자격) | 각 기관 | **안 됨** — 파일이 아니라 Cloudflare 시크릿 |
| 기관 D1 안의 실제 데이터(회원·수업·출결) | 각 기관 | 애초에 파일이 아님(DB) |

새 기관을 온보딩할 때 이 폴더의 코드는 그대로 두고, 그 기관 전용 D1 만 새로 만든다
(`sql/schema-d1.sql` 은 "기관 1개용 스키마"로 그대로 재사용).

## 기관 증설 — 새 기관 하나를 받는 6단계

"기관 데이터가 한곳에 보관되거나 섞이면 절대 안 된다" 를 코드가 아니라 **연결**로 지킨다:
기관마다 D1 인스턴스를 따로 만들고, `wrangler.toml` 에 기관마다 바인딩을 하나씩 적는다.
그래서 기관 DB 스키마(`sql/schema-d1.sql`)에는 기관을 구분하는 컬럼이 한 칸도 없다 —
그 DB 안의 모든 행이 그 기관 것이기 때문이다.

아래 예시는 주소(slug)가 `xx` 인 기관이다. `xx` 를 실제 주소로 바꿔 읽을 것.
주소 규칙: 영문 소문자·숫자·하이픈, 2~32자, 하이픈으로 시작 금지, 예약어(api·admin·dev…) 금지
(`worker/src/control.js` 의 `validateSlug` 가 강제한다).

```bash
cd backend-base/worker

# ① D1 생성 — 출력에 나오는 database_id(UUID)를 적어 둔다
npx wrangler d1 create todaysconnection-xx

# ② 스키마 적용 — 기관 하나짜리 스키마를 그대로 건다. 새 DB 에는 이 둘만, 이 순서로
#    (나머지 migrate-d1-*.sql 은 schema-d1.sql 에 이미 반영돼 있다 — wrangler.toml 기관 블록 주석)
npx wrangler d1 execute todaysconnection-xx --remote --file=../sql/schema-d1.sql
npx wrangler d1 execute todaysconnection-xx --remote --file=../sql/migrate-d1-analysis.sql
```

**③ `wrangler.toml` 에 바인딩 추가** — 기존 `DB_YH` 블록 세 줄을 복사해 값만 바꾼다.
바인딩 이름은 `DB_<주소를 대문자로, 하이픈은 밑줄로>` 여야 한다(`xx` → `DB_XX`).

```toml
[[d1_databases]]
binding = "DB_XX"
database_name = "todaysconnection-xx"
database_id = "① 에서 받은 UUID"
```

**④ CONTROL 에 기관·주소 등록** — 개발자 모드로 로그인해 **개발자 화면**(`deploy/index.html` 의 `#devPage`)에서
한다. [도메인 등록] 칸에 도메인과 접속주소를 함께 넣거나, 주소는 비워 두었다가 기관 목록의 [주소 부여]·[주소 변경] 버튼으로 붙인다.
화면이 부르는 API 는 다음 둘이다(둘 다 개발자 계정만 통과한다).

| 하는 일 | API | 처리 코드 |
|---|---|---|
| 기관 등록(주소 함께 지정 가능) | `POST /api/dev/institutions` 에 `{ "domain": "example.or.kr", "slug": "xx" }` | `worker/src/institutions.js` → `control.js` `registerInstitution` |
| 주소 붙이기·변경 | `PUT /api/dev/institutions/:domain/slug` 에 `{ "slug": "xx" }` | `worker/src/institutions.js` → `control.js` `setInstitutionSlug` |

이 경로는 주소를 바꾸기 전에 **지금 다른 기관이 쓰는 주소인지**(`institutions`)와 **예전에 다른 기관이 썼던 주소인지**
(`institution_slugs` — 놓아 준 주소까지 남는 이력 표)를 확인해 409 로 막고, 기관 행 갱신과 이력 기록을
한 batch 로 함께 넣은 뒤 `control_audit` 에 감사 기록(`institution.register`·`institution.slug`)을 남긴다.
**CONTROL DB 의 `institutions.slug` 를 SQL 로 직접 고치지 말 것** — 이력 검사와 감사 기록을 모두 건너뛴다(아래 "절대 하면 안 되는 것" 참고).

**⑤ 재배포** — 바인딩은 배포 시점에 워커에 박힌다. 배포하지 않으면 ③ 은 없는 것과 같다.

```bash
npx wrangler deploy
```

**⑥ 확인** — 로그인 없이 열리는 공개 경로로 두 가지를 한 번에 본다.

```bash
curl -s https://<워커 주소>/api/public/xx/institution   # 기관명·로고 유무가 나오면 ④ 성공
curl -s https://<워커 주소>/api/public/xx/classes       # 오늘 수업 목록이 나오면 ①②③⑤ 성공
```

`503 … 데이터베이스가 아직 연결되지 않았습니다(DB_XX)` 가 나오면 ③ 이나 ⑤ 를 빠뜨린 것이다.
`404 등록되지 않은 주소입니다` 면 ④ 를 빠뜨렸거나 기관이 아직 `pending`(기관명 미설정)이다.

### 이 절차에서 절대 하면 안 되는 것

- **바인딩을 빠뜨린 채 넘어가기** — 서버는 기본 DB 로 조용히 떨어지지 않고 503 을 낸다
  (`worker/src/db.js`). 그것이 의도다: 폴백이 있으면 새 기관이 **남의 기관 DB 에** 자기
  회원·출결을 쓰기 시작하고, 그 사고는 되돌릴 수 없다.
- **쓰던 주소를 다른 기관에 다시 주기** — 옛 바인딩이 `wrangler.toml` 에 남아 있으면 새 기관이
  옛 기관 DB 에 그대로 쓴다. 기관 해제가 행을 지우지 않고 `status='suspended'` 로만 하는 것도
  같은 이유다(`control.js` 의 `deleteInstitution`).
  ★ 2026-09-01 보강: 그 규칙만으로는 **삭제**밖에 막지 못했다. 주소 **변경**은 개발자 화면의
  정상 기능이라(`PUT /api/dev/institutions/:domain/slug`), A 기관이 `yh → new` 로 옮기는 순간
  `yh` 가 다시 비어 같은 API 로 B 기관에 나갔다. 실제로 재현했다 — 그 뒤 B 관리자가
  `GET /api/classes` 로 A 기관 수업을, `GET /api/classes/:id/roster` 로 A 기관 참여자 실명을
  200 으로 받아 갔다. 지금은 컨트롤 DB 의 `institution_slugs`(놓아 준 주소까지 남는 표)가
  이것을 409 로 막는다. **그래서 컨트롤 DB 에 `schema-control.sql` 을 다시 적용해 그 표를
  먼저 만들어야 한다** — 표가 없으면 검사 자체가 D1 오류로 죽는다.
  손으로 `UPDATE institutions SET slug=…` 를 치면 이 검사를 우회하게 되므로 하지 말 것.
- **주소만 바꾸고 바인딩 이름은 그대로 두기** — 그 기관이 503 으로 막힌다. 둘은 항상 같이 바꾼다.

### 곁들여 알아 둘 것

- 컨트롤 DB(`todaysconnection-pwa-control`)는 기관마다 만들지 않는다. 도메인·주소 → 기관명·로고·
  관리자 매핑과 **동기화 키**(`sync_keys`)만 들어간다. 참여자 데이터는 한 줄도 없다.
- 동기화 키가 기관 DB 가 아니라 컨트롤 DB 에 있는 이유: 로컬 동기화 프로그램은 키 하나만
  보내므로, 서버는 **어느 D1 을 열지 정하기 전에** 그 키의 주인을 알아야 한다.
- 그 기관 담당자 PC 의 동기화 키는 관리자 화면에서 발급한다(`POST /api/sync-key`).
  주소가 아직 없는 기관에는 발급되지 않는다(409) — 열어 줄 DB 를 찾을 수 없기 때문이다.

## 스키마 파일

| 파일 | 대상 | 재적용 |
|---|---|---|
| `sql/schema-d1.sql` | 기관 DB (기관마다 하나) | 안전 — 전부 `CREATE TABLE IF NOT EXISTS` |
| `sql/schema-control.sql` | 컨트롤 DB (전체에 하나) | 안전 — 같은 이유 |
| `sql/migrate-*.sql` | 이미 만들어진 DB 에 칸·표를 덧붙이는 일회성 이행 | **한 번만** — `ALTER TABLE ADD COLUMN` 은 두 번 걸면 죽는다 |

새 기관 DB 는 위 ② 의 두 파일(`schema-d1.sql`, `migrate-d1-analysis.sql`)로 끝난다. 나머지 이행 파일은
그보다 **먼저 만들어진** DB 를 따라오게 하는 것이고, 각 파일 머리말에 적용 명령이 적혀 있다.

자주 쓰는 적용 명령은 `worker/package.json` 의 `db:*` 스크립트에 묶여 있다.

## 검증 도구

```bash
cd backend-base
node tools/verify-all.mjs                  # 프론트·계약·폐기참조 검사 한 번에
node tools/verify-all.mjs --with-mutations # 계약 검사 자체가 결함을 잡는지까지 시험
node tools/verify-deploy-state.mjs         # 라이브 배포 상태 점검 (네트워크 필요)
node tools/check-origins.mjs               # 로그인 3사 오리진 등록 확인 (네트워크 · az login 필요)
```

`verify-all.mjs` 는 각 도구의 종료코드로 판정하고, 실패한 도구의 출력만 다시 보여 준다.
`jsdom` 이 필요하므로 이 폴더에서 `npm install` 을 한 번 돌린 뒤 쓴다.
