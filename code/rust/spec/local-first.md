# local-first 서비스 계약 (Rust 재작성용)

정본: `agent/src/local-first/{service,database,acl,restore,crypto}.mjs` @ cdf0184. 인용은 `agent/src/local-first/` 기준 `파일:줄`.
범위 밖: `relay.mjs`(별도 중계 서버).
골든: `rust/golden/data/local-first/`, 적합성: `rust/conformance/local-first.test.mjs`.

## 1. 실행·CLI

| 항목 | 값 | 근거 |
|---|---|---|
| 진입 | 실행 파일 단독 실행 시 `startLocalService({open, signals:true})` | service:254-263 |
| 인자 | `--open` 만 인식(기본 브라우저로 `http://localhost:<port>` 열기) | service:257 |
| 포트 | env `TC_LOCAL_PORT`, 기본 `8789`; bind `127.0.0.1` | service:210, 227 |
| 설정 파일 | env `TC_LOCAL_CONFIG`, 기본 `~/.todaysconnection-local/settings.json` (`os.homedir()`; Windows=USERPROFILE) | service:16, 50, 210 |
| 화면 루트 | 실행 파일 옆 `web-local-first/` (개발: `agent/web-local-first`) | service:15 |
| 시작 로그 | `로컬 DB 뷰어: http://localhost:<port>` (stdout) | service:249 |
| 브라우저 열기 | win32 `rundll32 url.dll,FileProtocolHandler <url>`, darwin `open`, 그 외 `xdg-open`; 실패 무시 | service:201-204 |
| 오류 종료 | 시작 실패 시 exitCode=1; 패키지본은 `이 창은 1분 뒤 닫힙니다.` 출력 후 60초 대기 | service:258-262 |
| SQLite 경고 | 'ExperimentalWarning … SQLite' 한 줄만 숨김(Rust는 해당 없음) | ../quiet-sqlite-warning.mjs |

### 1.1 기동 순서·중복 실행·EADDRINUSE (service:210-252)

| 단계 | 동작 | 결과/문구(stdout=log, stderr=error) |
|---|---|---|
| 1 | `GET http://127.0.0.1:<port>/api/status` (타임아웃 1.5s). 200이고 JSON에 `configured`가 boolean이면 "우리 것" | `오늘의연결 로컬 DB가 이미 실행 중입니다. 화면 주소: http://localhost:<port>` → `--open`이면 브라우저만 열고 **exit 0** |
| 2 | 설정 읽기/DB 열기 실패 | stderr `로컬 DB를 열지 못했습니다. 설정·경로·실행 환경을 확인해 주세요.` exit 1 (`open_failed`) |
| 3 | listen EADDRINUSE → 다시 1번 검사, 우리 것이면 1번과 같음 | 아니면 `포트 <port>을(를) 다른 프로그램이 사용하고 있어 시작하지 못했습니다. 그 프로그램을 종료하거나 PC를 다시 시작한 뒤 다시 실행해 주세요.` exit 1 |
| 3' | 그 밖의 listen 오류 | `로컬 서비스를 시작하지 못했습니다. PC를 다시 시작한 뒤 다시 실행해 주세요.` exit 1 |

### 1.2 신호·종료 (service:238-248, 198)
SIGINT·SIGTERM·SIGHUP·SIGBREAK(Windows: Ctrl+C·창 닫기·Ctrl+Break) → shutdown(): 폴링 타이머 중지 → 진행 중 tick 대기(20ms 간격) → 설정 작업 큐 대기 → 진행 중 백업 대기 → DB close → HTTP 서버 close(연결 강제 종료) → exit 0.

## 2. 설정 파일 `settings.json`

쓰기: `JSON.stringify(value)` **한 줄, 들여쓰기 없음, BOM 없음**, 임시 `<file>.<uuid>.tmp`(mode 0600, `wx`) → rename(재시도 §8) → 실패 시 tmp 삭제. 폴더 mkdir 0700 (service:30-35).
읽기: 없으면 미설정(configured:false). 파싱 실패 등 ENOENT 외 오류 → `설정 파일을 확인해 주세요.` 로 기동 실패 (service:52).

| 키 | 타입 | 비고 |
|---|---|---|
| `institution` | string `^[a-z0-9-]{1,40}$` | |
| `relayUrl` | string | URL **origin만** 저장 |
| `agentToken` | string ≥32자 | 중계 Bearer |
| `databasePath` | string | `<databaseDirectory>/institution.sqlite` (path.join) |
| `backupDirectory` | string | 빈 문자열 = 백업 끔 |
| `backupKey` | base64(32B 랜덤) | 백업 전용 키 |
| `devices` | array | `{id: uuid, role: 'admin'|'teacher', programs: string[], key: base64(32B), relayToken: base64(32B)}` |
키 순서(쓰기): `institution, relayUrl, agentToken, databasePath, backupDirectory, backupKey, devices` (service:89). 기기 키 순서 `id, role, programs, key, relayToken` (service:114).

