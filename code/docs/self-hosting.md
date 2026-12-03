# 직접 운영하기 — 설정 파일 하나만 채운다

운영 값(화면 주소, Worker 주소, OAuth client ID, D1 데이터베이스 ID, 기관 주소 등)은 코드에 없고
**`config/deploy.json` 한 곳**에만 있습니다. 화면 빌드와 워커 설정이 이 파일에서 만들어집니다.
코드를 가져가 직접 운영하는 기관은 이 파일만 자기 값으로 채우면 되고, 새 판을 받아도 충돌하지 않습니다.

> 이 문서는 설정 위치 안내입니다. 개인정보 보호법상 운영자 의무는
> [배포-라이선스-준수.md §6.3](legal/배포-라이선스-준수.md)을 먼저 읽으십시오.

---

## 1. 순서

1. **예시 복사** — `cp config/deploy.example.json config/deploy.json`
2. **값 채우기** — 아래 표. 각 키 옆 `//` 설명도 같은 내용입니다.
3. **비밀값 넣기** — 3절. 비밀값은 설정 파일에 넣지 않습니다.
4. **빌드·배포**
   - 화면: `node scripts/build-pages.mjs` → `dist/` (Cloudflare Pages 빌드 명령도 이것. 출력 디렉터리 `dist`)
   - 워커: `node scripts/tc-config.mjs wrangler` 로 `backend-base/worker/wrangler.toml` 을 만든 뒤
     `(cd backend-base/worker && npx wrangler deploy)`. `npm run dev`·`npm run deploy` 는 이 생성을 저절로 먼저 합니다.

`config/deploy.json` 이 없으면 화면 빌드와 배포 스크립트가 멈춥니다(예시 값이 조용히 배포되지 않게).
**Cloudflare Pages 는 git 에서 빌드하므로 `config/deploy.json` 을 자기 저장소에 커밋해야 합니다** — 그 저장소는 비공개로 두십시오.

## 2. `config/deploy.json` 의 값

| 키 | 무엇 | 쓰이는 곳 |
|---|---|---|
| `web.appOrigin` | 화면(Pages)이 뜨는 공개 주소. 각 OAuth 제공자 콘솔에 등록한 원본 | 화면 설정 · 로그인 버튼을 보일 원본 |
| `web.apiBase` | 배포한 Worker API 주소 | 화면 API 주소 · CSP(`_headers`) `img-src`·`connect-src` |
| `web.clientIds.ms` · `.google` · `.naver` | OAuth 공개 client ID(비밀 아님). 빈 문자열이면 그 버튼이 꺼진다 | 화면 + 워커 `ENTRA_/GOOGLE_/NAVER_CLIENT_ID` |
| `web.devDomain` | 개발자 모드 계정의 이메일 도메인. 없으면 개발자 모드가 아무에게도 안 열린다 | 화면 + 워커 `DEV_EMAIL_DOMAIN` |
| `web.pagesDevOrigin` | (선택) Pages 기본 주소 | 배포 확인 스크립트 |
| `tenants[]` | 기관마다 하나: `slug`(접속 주소 `/slug`), `ui`(true 면 그 주소에 기관 화면 꾸밈), `d1.name`·`d1.id`(`npx wrangler d1 create` 결과) | 워커 D1 바인딩 `DB_<slug 대문자, 하이픈은 밑줄>` · 화면 꾸밈 |
| `worker.name` | Worker 이름 | 워커 |
| `worker.analysisService` | 분석 워커 이름 — `backend-base/analysis-worker/wrangler.toml` 의 `name` 과 같게 | 워커 `[[services]]` |
| `worker.control.name`·`.id` | 컨트롤 DB(기관 목록·관리자·동기화 키. 참여자 데이터 없음) | 워커 `CONTROL` 바인딩 |
| `worker.rateLimitNamespaceId` | 강사 코드 대입 방어 속도 제한 번호(계정 안에서 겹치지 않게) | 워커 `CODE_RL_IP` |
| `worker.vars.VAPID_PUBLIC_KEY` | 웹 푸시 공개키(`node backend-base/worker/scripts/gen-vapid.mjs`) | 워커 |
| `worker.vars.VAPID_SUBJECT` | 푸시 서버가 연락할 운영자 주소(`mailto:`·`https:`). 없으면 푸시를 보내지 않는다 | 워커 |
| `worker.vars.DEV_ENTRA_TENANT_ID` | 개발자 계정이 속한 Entra 테넌트 ID | 워커 |
| `worker.vars.DEV_RESERVED_DOMAINS` | 기관으로 등록되면 안 되는 개발자용 도메인(쉼표, 비워도 됨) | 워커 |
| `worker.vars.CORS_ALLOWED_ORIGINS` | 화면 주소 목록(쉼표). 여기 없는 화면 주소에서는 API 호출이 전부 실패한다 | 워커 |

