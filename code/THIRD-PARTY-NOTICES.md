# 제3자 구성요소 고지 (Third-Party Notices)

**오늘의연결 (Today's Connection)** — Copyright 2026 ConnectnAI

이 파일은 오늘의연결이 사용하는 제3자 오픈소스 구성요소와 각각의 라이선스를
기록한 것입니다. 아래 구성요소는 각 권리자의 저작물이며, 그 라이선스 조건에
따라 사용됩니다. 오늘의연결 자체의 라이선스(Apache-2.0 / CC BY 4.0)는
이들에게 적용되지 않습니다.

> 갱신 기준일: 2026-09-16 (직전 2026-09-11) · 의존성을 추가·변경하면 **이 파일도
> 함께 고쳐야 합니다**(§5 재생성 방법 참고). 준수 의무는 배포 시점의 실제 구성요소
> 기준입니다.
>
> 2026-09-16 변경: 손글씨 서체를 **자체 호스팅**으로 들였습니다 → §4.1.
> 저장소가 서체 파일을 직접 재배포하는 첫 사례라 조건이 다릅니다.

---

## 1. 서버 — Cloudflare Workers 백엔드 (`backend-base/worker`)

| 구성요소 | 버전 | 라이선스 | 용도 |
|---|---|---|---|
| [hono](https://github.com/honojs/hono) | ^4.13.5 | MIT | HTTP 라우팅 프레임워크 |
| [jose](https://github.com/panva/jose) | ^6.2.10 | MIT | JWT/JWS 검증 (Entra·Google 토큰) |
| [wrangler](https://github.com/cloudflare/workers-sdk) | ^4.127.1 | MIT **또는** Apache-2.0 (듀얼) | 개발·배포 도구 (dev 의존성) |

## 2. 로컬 동기화 에이전트 (`agent`) — 기관 PC에서 실행

| 구성요소 | 버전 | 라이선스 | 용도 |
|---|---|---|---|
| [express](https://github.com/expressjs/express) | ^4.21.2 | MIT | 로컬 관리 화면 서버 |
| [got](https://github.com/sindresorhus/got) | ^14.4.5 | MIT | 서버 API 호출 |
| [node-cron](https://github.com/node-cron/node-cron) | ^3.0.3 | **ISC** | 주기 동기화 스케줄 |
| [csv-parse](https://github.com/adaltas/node-csv) | ^5.6.0 | MIT | CSV 읽기 |
| [csv-stringify](https://github.com/adaltas/node-csv) | ^6.5.2 | MIT | CSV 쓰기 |
| [@yao-pkg/pkg](https://github.com/yao-pkg/pkg) | ^6.22.0 | MIT | 단일 실행파일 패키징 (dev 의존성) |
| [esbuild](https://github.com/evanw/esbuild) | ^0.28.2 | MIT | 번들링 (dev 의존성) |
| [archiver](https://github.com/archiverjs/node-archiver) | ^8.0.0 | MIT | 설치 패키지 압축 (dev 의존성) |

> ⚠️ **에이전트는 실행파일로 배포됩니다.** 실행파일 안에는 Node.js 런타임과 위
> 라이브러리가 함께 들어갑니다. 이는 "배포"에 해당하므로, 설치 패키지에
> `LICENSE`·`NOTICE`·이 파일을 **함께 넣어야 합니다**
> (docs/legal/배포-라이선스-준수.md §3).
>
> Node.js 자체: MIT 라이선스(일부 구성요소는 별도 고지 —
> <https://github.com/nodejs/node/blob/main/LICENSE>).

## 3. 백엔드 베이스 / 로컬 DB 도구 (`backend-base`)

| 구성요소 | 버전 | 라이선스 | 용도 |
|---|---|---|---|
| [mssql](https://github.com/tediousjs/node-mssql) | ^11.0.1 | MIT | SQL Server/Azure SQL 클라이언트 |
| [@azure/identity](https://github.com/Azure/azure-sdk-for-js) | ^4.5.0 | MIT | Azure 인증 |
| [jsdom](https://github.com/jsdom/jsdom) | ^30.0.1 | MIT | 화면 테스트 (dev 의존성) |
| `mcr.microsoft.com/azure-sql-edge` 컨테이너 이미지 | latest | **독점(Microsoft EULA)** | 로컬 개발용 DB |

> ⚠️ **azure-sql-edge 이미지는 오픈소스가 아닙니다.** Microsoft 사용 조건에
> 따르며, 이 저장소에 포함되지도 재배포되지도 않습니다(개발자가 각자 내려받아
> 씁니다). 재배포하거나 이미지를 포함한 번들을 만들지 마십시오.

## 4. 브라우저에서 불러오는 구성요소 (PWA 프론트)

아래 표의 구성요소는 저장소에 파일로 포함하지 않고, 실행 시 CDN에서
불러옵니다. **재배포에는 해당하지 않지만**, 이용자 브라우저가 외부 CDN에
접속한다는 사실은 개인정보처리방침에 적어야 합니다.

> **예외가 하나 생겼습니다 — §4.1 의 손글씨 서체는 저장소에 파일로 들어 있고
> 우리 서버가 직접 서빙합니다.** 그쪽은 재배포에 해당하므로 조건이 다릅니다.

| 구성요소 | 버전 | 라이선스 | 출처 |
|---|---|---|---|
| [@azure/msal-browser](https://github.com/AzureAD/microsoft-authentication-library-for-js) | 5.19.0 | MIT | jsdelivr CDN |
| [idb-keyval](https://github.com/jakearchibald/idb-keyval) | 6.2.1 | **Apache-2.0** | jsdelivr CDN |
| IBM Plex Sans KR | — | SIL Open Font License 1.1 | Google Fonts |
| Nanum Pen Script | — | SIL Open Font License 1.1 | Google Fonts |
| JetBrains Mono | — | SIL Open Font License 1.1 | Google Fonts |

> 서체를 나중에 저장소에 직접 넣게 되면(자체 호스팅), OFL 1.1 조건이
> **재배포 조건으로 살아납니다** — 서체 파일과 함께 `OFL.txt` 를 넣고,
> 서체를 수정한 경우 Reserved Font Name 을 쓰지 않아야 합니다.
>
> ↑ **2026-09-16, 실제로 그렇게 됐습니다.** 위 경고대로 처리한 내역이 §4.1 입니다.

### 4.1 자체 호스팅 서체 — 저장소에 포함되어 **재배포됩니다**

★ 2026-09-16 — **서체가 두 벌이 됐습니다.** 화면이 이렇게 갈립니다.

| 구성요소 | 버전 | 라이선스 | 용도 |
|---|---|---|---|
| 나눔손글씨 할아버지의나눔 (클로바 나눔손글씨) — [출처](https://hangeul.naver.com/font/clova) | 1.001_20220203 | **SIL Open Font License 1.1** | **강사 동선** — 진입 표지 · 공개 첫 화면 · 강사 코드 게이트 · 강사 출석부 (`deploy/fonts/`) |
| 나눔스퀘어라운드 (NanumSquareRound) — [출처](https://hangeul.naver.com/2017/nanum) | 1.000 (2017) | **SIL Open Font License 1.1** | **업무 화면** — 담당자 · 관리자 · 개발자 화면 (`deploy/fonts/`) |

두 서체 모두 네이버 글꼴의 **수정본(Modified Version)** 이고, 라이선스 전문 한 벌
(`deploy/fonts/OFL.txt`, §1·§2 로 나눠 적었습니다)이 둘을 함께 덮습니다.

#### 4.1.1 손글씨 — 나눔손글씨 할아버지의나눔

저장소에 들어 있는 파일은 **같은 서체를 unicode-range 로 쪼갠 두 조각**입니다. 라이선스
조건은 둘 다 동일하게 적용됩니다.

| 파일 | 담은 글자 | 바이트 |
|---|---|---|
| `nanum-handwriting-grandpa-ks.woff2` | 상용 음절 2,350자 + 영문·숫자·기호 160자 | 560,592 |
| `nanum-handwriting-grandpa-rest.woff2` | 나머지 한글 음절 8,822자 | 2,474,812 |

저작권자: **NAVER Corporation** (2019, CLOVA AI OCR Team). 폰트 파일 안의
저작권 문구를 그대로 옮기면 — `Copyright (c) 2019 NAVER Corporation. All rights
reserved. Font created by CLOVA AI OCR Team.`

**웹 서빙(재배포) 가능 여부 — 가능합니다.** 네이버 공식 안내를 직접 확인했습니다.

  · <https://hangeul.naver.com/font> — "네이버 마루 부리 글꼴과 **클로바 나눔손글씨도
    나눔 글꼴과 같은 오픈 라이선스 글꼴로 동일한 저작권 규정을 적용받습니다.**",
    "모든 글꼴은 다운로드 혹은 **웹폰트 URL**을 통해 자유롭게 사용할 수 있습니다.",
    "**글꼴 자체를 유료로 판매하는 것을 제외한 상업적인 사용이 가능합니다.**"
  · <https://help.naver.com/support/contents/contents.help?serviceNo=1074&categoryNo=3497>
    — "This Font Software is licensed under the SIL Open Font License, Version 1.1."
    (네이버 고지: 한글 번역본은 참고용이고 **법적 효력은 영문에 한합니다.**)
  · OFL 1.1 원문은 `use, study, copy, merge, **embed**, modify, **redistribute**` 를
    명시적으로 허용합니다. 금지는 단 하나 — 폰트 **자체의 단독 판매**입니다
    ("Neither the Font Software nor any of its individual components ... may be sold
    by itself"). 우리는 서비스에 얹어 쓰는 것이므로 여기 걸리지 않습니다.

**우리가 파일에 가한 변경과 그에 따른 의무 처리:**

  1. 원본 TTF(5,645,088바이트)에서 글자 집합을 추려 WOFF2 로 변환하고, 첫 방문
     전송량을 줄이려고 **두 조각으로 분할**했습니다(합계 3,035,404바이트). OFL 은
     이것을 **Modified Version** 으로 봅니다 — "by adding to, deleting, or
     substituting ... **or by changing formats**". 수정 자체는 명시적으로 허용됩니다.
     한글 11,172자는 하나도 버리지 않았습니다(2,350 + 8,822, 겹침 0).
  2. 수정본이므로 **Reserved Font Name 조항**이 걸립니다 — "No Modified Version
     ... may use the Reserved Font Name(s)". 네이버 라이선스 전문의 예약어 목록에
     `Nanum`·`나눔`·`나눔손글씨` 가 들어 있고, 원본 파일의 이름이 `Nanum
     HarABeoJiEuiNaNum` 이었습니다. 그래서 **파일 안의 글꼴 이름을 바꿨습니다** —
     `TC Handwriting Grandpa` (한글 `TC 손글씨 할아버지`). 원저작권 표시는
     지우지 않았습니다.
     · 이 제한은 `"the primary font name as presented to the users"` 에만 걸리므로
       **파일명**(`nanum-handwriting-grandpa-*.woff2`)은 해당하지 않습니다. 출처를
       알아보라고 그대로 두었습니다.
     · CSS 의 `font-family` 는 `@font-face` 가 정하므로 이 개명은 화면에 영향이
       없습니다. 다만 `local()` 로 이 글꼴을 찾으려 하면 안 됩니다.
  3. 고지 의무("each copy contains the above copyright notice and this license")는
     **두 겹**으로 처리했습니다.
     · `deploy/fonts/OFL.txt` — 라이선스 전문. 빌드가 글꼴과 함께 싣습니다
       (`scripts/build-pages.mjs` 의 OPTIONAL).
     · woff2 파일 자체의 `name` 테이블 — 저작권(nameID 0)·라이선스(nameID 13)·
       라이선스 URL(nameID 14). OFL 이 인정하는 "machine-readable metadata fields"
       방식입니다. OFL.txt 가 빠져도 폰트가 자기 라이선스를 들고 다닙니다.
       **두 조각 모두에 동일하게 넣었습니다** — 조각 하나만 따로 떼어 가도 라이선스가
       따라갑니다.

> ⚠️ **해석이 갈릴 수 있는 지점 2건** (추측으로 메우지 않고 근거를 밝혀 둡니다)
>
> 1. **클로바 전용 안내문이 OFL 보다 넓게 읽힙니다.** 원 배포처
>    <https://clova.ai/handwriting/list.html> 의 유의사항은 "나눔손글씨 글꼴을
>    **유상으로 제공, 판매, 배포하는 것은 금지**됩니다" 라고 적고 있습니다. OFL 은
>    '폰트 단독 판매'만 금지하는데 이 문구는 문언상 더 넓습니다. hangeul.naver.com
>    이 "나눔글꼴과 동일한 규정" 이라고 못박고 있어 OFL 해석이 합리적이고, 우리처럼
>    자사 서비스에서 웹폰트로 쓰는 것은 어느 쪽으로 읽어도 걸리지 않습니다. 다만
>    **폰트를 유료 상품의 핵심으로 재판매하는 모델로 가면 법무 확인이 필요합니다.**
> 2. **예약어 목록에 클로바 시리즈 이름이 명시돼 있지 않습니다.** 네이버 라이선스
>    전문의 Reserved Font Name 목록은 2010년 기준이라 "할아버지의나눔" 같은 개별
>    명칭이 없습니다. 우리는 **보수적으로** 개명하는 쪽을 택했으므로 어느 해석이든
>    안전합니다.
>
> ⚠️ 같은 페이지에 "**무료 제공 기간은 당사의 사정에 따라 예고 없이 변동될 수
> 있습니다**" 라는 문구가 있습니다. 다만 OFL 1.1 은 한 번 준 권리를 회수할 수 없는
> (irrevocable) 라이선스이므로, 이미 받은 사본에 대한 우리 권리는 유지됩니다.
> 이 문구는 **앞으로의 배포 중단** 가능성으로 읽는 것이 맞습니다 — 원본 TTF 사본을
> 따로 보관해 두십시오.

#### 4.1.2 고딕(라운드) — 나눔스퀘어라운드   (2026-09-16 추가)

| 파일 | 담은 글자 | 굵기 | 바이트 |
|---|---|---|---|
| `tc-square-round-regular.woff2` | 한글 2,479자 + 비한글 1,099자 | 400 | 159,772 |
| `tc-square-round-bold.woff2` | 한글 2,479자 + 비한글 1,099자 | 700 | 164,764 |

저작권자: **NAVER Corporation** (2017), 디자인 **Sandoll Communications Inc.**
폰트 파일 안의 저작권 문구 그대로 — `Copyright (c) 2017 NAVER Corporation. All rights
reserved. Font designed by Sandoll Communications Inc.`

**웹 서빙(재배포) 가능 여부 — 가능합니다.** 손글씨보다 근거가 더 분명합니다.

  · <https://help.naver.com/service/30016/contents/18088?lang=ko> — 네이버 나눔글꼴
    라이선스 안내(공식 전문). 저작권 선언문의 Reserved Font Name 목록에
    **`NanumSquareRound` 가 이름으로 직접 올라가 있고**, 바로 뒤에 "This Font Software
    is licensed under the **SIL Open Font License, Version 1.1**." 이 붙습니다.
    (네이버 고지: 한글 번역본은 참고용이고 **법적 효력은 영문에 한합니다.**)
  · <https://hangeul.naver.com/font> — "네이버 글꼴은 본 저작권 안내와 **라이선스 전문을
    포함해서** 다른 소프트웨어와 번들하거나 **재배포 또는 판매가 가능**하고 자유롭게
    수정, 재배포하실 수 있습니다."
  · 네이버 스스로 공식 CDN(`hangeul.pstatic.net`)에서 같은 서체의 WOFF2 를 웹폰트로
    서빙하고 있습니다.

**우리가 파일에 가한 변경과 그에 따른 의무 처리:**

  1. 원본 TTF(`NanumSquareRoundR.ttf` 1,063,276 · `NanumSquareRoundB.ttf` 1,030,948)에서
     글자 집합을 추려 WOFF2 로 변환했습니다. OFL 은 이것을 **Modified Version** 으로
     봅니다 — "by adding to, deleting, or substituting ... **or by changing formats**".
     (SIL OFL FAQ 2.6 은 서브셋을 명시적으로 Modified Version 으로 규정합니다.)
  2. 수정본이므로 **Reserved Font Name 조항**이 걸립니다. 예약어 목록에 `Nanum`·`나눔`·
     **`NanumSquareRound`** 가 들어 있으므로 **파일 안의 글꼴 이름을 바꿨습니다** —
     `TC Square Round` (Regular / Bold). 원저작권 표시(nameID 0)는 지우지 않았습니다.
     · 이 제한은 `"the primary font name as presented to the users"` 에만 걸리므로
       **파일명**(`tc-square-round-*.woff2`)은 해당하지 않습니다.
     · 원본의 `nameID 7`(상표: "NanumSquareRoundR is a registered trademark of NAVER
       Coporation" — 원문 오타 포함)은 **제거했습니다.** 수정본에 남겨 두면 사실과
       다르고, 상표는 저작권 라이선스와 별개 문제이므로 보수적으로 뺐습니다.
  3. 고지 의무는 손글씨와 **같은 두 겹**으로 처리했습니다.
     · `deploy/fonts/OFL.txt` §2 — 저작권 고지 + 라이선스 전문(한 벌이 두 서체를 덮습니다).
       ★ **네이버 공식 배포 zip 에는 LICENSE 텍스트 파일이 들어 있지 않습니다**(실측 확인).
       그래서 전문을 우리가 직접 동봉합니다.
     · woff2 파일의 `name` 테이블 — 저작권(nameID 0) 보존 + 라이선스(nameID 13)·
       URL(nameID 14). **원본은 이 두 칸에 OFL 이 아니라 `NAVER Corporation` /
       `http://www.navercorp.com` 을 담고 있어** OFL 1.1 문구와 공식 URL 로 바로잡았습니다.

> ⚠️ **적용 범위를 분명히 해 둘 지점 1건**
>
> **나눔스퀘어(라운드 아님)는 이 고지의 대상이 아닙니다.** 우리가 쓰는 것은 나눔스퀘어
> **"라운드"** 이고, 라운드는 네이버 공식 예약어 목록에 이름이 직접 박혀 있어 OFL 적용이
> 명확합니다. 반면 `NanumSquare`(라운드 아님)는 같은 목록에 **없고** 상표 명의도 산돌로
> 달라서 근거가 약합니다. 앞으로 나눔스퀘어(일반)를 추가로 쓰려 한다면 그때 네이버에
> 서면 확인을 받으십시오. 지금 배포물에는 들어 있지 않습니다.

> 📌 **기술 메모 — 이 서체의 한글 커버리지는 2,479자입니다(11,172자가 아닙니다).**
> 원본 8개 파일(TTF/OTF × L/R/B/EB) 전부를 실측한 결과, 현대 한글 11,172자 중 **진짜
> 외곽선이 있는 글자는 2,479자뿐**이고 나머지 8,693자는 `cmap` 에만 올라 있고 글리프가
> 비어 있습니다. 그대로 실으면 희귀 음절이 든 참여자 이름이 네모(두부)도 아니고 **빈칸으로
> 사라집니다.** 그래서 속이 찬 글자만 담았고, 빠진 글자는 브라우저가 OS 한글 고딕으로
> 그립니다(고딕→고딕이라 티가 거의 안 납니다). 라이선스 문제가 아니라 원본의 한계입니다.
> **강사 화면은 손글씨(11,172자 전수)라 참여자 이름이 깨질 자리가 없습니다.**


## 5. 전이 의존성(transitive dependencies)

위 표는 **직접 의존성**입니다. 실제 설치 트리에는 전이 의존성이 함께 들어옵니다.
2026-09-11 기준 세 곳(`backend-base/worker`, `agent`, `backend-base`)의 설치
트리 전체(중복 제거 345개 패키지)를 훑은 결과는 다음과 같습니다.

| 라이선스 | 개수 | 성격 |
|---|---|---|
| MIT | 281 | 허용형 |
| Apache-2.0 | 18 | 허용형 |
| ISC | 17 | 허용형 |
| BSD-3-Clause / BSD-2-Clause / 0BSD | 12 | 허용형 |
| BlueOak-1.0.0 | 6 | 허용형 |
| MIT OR Apache-2.0 등 듀얼 | 6 | 허용형 |
| MIT-0 / CC0-1.0 | 4 | 허용형(사실상 퍼블릭 도메인) |
| **LGPL-3.0-or-later** | **1** | **약한 카피레프트 — 아래 참고** |

**AGPL·GPL·SSPL·BUSL·CC BY-NC 구성요소는 없습니다.** Apache-2.0 공개와
충돌하는 구성요소는 확인되지 않았습니다.

### 5.1 확인된 LGPL 구성요소 1건 — 배포물에 들어가지 않음

```
@img/sharp-libvips-darwin-arm64   LGPL-3.0-or-later
  ← sharp@0.35.2  ← miniflare  ← wrangler@4.127.1  (devDependency)
```

libvips 의 사전 빌드 바이너리입니다. 경로는 **wrangler(개발·배포 도구) 한
갈래뿐**이며, 다음 사실 때문에 LGPL 의무가 발생하지 않습니다.

  · `wrangler` 는 `devDependencies` 입니다 — 개발자 PC에만 설치됩니다.
  · Workers 로 올라가는 번들(`wrangler deploy`)에는 포함되지 않습니다.
    Workers 런타임은 네이티브 바이너리를 실행할 수 없습니다.
  · 에이전트 실행파일(`agent`)의 의존성 트리에는 존재하지 않습니다.
  · LGPL 의 의무(전문 동봉, 대응 소스 제공, 교체 가능성 보장)는 **배포
    시점**에 생깁니다. 우리는 이것을 배포하지 않습니다.

> ⚠️ 이 판단이 깨지는 경우가 하나 있습니다 — **`node_modules` 를 포함한
> 압축본이나 개발환경 이미지(Docker 등)를 남에게 전달하면** 그 순간
> 배포가 되어 LGPL 의무가 살아납니다. 배포용 산출물에 `node_modules` 를
> 넣지 마십시오(docs/legal/배포-라이선스-준수.md §3.3).

### 5.2 라이선스 미표기로 잡히는 3건 — 실제 의존성이 아님

`beep-boop`, `blake3-js`, `tedious-benchmarks` 는 자동 스캔에서
"UNKNOWN" 으로 잡히지만 설치된 패키지가 아닙니다. 각각
`github-from-package/example/`, `blake3-wasm/dist/wasm/*/`,
`tedious/benchmarks/` 안에 들어 있는 **예제·벤치마크·wasm 하위
package.json** 이며, 상위 패키지(MIT)의 라이선스를 따릅니다. 스캔 결과에
다시 나타나도 조치할 것이 없습니다.

### 5.3 목록을 다시 만드는 방법

배포 전마다 아래를 돌려, 위 표와 달라진 점이 없는지 확인하십시오.

```bash
# 각 패키지 디렉터리에서
npx license-checker-rseidelsohn --production --summary
npx license-checker-rseidelsohn --production --csv --out /tmp/licenses.csv

# 카피레프트가 새로 들어왔는지만 빠르게 확인
npx license-checker-rseidelsohn --production --onlyAllow \
  "MIT;MIT-0;ISC;Apache-2.0;BSD-2-Clause;BSD-3-Clause;0BSD;BlueOak-1.0.0;Unlicense;CC0-1.0"
```

마지막 명령은 위 LGPL 1건 때문에 `backend-base/worker` 에서는 실패합니다
(정상입니다 — §5.1). 그 1건 외에 무언가가 더 걸리면 **새 라이선스가 들어온
것**이므로 배포를 멈추고 확인하십시오. 특히 GPL·AGPL·SSPL·BUSL 과 상업적
이용을 제한하는 CC BY-NC 계열은 그 자리에서 막아야 합니다.

라이선스 필드에 의존하지 않고 직접 훑는 방법(도구 설치가 막힐 때):

```bash
find node_modules -name package.json | while read f; do
  node -e "try{const p=require('$PWD/'+'$f');if(p.name&&p.version)
    console.log((typeof p.license==='string'?p.license:JSON.stringify(p.license||p.licenses||'UNKNOWN'))+'\t'+p.name)}catch(e){}"
done | sort -u | grep -iE "GPL|MPL|EPL|CDDL|SSPL|BUSL|NC|UNKNOWN"
```

## 6. 라이선스 전문

각 구성요소의 라이선스 전문은 설치 트리의 `node_modules/<패키지>/LICENSE` 에
들어 있습니다. MIT·ISC·BSD·Apache-2.0 은 **저작권 고지와 라이선스 전문을
배포물에 포함**할 것을 요구하므로, 실행파일·설치 패키지를 만들 때는 그 파일들을
모아 `THIRD-PARTY-LICENSES.txt` 로 함께 넣습니다(생성 방법은
docs/legal/배포-라이선스-준수.md §3.2).

## 7. Rust 구성요소 (`rust/`) — 서버 워커·화면 계산부(WASM)·기관 PC 프로그램

운영 중인 서버(Cloudflare Worker)와 화면 계산부(WASM), 기관 PC 프로그램은 `rust/` 의 Rust 코드로 빌드합니다.
이 코드 자체는 저장소의 나머지와 같이 **Apache-2.0** 입니다(2026-11-12 `Cargo.toml` 표기 정렬).
아래는 두 작업공간(`rust/` = PC, `rust/wasm/` = 서버·화면)이 쓰는 외부 크레이트 전체 323개입니다
(2026-11-12 `cargo metadata` 기준 · 빌드·시험 전용 크레이트 포함).

| 라이선스 표기 | 개수 |
|---|---|
| MIT OR Apache-2.0 | 164 |
| MIT | 53 |
| Apache-2.0 OR MIT | 45 |
| Unicode-3.0 | 22 |
| Unlicense OR MIT | 8 |
| Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | 5 |
| Apache-2.0 | 5 |
| Zlib | 2 |
| Apache-2.0 OR ISC OR MIT | 2 |
| MIT AND BSD-3-Clause | 2 |
| MIT OR Apache-2.0 OR LGPL-2.1-or-later | 2 |
| ISC | 2 |
| CDLA-Permissive-2.0 | 2 |
| 0BSD OR MIT OR Apache-2.0 | 1 |
| (Apache-2.0 OR MIT) AND BSD-3-Clause | 1 |
| MIT OR Apache-2.0 OR Zlib | 1 |
| MIT OR Zlib OR Apache-2.0 | 1 |
| Apache-2.0 AND ISC | 1 |
| Apache-2.0 OR BSL-1.0 | 1 |
| BSD-3-Clause | 1 |
| Zlib OR Apache-2.0 OR MIT | 1 |
| (MIT OR Apache-2.0) AND Unicode-3.0 | 1 |

- **카피레프트(GPL·AGPL·SSPL·BUSL)만으로 묶인 크레이트는 없습니다.** `LGPL-2.1-or-later` 가 보이는 2건은 `MIT OR Apache-2.0 OR LGPL-2.1-or-later` 의 선택지이며, 이 저장소는 MIT 또는 Apache-2.0 으로 씁니다.
- `Unicode-3.0`(ICU 데이터)·`CDLA-Permissive-2.0`(루트 인증서 데이터)·`Zlib`·`ISC`·`BSL-1.0`·`0BSD` 은 모두 허용형입니다.
- 기관 PC 프로그램(실행 파일)을 배포할 때는 이 크레이트들의 저작권 고지·라이선스 전문을 함께 넣습니다(§6 과 같은 방법 — `cargo about` 또는 각 크레이트의 `LICENSE*` 모음).

다시 만드는 방법:

```bash
cd rust && cargo metadata --format-version 1 | jq -r '.packages[] | [.name,.version,.license] | @tsv' | sort -u
cd rust/wasm && cargo metadata --format-version 1 | jq -r '.packages[] | [.name,.version,.license] | @tsv' | sort -u
```

<details><summary>크레이트 전체 목록 (323개)</summary>

| 크레이트 | 판 | 라이선스 | 쓰는 곳 |
|---|---|---|---|
| `adler2` | 2.0.1 | 0BSD OR MIT OR Apache-2.0 | PC · 서버·화면 |
| `aead` | 0.5.2 | MIT OR Apache-2.0 | 서버·화면 |
| `aead` | 0.6.1 | MIT OR Apache-2.0 | PC |
| `aes` | 0.8.4 | MIT OR Apache-2.0 | 서버·화면 |
| `aes` | 0.9.3 | MIT OR Apache-2.0 | PC |
| `aes-gcm` | 0.10.3 | Apache-2.0 OR MIT | 서버·화면 |
| `aes-gcm` | 0.11.1 | Apache-2.0 OR MIT | PC |
| `aho-corasick` | 1.1.5 | Unlicense OR MIT | PC · 서버·화면 |
| `android_system_properties` | 0.1.6 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `anyhow` | 1.0.104 | MIT OR Apache-2.0 | PC |
| `arbitrary` | 1.5.0 | MIT OR Apache-2.0 | PC |
| `async-trait` | 0.1.92 | MIT OR Apache-2.0 | 서버·화면 |
| `atoi_simd` | 0.16.1 | MIT OR Apache-2.0 | PC |
| `atomic-waker` | 1.1.2 | Apache-2.0 OR MIT | PC |
| `autocfg` | 1.5.1 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `axum` | 0.8.9 | MIT | PC |
| `axum-core` | 0.5.6 | MIT | PC |
| `base16ct` | 0.2.0 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `base64` | 0.22.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `base64` | 0.23.1 | MIT OR Apache-2.0 | PC |
| `base64ct` | 1.8.3 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `bit-set` | 0.8.0 | Apache-2.0 OR MIT | PC |
| `bit-vec` | 0.8.0 | Apache-2.0 OR MIT | PC |
| `bitflags` | 2.13.2 | MIT OR Apache-2.0 | PC |
| `block-buffer` | 0.10.4 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `block-buffer` | 0.12.1 | MIT OR Apache-2.0 | PC |
| `bumpalo` | 3.20.3 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `byteorder` | 1.5.0 | Unlicense OR MIT | PC |
| `bytes` | 1.12.1 | MIT | PC · 서버·화면 |
| `calamine` | 0.31.0 | MIT | PC |
| `cc` | 1.10.0 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `cfg-if` | 1.0.5 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `cfg_aliases` | 0.2.2 | MIT | PC |
| `chacha20` | 0.10.2 | MIT OR Apache-2.0 | PC |
| `chrono` | 0.4.45 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `chrono-tz` | 0.10.4 | MIT OR Apache-2.0 | PC |
| `cipher` | 0.4.4 | MIT OR Apache-2.0 | 서버·화면 |
| `cipher` | 0.5.2 | MIT OR Apache-2.0 | PC |
| `cmov` | 0.5.4 | Apache-2.0 OR MIT | PC |
| `codepage` | 0.1.3 | Apache-2.0 OR MIT | PC |
| `const-oid` | 0.10.2 | Apache-2.0 OR MIT | PC |
| `const-oid` | 0.9.6 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `core-foundation-sys` | 0.8.7 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `core_detect` | 1.0.0 | MIT OR Apache-2.0 | PC |
| `cpubits` | 0.1.1 | MIT OR Apache-2.0 | PC |
| `cpufeatures` | 0.2.17 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `cpufeatures` | 0.3.1 | MIT OR Apache-2.0 | PC |
| `crc32fast` | 1.5.3 | MIT OR Apache-2.0 | PC |
| `croner` | 4.0.2 | MIT | PC |
| `crossbeam-utils` | 0.8.23 | MIT OR Apache-2.0 | PC |
| `crypto-bigint` | 0.5.5 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `crypto-common` | 0.1.6 | MIT OR Apache-2.0 | PC |
| `crypto-common` | 0.1.7 | MIT OR Apache-2.0 | 서버·화면 |
| `crypto-common` | 0.2.2 | MIT OR Apache-2.0 | PC |
| `csv` | 1.4.0 | Unlicense OR MIT | PC |
| `csv-core` | 0.1.13 | Unlicense OR MIT | PC |
| `ctr` | 0.10.1 | MIT OR Apache-2.0 | PC |
| `ctr` | 0.9.2 | MIT OR Apache-2.0 | 서버·화면 |
| `ctutils` | 0.4.7 | Apache-2.0 OR MIT | PC |
| `darling` | 0.20.11 | MIT | PC |
| `darling_core` | 0.20.11 | MIT | PC |
| `darling_macro` | 0.20.11 | MIT | PC |
| `debug_unsafe` | 0.1.4 | MIT OR Apache-2.0 | PC |
| `der` | 0.7.10 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `derive_arbitrary` | 1.5.0 | MIT OR Apache-2.0 | PC |
| `derive_builder` | 0.20.2 | MIT OR Apache-2.0 | PC |
| `derive_builder_core` | 0.20.2 | MIT OR Apache-2.0 | PC |
| `derive_builder_macro` | 0.20.2 | MIT OR Apache-2.0 | PC |
| `digest` | 0.10.7 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `digest` | 0.11.3 | MIT OR Apache-2.0 | PC |
| `displaydoc` | 0.2.7 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `ecdsa` | 0.16.9 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `elliptic-curve` | 0.13.8 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `encoding_rs` | 0.8.43 | (Apache-2.0 OR MIT) AND BSD-3-Clause | PC |
| `equivalent` | 1.0.3 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `errno` | 0.3.14 | MIT OR Apache-2.0 | PC |
| `fallible-iterator` | 0.3.0 | MIT OR Apache-2.0 | PC |
| `fallible-streaming-iterator` | 0.1.9 | MIT OR Apache-2.0 | PC |
| `fancy-regex` | 0.14.0 | MIT | PC |
| `fast-float2` | 0.2.4 | MIT OR Apache-2.0 | PC |
| `fastrand` | 2.5.0 | Apache-2.0 OR MIT | PC |
| `ff` | 0.13.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `find-msvc-tools` | 0.1.15 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `flate2` | 1.1.10 | MIT OR Apache-2.0 | PC |
| `fnv` | 1.0.7 | Apache-2.0 OR MIT | PC |
| `foldhash` | 0.2.0 | Zlib | PC · 서버·화면 |
| `form_urlencoded` | 1.2.2 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `futures-channel` | 0.3.34 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `futures-core` | 0.3.34 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `futures-io` | 0.3.34 | MIT OR Apache-2.0 | 서버·화면 |
| `futures-macro` | 0.3.34 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `futures-sink` | 0.3.34 | MIT OR Apache-2.0 | 서버·화면 |
| `futures-task` | 0.3.34 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `futures-util` | 0.3.34 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `generic-array` | 0.14.7 | MIT | 서버·화면 |
| `generic-array` | 0.14.9 | MIT | PC |
| `getrandom` | 0.2.17 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `getrandom` | 0.3.4 | MIT OR Apache-2.0 | PC |
| `getrandom` | 0.4.3 | MIT OR Apache-2.0 | PC |
| `ghash` | 0.5.1 | Apache-2.0 OR MIT | 서버·화면 |
| `ghash` | 0.6.0 | Apache-2.0 OR MIT | PC |
| `group` | 0.13.0 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `hashbrown` | 0.17.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `hashlink` | 0.12.2 | MIT OR Apache-2.0 | PC |
| `heck` | 0.5.0 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `hmac` | 0.12.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `hostname` | 0.4.2 | MIT | PC |
| `http` | 1.5.0 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `http-body` | 1.1.0 | MIT | PC · 서버·화면 |
| `http-body-util` | 0.1.5 | MIT | PC |
| `httparse` | 1.10.1 | MIT OR Apache-2.0 | PC |
| `httpdate` | 1.0.3 | MIT OR Apache-2.0 | PC |
| `hybrid-array` | 0.4.15 | MIT OR Apache-2.0 | PC |
| `hyper` | 1.12.0 | MIT | PC |
| `hyper-rustls` | 0.27.10 | Apache-2.0 OR ISC OR MIT | PC |
| `hyper-util` | 0.1.21 | MIT | PC |
| `iana-time-zone` | 0.1.65 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `iana-time-zone-haiku` | 0.1.2 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `icu_collator` | 2.4.0 | Unicode-3.0 | PC |
| `icu_collator_data` | 2.4.0 | Unicode-3.0 | PC |
| `icu_collections` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `icu_locale_core` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `icu_locale_fallback` | 2.4.0 | Unicode-3.0 | PC |
| `icu_locale_fallback_data` | 2.4.0 | Unicode-3.0 | PC |
| `icu_normalizer` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `icu_normalizer_data` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `icu_properties` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `icu_properties_data` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `icu_provider` | 2.4.0 | Unicode-3.0 | PC · 서버·화면 |
| `ident_case` | 1.0.1 | MIT OR Apache-2.0 | PC |
| `idna` | 1.1.0 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `idna_adapter` | 1.2.2 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `indexmap` | 2.14.2 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `inout` | 0.1.4 | MIT OR Apache-2.0 | 서버·화면 |
| `inout` | 0.2.5 | MIT OR Apache-2.0 | PC |
| `ipnet` | 2.12.2 | MIT OR Apache-2.0 | PC |
| `itoa` | 1.0.18 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `js-sys` | 0.3.107 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `libc` | 0.2.191 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `libsqlite3-sys` | 0.39.1 | MIT | PC |
| `linux-raw-sys` | 0.12.1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | PC |
| `litemap` | 0.8.3 | Unicode-3.0 | PC · 서버·화면 |
| `lock_api` | 0.4.14 | MIT OR Apache-2.0 | PC |
| `log` | 0.4.34 | MIT OR Apache-2.0 | PC |
| `log` | 0.4.35 | MIT OR Apache-2.0 | 서버·화면 |
| `lru-slab` | 0.1.3 | MIT OR Apache-2.0 OR Zlib | PC |
| `matchit` | 0.7.3 | MIT AND BSD-3-Clause | 서버·화면 |
| `matchit` | 0.8.4 | MIT AND BSD-3-Clause | PC |
| `md-5` | 0.10.6 | MIT OR Apache-2.0 | PC |
| `memchr` | 2.8.3 | Unlicense OR MIT | PC · 서버·화면 |
| `mime` | 0.3.17 | MIT OR Apache-2.0 | PC |
| `mime_guess` | 2.0.5 | MIT | PC |
| `miniz_oxide` | 0.9.1 | MIT OR Zlib OR Apache-2.0 | PC · 서버·화면 |
| `mio` | 1.2.4 | MIT | PC |
| `multiversion_no_op` | 1.0.0 | Apache-2.0 OR MIT | PC |
| `num-traits` | 0.2.19 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `once_cell` | 1.21.4 | MIT OR Apache-2.0 | PC |
| `opaque-debug` | 0.3.1 | MIT OR Apache-2.0 | 서버·화면 |
| `p256` | 0.13.2 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `parking_lot` | 0.12.5 | MIT OR Apache-2.0 | PC |
| `parking_lot_core` | 0.9.12 | MIT OR Apache-2.0 | PC |
| `pem-rfc7468` | 0.7.0 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `percent-encoding` | 2.3.2 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `phf` | 0.12.1 | MIT | PC |
| `phf_shared` | 0.12.1 | MIT | PC |
| `pin-project` | 1.1.13 | Apache-2.0 OR MIT | 서버·화면 |
| `pin-project-internal` | 1.1.13 | Apache-2.0 OR MIT | 서버·화면 |
| `pin-project-lite` | 0.2.17 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `pkcs8` | 0.10.2 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `pkg-config` | 0.3.34 | MIT OR Apache-2.0 | PC |
| `polyval` | 0.6.2 | Apache-2.0 OR MIT | 서버·화면 |
| `polyval` | 0.7.3 | Apache-2.0 OR MIT | PC |
| `potential_utf` | 0.1.6 | Unicode-3.0 | PC · 서버·화면 |
| `primeorder` | 0.13.6 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `proc-macro2` | 1.0.107 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `quick-xml` | 0.38.4 | MIT | PC |
| `quinn` | 0.11.12 | MIT OR Apache-2.0 | PC |
| `quinn-proto` | 0.11.19 | MIT OR Apache-2.0 | PC |
| `quinn-udp` | 0.5.16 | MIT OR Apache-2.0 | PC |
| `quote` | 1.0.47 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `r-efi` | 5.3.0 | MIT OR Apache-2.0 OR LGPL-2.1-or-later | PC |
| `r-efi` | 6.0.0 | MIT OR Apache-2.0 OR LGPL-2.1-or-later | PC |
| `rand` | 0.10.3 | MIT OR Apache-2.0 | PC |
| `rand_core` | 0.10.1 | MIT OR Apache-2.0 | PC |
| `rand_core` | 0.6.4 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `rand_pcg` | 0.10.2 | MIT OR Apache-2.0 | PC |
| `redox_syscall` | 0.5.18 | MIT | PC |
| `regex` | 1.13.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `regex-automata` | 0.4.18 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `regex-lite` | 0.1.9 | MIT OR Apache-2.0 | 서버·화면 |
| `regex-syntax` | 0.8.11 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `reqwest` | 0.12.28 | MIT OR Apache-2.0 | PC |
| `rfc6979` | 0.4.0 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `ring` | 0.17.14 | Apache-2.0 AND ISC | PC |
| `rsqlite-vfs` | 0.2.0 | MIT | PC |
| `rusqlite` | 0.41.1 | MIT | PC |
| `rust-embed` | 8.13.0 | MIT | PC |
| `rust-embed-impl` | 8.13.0 | MIT | PC |
| `rust-embed-utils` | 8.13.0 | MIT | PC |
| `rust_xlsxwriter` | 0.92.4 | MIT OR Apache-2.0 | PC |
| `rustc-hash` | 2.1.3 | Apache-2.0 OR MIT | PC |
| `rustix` | 1.1.6 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | PC |
| `rustls` | 0.23.46 | Apache-2.0 OR ISC OR MIT | PC |
| `rustls-pki-types` | 1.15.1 | MIT OR Apache-2.0 | PC |
| `rustls-webpki` | 0.103.16 | ISC | PC |
| `rustversion` | 1.0.23 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `ryu` | 1.0.23 | Apache-2.0 OR BSL-1.0 | PC · 서버·화면 |
| `same-file` | 1.0.6 | Unlicense OR MIT | PC |
| `scopeguard` | 1.2.0 | MIT OR Apache-2.0 | PC |
| `sec1` | 0.7.3 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `serde` | 1.0.229 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `serde-wasm-bindgen` | 0.6.5 | MIT | 서버·화면 |
| `serde_core` | 1.0.229 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `serde_derive` | 1.0.229 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `serde_json` | 1.0.154 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `serde_path_to_error` | 0.1.20 | MIT OR Apache-2.0 | PC |
| `serde_urlencoded` | 0.7.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `sha2` | 0.10.9 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `sha2` | 0.11.1 | MIT OR Apache-2.0 | PC |
| `shlex` | 2.0.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `signal-hook-registry` | 1.4.8 | MIT OR Apache-2.0 | PC |
| `signature` | 2.2.0 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `simd-adler32` | 0.3.10 | MIT | PC |
| `simdutf8` | 0.1.5 | MIT OR Apache-2.0 | PC |
| `siphasher` | 1.0.4 | MIT OR Apache-2.0 | PC |
| `slab` | 0.4.12 | MIT | PC · 서버·화면 |
| `smallvec` | 1.16.4 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `socket2` | 0.6.5 | MIT OR Apache-2.0 | PC |
| `spki` | 0.7.3 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `sqlite-wasm-rs` | 0.6.2 | MIT | PC |
| `stable_deref_trait` | 1.2.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `strsim` | 0.11.1 | MIT | PC |
| `strum` | 0.27.2 | MIT | PC |
| `strum` | 0.28.0 | MIT | 서버·화면 |
| `strum_macros` | 0.27.2 | MIT | PC |
| `strum_macros` | 0.28.0 | MIT | 서버·화면 |
| `subtle` | 2.6.1 | BSD-3-Clause | PC · 서버·화면 |
| `syn` | 2.0.119 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `syn` | 3.0.9 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `sync_wrapper` | 1.0.2 | Apache-2.0 | PC |
| `synstructure` | 0.14.0 | MIT | PC · 서버·화면 |
| `tempfile` | 3.27.0 | MIT OR Apache-2.0 | PC |
| `thiserror` | 2.0.21 | MIT OR Apache-2.0 | PC |
| `thiserror-impl` | 2.0.21 | MIT OR Apache-2.0 | PC |
| `tinystr` | 0.8.5 | Unicode-3.0 | PC · 서버·화면 |
| `tinyvec` | 1.13.3 | Zlib OR Apache-2.0 OR MIT | PC |
| `tokio` | 1.54.1 | MIT | PC · 서버·화면 |
| `tokio-macros` | 2.7.2 | MIT | PC |
| `tokio-rustls` | 0.26.6 | MIT OR Apache-2.0 | PC |
| `tower` | 0.5.3 | MIT | PC |
| `tower-http` | 0.6.11 | MIT | PC |
| `tower-layer` | 0.3.3 | MIT | PC |
| `tower-service` | 0.3.3 | MIT | PC |
| `tracing` | 0.1.44 | MIT | PC |
| `tracing-core` | 0.1.36 | MIT | PC |
| `try-lock` | 0.2.5 | MIT | PC |
| `typed-path` | 0.12.4 | MIT OR Apache-2.0 | PC |
| `typenum` | 1.20.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `unicase` | 2.10.0 | MIT OR Apache-2.0 | PC |
| `unicode-ident` | 1.0.27 | (MIT OR Apache-2.0) AND Unicode-3.0 | PC · 서버·화면 |
| `universal-hash` | 0.5.1 | MIT OR Apache-2.0 | 서버·화면 |
| `universal-hash` | 0.6.1 | MIT OR Apache-2.0 | PC |
| `untrusted` | 0.9.0 | ISC | PC |
| `ureq` | 2.12.1 | MIT OR Apache-2.0 | PC |
| `url` | 2.5.8 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `utf16_iter` | 1.1.0 | Apache-2.0 OR MIT | PC |
| `utf8_iter` | 1.1.0 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `utf_types` | 1.0.0 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `uuid` | 1.29.0 | Apache-2.0 OR MIT | PC |
| `vcpkg` | 0.2.15 | MIT OR Apache-2.0 | PC |
| `version_check` | 0.9.5 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `walkdir` | 2.5.0 | Unlicense OR MIT | PC |
| `want` | 0.3.2 | MIT | PC |
| `wasi` | 0.11.1+wasi-snapshot-preview1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | PC · 서버·화면 |
| `wasip2` | 1.0.4+wasi-0.2.12 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | PC |
| `wasm-bindgen` | 0.2.130 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `wasm-bindgen-futures` | 0.4.80 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `wasm-bindgen-macro` | 0.2.130 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `wasm-bindgen-macro-support` | 0.2.130 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `wasm-bindgen-shared` | 0.2.130 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `wasm-streams` | 0.7.0 | MIT OR Apache-2.0 | 서버·화면 |
| `web-sys` | 0.3.107 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `web-time` | 1.1.0 | MIT OR Apache-2.0 | PC |
| `webpki-roots` | 0.26.11 | CDLA-Permissive-2.0 | PC |
| `webpki-roots` | 1.0.11 | CDLA-Permissive-2.0 | PC |
| `winapi-util` | 0.1.11 | Unlicense OR MIT | PC |
| `windows-core` | 0.62.2 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `windows-implement` | 0.60.2 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `windows-interface` | 0.59.3 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `windows-link` | 0.2.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `windows-result` | 0.4.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `windows-strings` | 0.5.1 | MIT OR Apache-2.0 | PC · 서버·화면 |
| `windows-sys` | 0.52.0 | MIT OR Apache-2.0 | PC |
| `windows-sys` | 0.61.2 | MIT OR Apache-2.0 | PC |
| `windows-targets` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_aarch64_gnullvm` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_aarch64_msvc` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_i686_gnu` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_i686_gnullvm` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_i686_msvc` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_x86_64_gnu` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_x86_64_gnullvm` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `windows_x86_64_msvc` | 0.52.6 | MIT OR Apache-2.0 | PC |
| `wit-bindgen` | 0.57.1 | Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | PC |
| `worker` | 0.8.7 | Apache-2.0 | 서버·화면 |
| `worker-macros` | 0.8.7 | Apache-2.0 | 서버·화면 |
| `worker-sys` | 0.8.7 | Apache-2.0 | 서버·화면 |
| `write16` | 1.0.0 | Apache-2.0 OR MIT | PC |
| `writeable` | 0.6.4 | Unicode-3.0 | PC · 서버·화면 |
| `yoke` | 0.8.4 | Unicode-3.0 | PC · 서버·화면 |
| `yoke-derive` | 0.8.4 | Unicode-3.0 | PC · 서버·화면 |
| `zerofrom` | 0.1.8 | Unicode-3.0 | PC · 서버·화면 |
| `zerofrom-derive` | 0.1.8 | Unicode-3.0 | PC · 서버·화면 |
| `zeroize` | 1.9.1 | Apache-2.0 OR MIT | PC · 서버·화면 |
| `zerotrie` | 0.2.5 | Unicode-3.0 | PC · 서버·화면 |
| `zerovec` | 0.11.9 | Unicode-3.0 | PC · 서버·화면 |
| `zerovec-derive` | 0.11.7 | Unicode-3.0 | PC · 서버·화면 |
| `zip` | 2.6.1 | MIT | PC |
| `zip` | 4.6.1 | MIT | PC |
| `zip` | 7.4.0 | MIT | PC |
| `zlib-rs` | 0.6.8 | Zlib | PC |
| `zmij` | 1.0.23 | MIT | PC · 서버·화면 |
| `zopfli` | 0.8.4 | Apache-2.0 | PC |

</details>