## 3. HTTP (express, 127.0.0.1:<port>)

### 3.1 공통 가드 (service:59-66)
| 조건 | 결과 |
|---|---|
| `Host` ∉ {`127.0.0.1:<port>`, `localhost:<port>`} | **403 본문 `Forbidden`** (express `sendStatus`, `text/plain`) |
| `Origin` 있고 ≠ `http://<Host>` | 403 `Forbidden` |
| 메서드 ≠ GET 이고 `Origin` ≠ `http://<Host>` (없음 포함) | 403 `Forbidden` |
| 통과 시 응답 헤더 | `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`; `X-Powered-By` 없음 |
| JSON 본문 상한 | 32kb (초과 → 413, express 기본 HTML/텍스트 — 문구 계약 없음) |
| 잘못된 JSON | 400 `{"error":"설정·경로·입력값을 확인해 주세요."}` (body-parser 오류는 `type` 속성 → publicError 일반문구) |
| 오류 처리 | 핸들러 throw → **400** `{"error": publicError(err)}` (service:166) |

`publicError` (service:44-49): CommandError → message 그대로; code·syscall·path·type 없는 Error → message; syscall 있음 → `폴더를 만들거나 열 수 없습니다. 경로와 쓰기 권한을 확인해 주세요.`; 그 밖 → `설정·경로·입력값을 확인해 주세요.`

직렬화: GET 이 아닌 guarded 라우트는 하나의 큐(`configurationTask`)로 순차 실행 (service:67-71).

### 3.2 라우트

| 메서드 경로 | 요청 | 성공 응답 | 오류(400 `{error}`) | 근거 |
|---|---|---|---|---|
| GET `/api/status` | – | `{configured, online, error, institution?, databasePath?, backupDirectory?, backup:{at,error}, webUrl, permissionWarning, devices:[{id,role,programs}]}` — 미설정 시 institution/databasePath/backupDirectory 키 **생략**(undefined), `webUrl:null`, `devices:[]`. 설정 시 `webUrl = relayUrl + "/" + institution`. 기기에서 `key`·`relayToken` 제거 | – | 72-75 |
| POST `/api/setup` | `{institution, relayUrl, agentToken, databaseDirectory, backupDirectory=''}` | `{ok:true}` (+`warning` if ACL 경고) | 순서대로: 이미 설정 `기존 설정은 유지됩니다. 위치 변경은 서비스 종료 후 이관 절차를 이용해 주세요.` / 기관코드·토큰 `기관코드와 중계 연결키를 확인해 주세요.` / URL 파싱 `중계 서버 주소를 https://로 시작하는 전체 주소로 입력해 주세요.` / URL 형식 `중계 서버 주소는 https://중계주소 또는 https://중계주소/<기관코드> 형식으로 입력해 주세요.` / 절대경로 아님 `폴더의 전체 경로를 입력해 주세요.` / 같은 폴더 `백업 폴더는 운영 DB와 다른 폴더를 선택해 주세요.` / 다른 기관 DB `다른 기관의 DB입니다.` | 76-94 |
| POST `/api/devices` | `{role:'admin'|'teacher', programs?:string[]}` | `{pairing: string}` — pairing 은 `JSON.stringify({v:1, institution, relayUrl, deviceId, role, key, relayToken})` | 미설정 `기관을 먼저 연결해 주세요.`; 검증(역할, 배열, 각 ≤200자 문자열, teacher는 1개 이상, 기기 100개 상한) `기기 역할과 프로그램 권한을 확인해 주세요.` | 110-118 |
| POST `/api/devices/revoke` | `{id}` | `{ok:true}` (없는 id도 ok) | 미설정 `기관 설정이 필요합니다.` | 119-123 |
| GET `/api/view?action=…&program=…&session=…` | action 기본 `catalog.read`; admin 권한, `history:true` | `database.read()` 결과 (§4.3) | 미설정 `기관 설정이 필요합니다.`; CommandError 문구 | 124-128 |
| POST `/api/backup` | – | `{ok:true, path, message:'암호화 사본 생성 완료. 클라우드 업로드 완료 여부는 클라우드 앱에서 확인하세요.'}` | 백업 폴더 없음/미설정 `백업 폴더를 먼저 지정해 주세요.` | 129-155 |
| GET `/` | – | `local.html` (webRoot) | 파일 없음 → **500** `{"error":"화면 파일을 찾지 못했습니다. 프로그램 폴더의 web-local-first 폴더가 실행 파일 옆에 있는지 확인해 주세요."}` | 163-164 |
| GET `/assets/*` | – | webRoot 정적 파일, etag 끔 | 없음 → 404 | 165 |

