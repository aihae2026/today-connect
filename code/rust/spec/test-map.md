# 기존 `agent/test/*.test.mjs` → Rust 바이너리 재사용 지도

분류: **BB** = 이미 프로세스를 띄워 HTTP/CLI 로만 본다(바이너리 경로만 바꾸면 됨) · **HTTP-in-proc** = 같은 프로세스에서 express 앱을 띄워 fetch 로 부른다(진입점을 `spawn(<bin>)` 으로 바꾸면 블랙박스화 가능, 내부 상태 주입부는 파일·가짜 서버로 대체 필요) · **Unit** = 모듈 함수 직접 호출(Rust 단위 시험으로 이식, 바이너리 대상 아님) · **정적** = 저장소 파일 검사(Rust 무관).
"spawn 지점"은 `process.execPath + <js>` 를 `TC_BIN_*` 로 바꿀 자리.

| 파일 | 대상 | 분류 | 바이너리로 돌리는 법 / 비고 |
|---|---|---|---|
| bootlog.test.mjs | sync | **BB** | spawn 지점 :12 (`index.mjs --log-file/--background`) → `TC_BIN_SYNC`. 로그 회전 단위부(createRotatingWriter)는 Unit |
| pc-restore.test.mjs | pc | **BB** | spawn 지점 :12 (`index.mjs --restore-backup`) → `TC_BIN_SYNC`. 준비용 DB 는 JS `openStore` 로 만듦(node:sqlite 필요) |
| pc-ui.test.mjs | pc | 일부 **BB** + HTTP-in-proc | :419(`index.mjs --config` 기동), :450(`--runtime-version`) 은 BB. 대부분은 `startPcApp()` in-proc → `rust/conformance/pc-app.test.mjs` 가 같은 항목을 블랙박스로 재현 |
| pc-e2e.test.mjs, e2e/pc-e2e-full.test.mjs (+ e2e/scenarios.mjs:401,589, e2e/lib.mjs:59) | pc | 일부 **BB** | 실제 Worker(backend-base/worker) + PC 앱. scenarios:401(`index.mjs --config`)·:589(복원 CLI)·lib:59/pc-e2e:65(이행 CLI `scripts/migrate-to-pc-original.mjs` → Rust 는 `<bin> --migrate`) 를 바이너리로 바꾸면 됨. 나머지는 startPcApp in-proc |
| pc-migration.test.mjs | pc | 일부 **BB** | :446·:479·:520 이행 CLI spawn → `<bin> --migrate …`. 앞부분은 Unit(bootstrap·csv·v1) |
| local-first-windows.test.mjs | local | 일부 **BB** | :176 `service.mjs` spawn(env TC_LOCAL_PORT·TC_LOCAL_CONFIG) → `TC_BIN_LOCAL`. 나머지 startLocalService/createLocalService in-proc(ACL 모의 exec 주입 — Rust 는 주입 불가, Windows 실기 확인) |
| local-first-runtime.test.mjs | local | HTTP-in-proc | createLocalService + fetch. 중계(relay.mjs)까지 붙여 봉투 왕복 → `rust/conformance/local-first.test.mjs` 가 가짜 중계로 같은 흐름을 BB 로 재현. restore.mjs 부분은 Unit |
| local-first-setup.test.mjs | local | HTTP-in-proc | /api/setup 검증 → conformance local-first `setupErrors` 로 BB 재현 |
| local-first-bundle.test.mjs | local | 정적 + BB 1건 | :65 spawn(배포본 시작) — 배포 ZIP 구성 검사(Rust 패키징이 바뀌면 재작성) |
| local-first-ps-sim.test.mjs, ps-syntax.test.mjs, reset-tool.test.mjs | 설치 스크립트 | 정적 | Rust 무관(.ps1 이 실행 파일 이름을 부르면 경로만 맞출 것) |
| migrate-legacy-local.test.mjs | local | Unit | database.mjs 이관 스크립트 — 별도 도구 |
| web.test.mjs | sync | HTTP-in-proc | `화면열기(conf, 상태)` 에 상태(마지막·명단)를 직접 주입 → BB 로는 가짜 서버로 동기화를 먼저 돌려 같은 상태를 만들어야 함(`rust/conformance/sync.test.mjs` 상주 시나리오가 /api/state·send·send-free 를 덮음) |
| workspace.test.mjs | sync | HTTP-in-proc + Unit | 연결저장·브릿지 가드(fetch). 브릿지 가드 부분은 conformance sync 상주 시나리오에서 BB 재현; 연결저장 폴더 복사 규칙은 Unit 이식 |
| web-pastdel.test.mjs | sync 화면 | 정적(HTML/JS 로드) | `agent/web/index.html` 를 그대로 서빙하면 유지됨 |
| sync.test.mjs | sync | Unit(+가짜 서버) | `동기화()` 직접 호출 + createServer 가짜 API. 시나리오를 `--once` + 파일 검사로 옮기면 BB 가능(conformance `once` 가 대표 경로) |
| store.test.mjs | sync | Unit(+가짜 서버) | CSV·병합쓰기·명부 → 골든 `sync/vectors/csv.json`·`roster-lookup.json`·`phone.json` |
| auto.test.mjs, sms-auto-flow.test.mjs, sms-pc-results.test.mjs | sync | Unit(+가짜 서버) | 자동발송·미발송·제외 반영. 시각(발송금지·지연)을 함수 안에서 읽어 BB 로 고정하기 어려움 → Rust 단위 시험으로 이식, 대표 흐름은 conformance `/api/auto-now` |
| onedrive-lock.test.mjs | sync | Unit | fs 잠김 모의(EBUSY 주입) — Rust 단위 시험(잠김재시도 지연 [200,500,1000,2000,3000]) |
| pc-store / pc-sync-apply / pc-sync-loop / pc-excel-folder-sync / pc-analysis .test.mjs | pc | Unit | pc.md §18 대로 Rust 단위 시험 이식. pc-sync-loop 은 가짜 서버를 쓰지만 루프를 in-proc 으로 돌림 |

## 바이너리로 바로 돌릴 수 있는 것(우선순위)
1. `rust/conformance/*.test.mjs` — 이 작업의 적합성 묶음(`TC_BIN_LOCAL`/`TC_BIN_SYNC`).
2. bootlog.test.mjs, pc-restore.test.mjs — spawn 경로 한 줄만 env 로 바꾸면 BB.
3. pc-ui.test.mjs :419·:450, local-first-windows.test.mjs :176, pc-migration/pc-e2e/e2e 의 이행·복원 CLI spawn.
4. 나머지 HTTP-in-proc 은 conformance 가 블랙박스로 대체했다(위 표 비고).