- 개발자 모드는 이메일 도메인(`devDomain`)과 토큰의 테넌트(`DEV_ENTRA_TENANT_ID`)가 **둘 다** 맞아야 열립니다(`worker/src/control.js` `isDevAccount`).
- 생성 결과: `backend-base/worker/wrangler.toml`·`wrangler.rust.toml`(git 에 올리지 않음), 예시로 만든 모양은 `wrangler.toml.example`.
  화면 원본 `deploy/index.html`·`deploy/_headers` 에는 예시 값이 들어 있고, 빌드가 정해진 자리만 설정 값으로 바꿉니다(`scripts/tc-config.mjs`).
- 분석 워커(`backend-base/analysis-worker/wrangler.toml`)는 운영 값이 없습니다. `name` 만 필요하면 바꿉니다.
- 수동 Pages 배포(`deploy.sh`)를 쓸 때는 그 파일의 `PROJECT` 도 자기 Pages 프로젝트 이름으로.
- D1 원격 스키마 npm 스크립트는 대상 DB 를 지정합니다: `DB=DB_<기관> npm run db:schema` (`db:terms`·`db:policy` 도 같다).

**공개 저장소로 뽑을 때는 `config/deploy.json`(실제 값)을 빼고 `config/deploy.example.json` 만 싣습니다.**
`node test/front-config-leak-test.mjs` 가 예시 설정으로 만든 결과물 전체에 실제 값이 없는지 확인합니다.

## 3. 비밀값 — `wrangler secret put` 으로만 넣는다

아래는 이름만 적습니다. 값은 어떤 파일에도 적지 마십시오(`config/deploy.json` 은 git 에 올라갑니다).

| 이름 | 쓰는 곳 | 없을 때 |
|---|---|---|
| `SESSION_JWT_SECRET` | 세션·강사 출입증 서명(`auth.js`) | 로그인이 500 "인증 미설정" |
| `NAME_KEK` | 참여자 성명 암호화 열쇠(`namebox.js`). 만드는 법은 표 아래 | 명단 저장이 503. **잃거나 바꾸면 저장된 성명을 읽을 수 없다** |
| `SENS_KEK` (문자를 쓸 때만) | 기관별 SENS 발송 자격을 감싸는 열쇠(`secretbox.js`). 만드는 법은 표 아래 | 관리자 화면에서 SENS 자격 저장이 500(열쇠 미등록 안내). 문자를 안 쓰면 생략 가능 — 4절 |
| `VAPID_PRIVATE_JWK` | 웹 푸시 서명 비밀키(`push.js`) | 직원 알림 불가. 바꾸면 기존 구독이 모두 무효 |
| `NAVER_CLIENT_SECRET` | 네이버 로그인 토큰 교환 | 네이버 로그인 불가 |

`NAME_KEK` 과 `SENS_KEK` 은 서로 다른 값이어야 합니다 — 한 열쇠를 공유하면 SENS 자격을 갈아야 하는 날 저장된 성명까지 함께 못 읽게 됩니다.

두 열쇠는 모두 **32바이트 난수를 base64url(패딩 `=` 없음, 43글자)** 로 적은 값입니다. 워커가 이 형식(디코드해서 정확히 32바이트)을 검사하고, 틀리면 이 절을 가리키는 오류를 냅니다.
`wrangler secret put` 은 `wrangler.toml` 이 있는 폴더에서 실행하므로 `backend-base/worker/` 에서 합니다(Node 20 이상).

