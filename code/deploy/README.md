# `deploy/` — 프론트 배포 원본

Cloudflare Pages 에 올라가는 정적 파일이 모두 여기 있습니다.
**이 폴더의 파일이 그대로 공개되는 것은 아닙니다.** 무엇을 올릴지는 `../scripts/build-pages.mjs` 가 정합니다.

## 배포

평소에는 **GitHub push 로 자동 배포**됩니다. Pages 설정은 두 줄이 전부입니다.

```
빌드 명령            node scripts/build-pages.mjs
빌드 출력 디렉터리   dist
```

Git 연동이 막혔을 때만 저장소 루트에서 수동 배포합니다.

```
./deploy.sh
```

**`npx wrangler pages deploy deploy` 를 직접 치지 마십시오.** 두 가지가 조용히 어긋납니다.
① 현재 git 브랜치가 `main` 이 아니면 프로덕션이 아니라 **프리뷰 URL 로 갑니다.**
② wrangler 는 `.gitignore` 를 읽지 않아 **이 폴더의 모든 파일(숨김파일 포함)이 공개됩니다.**
`deploy.sh` 는 `scripts/build-pages.mjs` 로 `dist/` 를 만든 뒤 그것만 올리고, 배포 후 자동 검증합니다.

## 무엇이 공개되는가 — `scripts/build-pages.mjs`

공개 목록은 **`../scripts/build-pages.mjs` 한 곳**에만 있습니다. 배열이 둘인데,
어느 쪽에 넣느냐가 **"그 파일이 없을 때 어떻게 되는가"** 를 정합니다.

| 배열 | 없을 때 | 들어가는 것 |
|---|---|---|
| `PUBLIC` | **빌드를 멈춘다**(`process.exit(1)`) | 화면의 주요 버튼이 가리키는 파일. 없는 채로 배포되면 담당자가 404 를 받는다 |
| `OPTIONAL` | 건너뛰고 배포는 계속된다 | 없어도 화면이 그대로 동작하는 파일. 빠진 이름은 빌드 로그 끝에 반드시 찍힌다 |

두 배열 중 어디에도 없는 파일은 **올라가지 않습니다.** 공개 목록을 늘리려면
`scripts/build-pages.mjs` 의 맞는 배열에 **의도적으로** 추가하십시오.

### 이 폴더의 파일

| 파일 | 공개 | 역할 |
|---|:--:|---|
| `index.html` | ✅ PUBLIC | 앱 본체(단일 파일) |
| `sw.js` | ✅ PUBLIC | 서비스워커. 셸 캐시 · 폰트 캐시 |
| `tc-sync.js` · `paper-flip.js` | ✅ PUBLIC | 담당자 PC 동기화 연결 · 페이지 넘김 효과 |
| `tc-xlsx.js` | ✅ PUBLIC | 엑셀 내려받기·올리기 공용 모듈 |
| `wasm/tc-web.js` | ✅ PUBLIC | Rust 화면 계산부(WASM, base64 내장). `rust/wasm/tc-web/build.sh` 의 생성물 — 직접 고치지 말 것 |
| `manifest.webmanifest` · `icon-192.png` · `icon-512.png` | ✅ PUBLIC | PWA 설치 정보와 아이콘 |
| `redirect.html` | ✅ PUBLIC | MSAL 팝업 착지 페이지. **일부러 비어 있음** — 내용을 넣지 말 것(팝업이 앱 전체를 재실행해 충돌) |
| `robots.txt` | ✅ PUBLIC | 착한 크롤러용 `Disallow: /` |
| `_headers` | ✅ PUBLIC | `X-Robots-Tag: noindex` 외 보안 헤더. **이 파일이 없으면 검색엔진 차단이 조용히 풀린다** |
| `_redirects` | ✅ PUBLIC | 기관 주소(`/yh` 등) SPA 폴백. **이 파일이 없으면 기관 주소가 404 라 앱이 열리지 않는다** |
| `download/*.zip`, `download/*.txt` | ✅ zip 은 PUBLIC · 매뉴얼은 OPTIONAL | 담당자 PC 설치본 · 사용 매뉴얼 |
| `fonts/*.woff2`, `fonts/OFL.txt` | ➖ OPTIONAL | 자체 호스팅 서체와 라이선스 전문. 없으면 대체 글꼴로 **동작은 그대로** |
| `fonts/font-face.css` | ❌ | `@font-face` 참고본. 실제 선언은 `index.html` 에 인라인돼 있다 |
| `README.md` | ❌ | 이 문서 |
| `.gitignore` | ❌ | — |