URL 검증 상세 (83): username/password/search/hash 금지, pathname ∈ {`/`, `/<inst>`, `/<inst>/`}, 프로토콜 `https:` 또는 (`http:` + hostname ∈ {localhost, 127.0.0.1}).
setup 부수효과: DB 생성(§4) → 설정 저장(실패 시 DB close 후 throw) → ACL(§7). 경고는 `[권한] <경고들>` 로 stderr.

## 4. SQLite (database.mjs)

| 항목 | 값 | 근거 |
|---|---|---|
| 파일 | `databasePath`; 상위 폴더 mkdir 0700; 파일 chmod 0600 | 35, 43 |
| 스키마 | database.mjs:18-31 그대로 (골든 `local-first/schema.sql`), `PRAGMA foreign_keys=ON` | 18-31 |
| PRAGMA | `busy_timeout=5000; journal_mode=DELETE; synchronous=FULL` (스키마 다음) | 38 |
| meta | `institution` (다르면 close 후 `다른 기관의 DB입니다.`), `schema='1'` INSERT OR IGNORE | 39-42 |

### 4.1 execute (중계 명령) (84-105)
- actor 역할 아님 → `forbidden` `승인된 기기가 아닙니다.`; action 문자열 아님 → `invalid` `잘못된 요청입니다.`
- `*.read` → read(action, payload, actor) (history=false).
- 쓰기: `operationId` 필수(≤80). `hash = sha256hex(JSON.stringify(request))` — **JS 키 순서 그대로의 직렬화**(골든 참조). `BEGIN IMMEDIATE`; 기존 operation: 기기·해시 같으면 저장된 결과 반환(멱등), 다르면 `conflict` `이미 사용된 작업 번호입니다.`; teacher 는 `attendance.record` 외 `forbidden` `관리자 권한이 필요합니다.`
- 성공: `{status:'committed', ...mutate결과}`; operations(id, device, hash, result JSON), audit(operation, actor, action, at ISO) 기록 후 COMMIT.
- CommandError 아닌 예외 → ROLLBACK 후 `invalid` `자료 연결이나 입력값을 확인해 주세요.`

### 4.2 mutate 오류 문구 (106-178) — 코드/문구 원문
| action | 검사 → (code) 문구 |
|---|---|
| 공통 | 필수값 공백/길이초과(기본 200) → (invalid) `필수 입력값을 확인해 주세요.`; 시각 `^\d{4}-\d\d-\d\dT` 아님 → (invalid) `적용 시각을 확인해 주세요.`; 버전 불일치 → (conflict) `다른 작업에서 변경됐습니다. 새로 조회하고 다시 확인해 주세요.`; 권한 → (forbidden) `이 프로그램의 권한이 없습니다.` |
| member.save | 전화 `^[+\d() -]{7,30}$` 아님 → `연락처 형식을 확인해 주세요.` |
| program.save | 정원 정수 0..100000 아님 → `정원을 확인해 주세요.`; 활성인원>정원 → (conflict) `현재 참여인원보다 정원을 줄일 수 없습니다.` |
| session.save | 기존 회차 program/starts 변경 → (conflict) `기존 회차의 프로그램·시각은 변경할 수 없습니다. 새 회차를 등록해 주세요.`; 상태 → `회차 상태를 확인해 주세요.` |
| enrollment.change | 미래 → `미래 예약 변경은 지원하지 않습니다.`; 상태 → `등록 상태를 확인해 주세요.`; 같음 → (conflict) `이미 같은 등록 상태입니다.`; effective≤기존 → `마지막 변경 이후의 적용 시각을 지정해 주세요.`; 이력없이 취소 → `등록 이력이 없습니다.`; 프로그램 없음 → `프로그램을 확인해 주세요.`; 정원 → (conflict) `정원이 찼습니다. 대기로 등록해 주세요.`; 대기 순서 → (conflict) `먼저 등록한 대기자의 참여 여부를 확인해 주세요.`; 이후 출석 → (conflict) `적용 시각 이후 출석 기록이 있습니다. 기록을 확인하고 시각을 조정해 주세요.` |
| session 계열 | 회차 없음 → `회차를 확인해 주세요.`; 대상 아님 → `해당 회차의 참여 대상이 아닙니다.` |
| attendance.record | 휴강 → `휴강 회차에는 출석을 입력할 수 없습니다.`; 상태 → `출석 상태를 확인해 주세요.` |
| intervention.create | 조치 ∉ {문자회신,유선연락,대면,보류,메모,이상없음} → `조치를 선택해 주세요.`; 사유 ∉ {건강,입원,가족,이동,우울·고립,참여곤란} → `사유 코드를 확인해 주세요.`; reasons 는 중복 제거 JSON |
| intervention.cancel | 없음 → `개입 기록이 없습니다.` |
| 그 밖 | `지원하지 않는 작업입니다.` |