```sh
cd backend-base/worker

# NAME_KEK — 스크립트가 값과 넣을 명령을 함께 출력한다(npm run name-kek 도 같다)
node scripts/gen-name-kek.mjs
npx wrangler secret put NAME_KEK        # 출력된 값을 붙여 넣는다

# SENS_KEK — 문자를 쓸 때만. 위와 다른 새 값을 따로 만든다
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npx wrangler secret put SENS_KEK        # 방금 출력된 값을 붙여 넣는다

npx wrangler secret list                # 두 이름이 목록에 있는지 확인
```

`gen-name-kek.mjs` 의 출력 제목은 `NAME_KEK` 으로 고정이라 `SENS_KEK` 에는 위의 한 줄 명령을 씁니다(형식은 같습니다).
두 값 모두 한 번 넣고 바꾸지 마십시오 — `NAME_KEK` 을 바꾸면 저장된 성명을, `SENS_KEK` 을 바꾸면 저장된 SENS 자격을 읽을 수 없게 됩니다(SENS 자격은 관리자 화면에서 다시 등록하면 복구됩니다). 값은 터미널 기록에 남으니 붙여 넣은 뒤 창을 닫는 편이 낫습니다.
로컬 시험 값은 `backend-base/worker/.dev.vars` 에 두며 이 파일은 git 에 올리지 않습니다.

## 4. 외부 서비스

| 서비스 | 용도 | 기관이 준비할 것 |
|---|---|---|
| Cloudflare Workers · D1 · Pages | 서버 API, 기관별 DB, 화면 호스팅 | 계정, D1 데이터베이스(컨트롤 1개 + 기관마다 1개), Pages 프로젝트 |
| Cloudflare Workers AI | 연결추천 분석 워커(근거 코드 표시 순서만) | 같은 계정. 끄려면 분석 워커 `[vars] ENABLE_AI` |
| Naver Cloud Platform SENS | 결석 안내 문자(선택) | 기관 명의 SENS 프로젝트·발신번호. 자격은 관리자 화면에서 기관별로 등록(서버에는 `SENS_KEK` 로 감싸 저장) — 아래 「문자(SENS) 준비」 |
| Microsoft Entra ID | 직원 로그인(선택) | 다중 테넌트 SPA 앱 등록, redirect URI 에 화면 주소 |
| Google OAuth | 직원 로그인(선택) | OAuth 클라이언트, 승인된 JavaScript 원본에 화면 주소 |
| 네이버 로그인 | 직원 로그인(선택) | 애플리케이션 등록, 서비스 URL·Callback URL 에 화면 주소 |

로그인 제공자는 하나 이상이면 됩니다. 개발자 모드는 Microsoft 로그인으로만 열립니다.

### 문자(SENS) 준비 — 선택

**문자 없이 출결만 쓸 때**는 `SENS_KEK` 시크릿과 네이버 클라우드 SENS 계정을 모두 생략해도 됩니다.
그때는 문자를 보내려는 요청만 "이 기관의 문자 발송 자격이 등록되지 않았습니다…" 오류(HTTP 400)로 막히고,
출결·명단·로그인 등 나머지 기능은 그대로 동작합니다(`SENS_KEK` 은 문자 라우트 `backend-base/worker/src/sms.js` 가 `secretbox.js` 를 거쳐서만 씁니다).

문자를 쓸 때의 순서:

1. **네이버 클라우드 쪽** — 기관 명의 계정으로 콘솔에서
   1. Simple & Easy Notification Service(SENS) 에서 **SMS 프로젝트를 만든다**
   2. 그 프로젝트에 **발신번호를 사전등록**한다 — 서류 심사·승인이 필요하며, 승인 전 번호로는 한 통도 나가지 않습니다
   3. **API 인증키(Access Key · Secret Key)를 발급**한다(마이페이지 › 계정 관리 › 인증키 관리). Secret Key 는 만들 때만 보입니다
   4. 프로젝트의 **서비스 ID** 를 확인한다(`ncp:sms:kr:` 로 시작)

   메뉴 이름·심사 서류·소요 기간 등 세부는 바뀔 수 있으니 네이버 클라우드 콘솔 안내를 따릅니다.