### 설치 ZIP 은 이 저장소에 없습니다

`download/*.zip`(각 약 21MB)은 빌드 결과물이라 저장소에 넣지 않았습니다. `scripts/build-pages.mjs` 는 두 ZIP 이
없으면 멈추므로, Pages 빌드 전에 만들어 `deploy/download/` 에 두십시오.

```
node rust/scripts/package.mjs              # Rust 판(운영) 설치 ZIP → rust/dist/ (SHA256SUMS.txt 포함)
cd agent && npm ci && npm run package:local   # JS 원본 판 local-first ZIP
cd agent && npm run package -- --publish      # JS 원본 판 동기화 설치본 → deploy/download/
```

## `_redirects` — 순서가 전부다

규칙은 위에서 아래로 훑어 **처음 맞는 하나만** 적용됩니다.
맨 아래 `/*  /index.html  200` 이 SPA 폴백인데, 이것이 먼저 걸리면 **404 가 아니라 200 으로 HTML 이 내려갑니다.**

- zip 이 삼켜지면 → 담당자가 탐색기에서 "손상된 압축" 을 봅니다(내용이 HTML 이니 맞는 말입니다).
- 서체가 삼켜지면 → **아무도 아무 말을 안 해 줍니다.** 브라우저가 HTML 을 폰트로 파싱하려다 조용히 실패하고 대체 글꼴로 떨어질 뿐입니다.
- `robots.txt` 가 삼켜지면 → 크롤러가 HTML 을 받아 `Disallow` 를 못 읽습니다.

그래서 실제로 올라가는 파일들을 **폴백보다 위에** 자기 자신으로 200 이라고 먼저 못박아 둡니다.
`/fonts/*` 만 와일드카드를 쓰는데, 서체 파일이 늘어날 때 한 줄씩 못박는 방식이 잊히면
위의 "조용한 실패" 가 그대로 재발하기 때문입니다.

## 운영 이관 전 확인 목록

배포 뒤 `deploy.sh` 가 아래를 자동으로 검사합니다. 수동 배포가 아니었다면 눈으로 확인하십시오.
(`?cb=` 는 필수입니다 — Cloudflare 엣지가 URL 단위로 캐시해서, 안 붙이면 이미 바뀐 파일이 옛 상태로 보입니다.)

- [ ] **검색엔진 차단** — `/` 응답에 `x-robots-tag: noindex` 헤더가 살아 있는가
- [ ] **기관 주소** — `/yh` 같은 기관 주소가 404 가 아니라 앱을 여는가(`_redirects`)
- [ ] **팝업 착지 페이지** — `/redirect.html` 이 앱으로 바뀌지 않았는가(비어 있어야 정상)
- [ ] **robots.txt** — `Disallow: /` 가 살아 있는가
      (크기로 비교하지 마십시오. Cloudflare 의 Managed robots.txt 가 zone 차원에서 자기 블록을 앞에 붙여 내려주므로 원본과 영영 같지 않습니다.
      **검색 노출을 실제로 막는 것은 위의 `noindex` 헤더입니다.**)
- [ ] **설치본** — `/download/todaysconnection-sync-installer.zip` 이 zip 그대로 내려오는가(크기가 `index.html` 과 같으면 폴백이 삼킨 것)
- [ ] **서체** — `/fonts/tc-square-round-{regular,bold}.woff2` 가 원본과 바이트 수가 같은가
- [ ] **비공개** — `/README.md` 가 공개되지 않았는가(앱 폴백이 받으므로 크기가 `index.html` 과 같아야 "없음")

## 규칙

- **이 폴더에 도구 상태·자격증명 파일을 두지 마십시오.** `.wrangler/` 같은 도구 디렉터리가 여기 생기면
  `npx wrangler pages deploy deploy` 를 직접 쳤을 때 그대로 공개됩니다. 도구 상태는 저장소 밖에 둡니다.
- **`sw.js` 의 `SHELL_CACHE` 는 화면에서 담당자가 눌러야 하는 것이 바뀌면 함께 올립니다.**
  올리지 않으면 배포한 뒤에도 담당자는 없어진 버튼을 누르는 옛 화면을 봅니다.
  `test/shell-cache-guard.mjs` 가 이 규칙을 대신 지킵니다.
- 데이터는 서버(Cloudflare D1)에 저장됩니다. `localStorage` 는 폴백입니다.