### 4.3 read (57-83)
`catalog.read` → `{programs:[{...programs행, participants, waiting, available=max(0,capacity-participants-waiting)}] (name순), members (admin만, name순 LIMIT 2000), limit:2000, memberCount}`; teacher 는 자기 프로그램만, members `[]`, memberCount 0.
`program.read` → `{enrollments (name순, teacher는 phone 제거), sessions (starts DESC LIMIT 180), events (admin만, seq DESC LIMIT 500)}`.
`roster.read` → `{session, rows:[{member, registrationStatus, name, attendance, attendanceVersion(없으면 0), eligible, display}], interventions(admin만)}`; `display` = attendance ‖ (eligible ? `unrecorded` : 휴강이면 `휴강` : `참여 전·퇴록 기간`). 회차 없음 `회차를 선택해 주세요.`, 그 밖 action `지원하지 않는 조회입니다.`
SQLite 결과 행의 **열 순서 = 테이블 정의 순서**(JSON 키 순서). 골든 `local-first/api-session.json` 참조.

## 5. 중계 폴링 (service:168-197, crypto.mjs)

| 항목 | 값 |
|---|---|
| 주기 | `setInterval(tick, 750ms)`; 동시 실행 금지(inFlight); 미설정·종료 시 무시 |
| 폴 | `POST {relayUrl}/api/relay/{institution}/poll` 헤더 `Authorization: Bearer <agentToken>`, `Content-Type: application/json`, 본문 `{"devices":[{"id","tokenHash": base64(sha256(relayToken))}]}`, 타임아웃 10s, redirect 금지 |
| 응답 | `{messages:[envelope]}`; 비배열 또는 >20 → 오류 |
| 결과 | 각 envelope: deviceId 로 기기 찾기 → `open(key, env, {institution, deviceId, direction:'request'})` 실패 시 조용히 건너뜀 → execute → `seal(key, {institution, deviceId, requestId, direction:'response', expiresAt: now+30000}, result)` → `POST …/result` (실패 무시). result=`{ok:true,data}` 또는 `{ok:false, code, error}` (CommandError 아니면 code `invalid`, error `요청을 처리하지 못했습니다.`) |
| 상태 | 폴 성공 → online=true, error=null; 어떤 예외든 → online=false, error=`중계 서버 연결을 확인해 주세요.` |
| 재시도 | 없음(다음 750ms tick) |
| 커밋 후 | `status==='committed'` → 2초 디바운스 자동 백업; 실패 시 backup.error=`백업 폴더의 연결·권한을 확인해 주세요.` (156-161) |

봉투(crypto.mjs:21-40): `{v:1, institution, deviceId, requestId, direction, expiresAt, iv: b64(12B), ciphertext: b64(AES-GCM 128bit tag 포함)}`; AAD = UTF-8 `JSON.stringify([v,institution,deviceId,requestId,direction,expiresAt])`; 평문 JSON ≤512KiB(초과 `Response too large; narrow the query`); open 은 expected 키 일치, expiresAt 이 now..now+60000, ciphertext ≤710000자 검사.

## 6. 백업 `.tcbackup` (service:137-155, restore.mjs)

| 항목 | 값 |
|---|---|
| 스냅숏 | SQLite online backup → 임시 `tc-backup-*/snapshot.sqlite`(0600) → 끝나면 임시 폴더 삭제 |
| 암호 | AES-256-GCM, key=`base64decode(backupKey)`, IV 12B 랜덤, AAD = UTF-8 `tc-backup-v1:<institution>`, tag 16B |
| 파일명 | `<backupDirectory>/<institution>-<Date.now() ms>.tcbackup` (폴더 recursive mkdir) |
| 내용 | 한 줄 JSON `{"v":1,"institution","iv","tag","ciphertext"}` (모두 표준 base64) — 쓰기는 §2 save 와 동일(원자적, 0600) |
| 동시성 | 진행 중이면 같은 작업 공유 (132-136) |
| 상태 | 성공 시 `backup={at: ISO, error:null}` |
| 복원 | restore.mjs: v===1 && institution 일치 아니면 `백업 기관이 다릅니다.`; 복호(AAD 동일) → 새 파일에만 `wx` 0600 쓰기 → 읽기전용 열기 → `integrity_check='ok'`, `foreign_key_check` 0행, meta.institution 일치 아니면 파일 삭제 후 `백업 검증 실패` |
골든: `local-first/backup/` (키·평문 DB·tcbackup·기대 복호 해시).