2. **서버** — 3절대로 `SENS_KEK` 을 넣습니다(배포 담당자, 한 번).
3. **기관마다** — 기관 관리자가 화면의 **관리 › 보안 › [문자 키]** 에서 네 값
   (서비스 ID · Access Key · Secret Key · 발신번호)을 넣고 [저장] 한 뒤 **[시험발송]** 으로 확인합니다.
   저장한 키는 화면에 다시 나오지 않으며, 바꿀 때는 네 칸을 다시 채웁니다.
   (`deploy/index.html` 원본에는 문자 패널의 `발송 자격 · 시험발송` 구역(`#smsCred`)으로 적혀 있고, 화면을 그릴 때 보안 탭으로 옮겨지며 제목이 「문자 키」로 바뀝니다.)

## 5. 데이터베이스 준비

새 D1 을 만든 뒤 스키마를 겁니다(파일은 `backend-base/sql/`).

- 컨트롤 DB: `schema-control.sql`
- 기관 DB: `schema-d1.sql` → `migrate-d1-analysis.sql` **이 순서로 둘만**.
  나머지 `migrate-d1-*.sql` 은 `schema-d1.sql` 에 이미 들어 있고, 그중 `ALTER TABLE` 파일은
  새 DB 에 걸면 "duplicate column" 으로 실패합니다.

## 6. 기관 등록 — 화면이나 API 로만

기관·주소·관리자는 **개발자 화면 또는 API 로만** 등록합니다. 컨트롤 DB 를 SQL 로 직접 고치지
마십시오. 화면·API 경로는 주소 재사용 검사(`institution_slugs`)와 감사 기록(`control_audit`)을
함께 하는데, SQL 로 넣으면 둘 다 건너뜁니다.

1. 개발자 계정(`DEV_EMAIL_DOMAIN` + `DEV_ENTRA_TENANT_ID`)으로 로고를 눌러 Microsoft 로그인 → 개발자 화면.
2. [도메인 등록]에 기관 도메인과 접속 주소(slug)를 넣는다 — `POST /api/dev/institutions`.
   주소만 나중에 붙이거나 바꿀 때는 `PUT /api/dev/institutions/:domain/slug`.
3. `config/deploy.json` 의 `tenants` 에 그 주소와 D1 을 넣고 Worker 를 다시 배포한다(바인딩 `DB_<주소>` 가 생성된다).
4. 그 도메인 계정으로 처음 로그인한 사람이 기관명을 입력하면 첫 관리자가 된다.
   자기 도메인이 없는 기관은 개발자가 관리자를 지정한다 — `POST /api/dev/institutions/:domain/admins`.
5. 확인: `GET /api/public/<주소>/institution` · `GET /api/public/<주소>/classes`.

단계별 설명과 하면 안 되는 것은 [backend-base/README.md](../backend-base/README.md)의
"기관 증설" 절에 있습니다.

## 7. 기관 PC 프로그램 — `agent/`

기관 PC 동기화 프로그램은 설치 때 **기관 웹 주소**와 **서버 주소**를 묻습니다. 예시 설정은
`agent/config.example.json` 에 있습니다(기본값 없음). 자기 기관의
화면 주소(`appOrigin/<주소>`)와 Worker 주소(`apiBase`)를 넣으십시오.
자세한 것은 [agent/README.md](../agent/README.md).

## 8. 바꾼 뒤 확인

```bash
npm test                                  # 저장소 루트 — 화면 시험
(cd backend-base/worker && npm test)      # 서버 시험
```

배포 뒤에는 화면 주소에서 로그인 버튼이 보이는지(= `appOrigin` 이 그 주소인지),
로그인 직후 API 호출이 CORS 로 막히지 않는지(= `CORS_ALLOWED_ORIGINS`)를 확인하십시오.