## 7. ACL (acl.mjs) — win32 에서만
1. `whoami /user /fo csv /nh` → 첫 `S-1-\d+(-\d+)+` (15s 타임아웃, 창 숨김). 실패 → 경고 `현재 Windows 사용자를 확인하지 못해 폴더 권한을 좁히지 않았습니다. 폴더 접근 권한을 직접 확인해 주세요.`
2. `icacls <target> /grant:r *<SID>:<perm> /grant:r *S-1-5-18:<perm>` (perm 폴더 `(OI)(CI)F`, 파일 `F`; admins 옵션 시 `*S-1-5-32-544` 추가 — 서비스는 안 씀)
3. 성공 시에만 `icacls <target> /inheritance:r`. 2·3 실패 → `이 위치에서는 Windows 폴더 권한을 바꾸지 못했습니다(공유 폴더·NAS 등). 이 폴더에 접근할 수 있는 사람을 기관에서 직접 제한해 주세요.`
대상(service:99-109): 설정 폴더 이름이 `.todaysconnection-local` 이면 폴더째, 아니면 설정 파일만; DB 폴더가 setup 전에 없었으면 폴더째, 있었으면 DB 파일만. 경고는 중복 제거 후 공백으로 이어 `permissionWarning`·setup 응답 `warning`.

## 8. rename 재시도 (service:18-29)
EPERM·EBUSY·EACCES 만 재시도, 지연 `[50,100,200,400,800]`ms (최대 6회 시도), 그 밖 즉시 throw. (sync 쪽 `잠김재시도`와 지연값이 다름 — sync.md §9.)

## 9. 경로 비교 (service:36-41)
`samePath`: win32 는 `path.win32.resolve` 후 끝 구분자 제거·소문자 비교; 그 밖 posix resolve 비교.

## 10. 적합성·골든
| 묶음 | 파일 |
|---|---|
| 스크립트 세션(설정·기기·중계 19단계·조회·백업 복호·폐기) | `rust/conformance/local-first.test.mjs` → 골든 `golden/data/local-first/session.json` |
| 중복 실행 exit 0 · 남의 포트 exit 1 · 깨진 설정 exit 1 · SIGTERM exit 0 | 같은 파일 |
| 순수 벡터(samePath·요청 해시·봉투 AAD) | `golden/data/local-first/vectors/*.json`, `conformance/sync-vectors.test.mjs` |
실행: `TC_IMPL=js` 또는 `TC_BIN_LOCAL=<exe>` + `node --test rust/conformance/local-first.test.mjs`. 바이너리는 env `TC_LOCAL_CONFIG`·`TC_LOCAL_PORT`·`HOME`/`USERPROFILE` 만 받는다. 중계 봉투는 시험이 JS `crypto.mjs` 로 seal/open 한다(형식 자체가 계약).

## 11. 구현자가 정할 것
1. 요청 해시는 `JSON.stringify(request)` — **복호된 JSON 의 키 순서 보존 직렬화**가 필요(serde_json `preserve_order`). 정렬하면 기존 operations 와 해시가 달라져 재시도가 `이미 사용된 작업 번호입니다.` 로 깨진다.
2. SQLite 행 → JSON 은 열 정의 순서. `phone: undefined`(teacher) 는 키 생략.
3. express 기본 응답(403 `Forbidden` 텍스트, 413, 404 HTML)의 본문·Content-Type 은 바이트 일치를 요구하지 않음(상태 코드만) — 단 403 본문 `Forbidden` 은 골든에 있음.
4. `/assets/*` 정적 서빙의 MIME·캐시 헤더(etag 끔)·`dotfiles` 규칙 — express.static 기본값을 따를지.
5. `--open` 브라우저 실행·Windows ACL(icacls) 은 시험 불가(Windows 실기 확인).
6. 백업 파일명 `Date.now()` 밀리초 — 같은 ms 두 번이면 `wx` 로 실패(JS 도 같음).
7. 패키지본의 "1분 뒤 닫힘" 대기 — Rust 실행 파일이 콘솔 더블클릭 실행인지 판단하는 방법.
