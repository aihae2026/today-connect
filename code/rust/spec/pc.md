# PC 원본 모드 — Rust 재작성 동작 계약 (pc.md)

정본: `integration` HEAD `cdf0184` (`agent/` 기준 경로). 인용 `파일:줄` 은 그 커밋 기준.
이 문서가 JS 와 다르면 **JS 가 정본**이다 — 문서를 고친다. "확인 필요" 표시는 JS 를 읽고도 의도가 갈리는 곳.

골든: `rust/golden/data/pc/**`(PC 전용), `rust/golden/data/shared/**`(서버·에이전트 공통 순수 계산).
생성기: `rust/golden/gen/pc-*.mjs`, `rust/golden/gen/shared-*.mjs` (`node rust/golden/gen/<파일>` 로 재생성, w15-rust 에서).
적합성: `rust/conformance/pc-*.test.mjs` (§17).

---

## 1. 진입·CLI (`src/index.mjs:74-111`)

| 인자 | 동작 | 인용 |
|---|---|---|
| `--runtime-version` | stdout 한 줄 `{"node":"<ver>","pcOk":<bool>}` 후 종료(0). Rust: `node` 대신 자기 버전 문자열, `pcOk:true` 로 충분 — 빌드 확인용. | index.mjs:99 |
| `--migrate …` | 이행 CLI(§13) 를 같은 실행 파일로. 런타임 검사 실패면 stderr 문구 + exitCode 1. | index.mjs:100 |
| `--restore-backup <파일> --to <새DB> [--config] [--use] [--accept-loss]` | 복원 CLI(§12). | index.mjs:102 |
| `--config <파일>` | 설정 파일. 없으면 env `TC_CONFIG` → 실행 파일 옆 `config.json`. 경로는 `path.resolve`. | index.mjs:76-79 |
| (그 밖) | 설정 원문 `mode === "pc"`(BOM 제거 후 JSON) 면 PC 원본 모드, 아니면 옛 server 모드(이 문서 범위 밖). 읽기 실패 = server. | index.mjs:83-86,104 |
| `--once` (pc 모드) | stderr 경고 `PC 원본 모드에는 --once 가 없습니다(동기화가 상시 돕니다). 화면을 엽니다.` 후 정상 기동. | index.mjs:106 |

우선순위: `--runtime-version` > `--migrate` > `--restore-backup` > 설정 mode 분기 (index.mjs:99-104).

런타임 하한(`src/pc/runtime.mjs`): Node ≥22.16 / 23.8 / 24. Rust 는 해당 없음(항상 OK). 실패 문구: runtime.mjs:21-22.

### 1.1 콘솔 안내·신호·종료 (`src/pc/app/main.mjs`)

| 상황 | 출력(log/error) | exit |
|---|---|---|
| 기동 성공 | `\n오늘의연결 PC 원본 프로그램이 돌고 있습니다.` / `  담당자 화면 : http://localhost:<port>` / `  설정 파일   : <file>` + (setup) `  상태        : 준비 전 — …` `  동기화      : 멈춤(준비가 끝나면 프로그램을 다시 켜 주세요)\n` / (ready) `  원본 DB     : …` `  백업 폴더   : …` `  엑셀 폴더   : …` `  서버        : …\n` | — (main.mjs:27-38) |
| 잠금 `running` | stderr `\n<LockError 문구>` + `이미 켜져 있는 프로그램의 화면을 브라우저에서 열어 주세요.\n` | **0** (main.mjs:17-21) |
| 그 밖 기동 실패 | `\nPC 원본 프로그램을 시작하지 못했습니다: <msg>`; `PORT_IN_USE` 면 추가 `설정 파일의 "port" 를 바꾸거나 옛 동기화 프로그램을 끈 뒤 다시 켜 주세요.` | 1 (main.mjs:22-24) |
| SIGINT·SIGTERM·SIGBREAK·SIGHUP, 또는 `POST /api/shutdown` | `\n[<SIG|API>] 끄는 중입니다 — 동기화를 멈추고 백업을 마친 뒤 닫습니다.` → `app.stop()` | 성공 0, 오류 `종료 중 오류: …` 1 (main.mjs:39-49) |

종료 순서(ready): 화면 서버 close → 분석 일정 stop → sync.stop(abort 롱폴) → 분석 일꾼 stop → `backup.flush()`(예약분 즉시; 실패는 경고) → `backup.close()` → store close → 잠금 파일 삭제 (app/index.mjs:148-159). setup: 화면 close → 잠금 해제 (index.mjs:184-188).

---

## 2. 설정 파일 (`src/pc/app/config.mjs`)

JSON(UTF-8, 선행 BOM 허용). 파싱 실패 문구 `설정 파일을 읽지 못했습니다: JSON 형식이 틀립니다(쉼표·따옴표·괄호를 확인하십시오)` — 원문을 싣지 않는다 (config.mjs:21-24). 파일 없음 = `{}`.

| 정규화 키 | 원문 키(우선) → 물러남 | 규칙 | 인용 |
|---|---|---|---|
| `institution` | `institution` → `webOrigin` 의 slug | trim·소문자, `^[a-z0-9-]{1,40}$` 아니면 problems `institution 은 영문 소문자·숫자·하이픈 기관 코드여야 합니다.` | :44,60-62 |
| `institutionName` | `institutionName` → `기관.이름` | | :45 |
| `db` | `db` | `path.resolve` | :46 |
| `server` | `server` → `기관.서버` | | :47 |
| `syncKey` | `syncKey` → `기관.동기화키` → env `TC_SYNC_KEY` | `^tcsync_[\x21-\x7e]+$` 아니면 problems `syncKey 는 관리 화면에서 발급한 tcsync_ 로 시작하는 값이어야 합니다.`; `syncKeyFrom` = `syncKey`/`기관.동기화키`/`env`/`` | :48-49,65-66 |
| `pcInstallId` | `pcInstallId` | 비면 `pc-` + sha256(`${hostname}|${institution}|${db(절대)}`) hex 앞 32 → **파일에 저장** | :30-32,88 |
| `backupDirectory` | `backupDirectory` | resolve | :51 |
| `backupKey` | `backupKey` | 32바이트 base64; 비면 기동 때 `loadOrCreateBackupKey` 가 만들어 저장(§11) | :52, index.mjs:63 |
| `excelDirectory` | `excelDirectory` → `폴더.경로` | resolve | :53 |
| `webOrigin` | `webOrigin` → `기관.주소` | `https:` 만, 경로 첫 조각 = slug(소문자). slug≠institution 이면 problems `webOrigin 의 기관코드(<slug>)와 institution(<inst>)이 다릅니다.`; 파싱 실패 `webOrigin: <msg>` | :54,70-73, workspace.mjs:44-50 |
| `bridgeToken` | `bridgeToken` → `연결.토큰` | 비면 32바이트 random base64url → **파일에 저장** | :55,89 |
| `port` | `port`(정수) → `화면.포트`(정수) → **8788** | 1..65535 아니면 problems `port 를 확인해 주세요.` | :16,56,76 |

missing 순서: `institution, db, server, syncKey, backupDirectory, excelDirectory, webOrigin` (:61-69).
추가 problems: `backupDirectory 는 원본 DB 와 다른 폴더여야 합니다.` (dirname(db)==backupDirectory) · `excelDirectory 는 원본 DB 폴더와 달라야 합니다(엑셀이 DB 를 건드리지 않게).` (:74-75).
저장: 패치(pcInstallId/bridgeToken)가 있거나 원문에 BOM 이 있었으면 `{...원문, ...패치}` 를 **원자 저장**(임시 `<file>.<uuid>.tmp` wx 0600 → rename, BOM 없음, `JSON.stringify` 들여쓰기 없음) (:84-93, store/backup.mjs:24-29). 다른 키는 보존, 옛 키(`기관` 등)를 새로 써 넣지 않는다(pc-ui.test.mjs:430).
골든: `golden/data/pc/config-normalize.json`.

### 2.1 준비 판정 (`app/index.mjs:34-44`)
`missing||problems` → `config`; db 파일 없음 → `no-db`; 읽기전용 열기 실패 → `store-error`(+error); meta `bootstrap_at` 없음 → `not-bootstrapped`; 아니면 ready. **준비 전에는 DB 를 만들지 않는다.**
ready 기동 추가 검사: meta `pc_install_id` 가 있고 설정 `pcInstallId` 와 다르면 실패 `원본 DB 의 설치 ID 와 설정의 pcInstallId 가 다릅니다. 이행 때 쓴 설정 파일로 실행해 주세요.` (index.mjs:66-68).

---

## 3. 단일 인스턴스 잠금 (`app/lock.mjs`)

| 항목 | 값 |
|---|---|
| 파일 | `<db>.lock` (db 없으면 `<configFile>.lock`) (index.mjs:21) |
| 내용 | `{"pid":<n>,"at":"<ISO>","host":<COMPUTERNAME|HOSTNAME|null>}`, `wx`, 0600 (lock.mjs:29-32) |
| 기존 파일 + pid 생존(kill 0 성공 또는 EPERM) 또는 같은 프로세스가 이미 보유 | LockError `running` `이미 PC 원본 프로그램이 돌고 있습니다(pid <pid>). 두 번 켜지 마세요.` (:39) |
| 죽은 pid / 깨진 파일 | 지우고 1회 재시도, 그래도 실패면 `busy` `잠금 파일을 잡지 못했습니다.` (:40-43) |
| 해제 | 파일 삭제(force) |
| `lockHolder` (이행 드라이런·복원) | 잡지 않고 살아 있는 소유자만 보고 (:20-24) |

포트 점유(EADDRINUSE): 잠금 획득 뒤 listen 실패 → `PORT_IN_USE` `포트 <port> 을 다른 프로그램이 쓰고 있습니다(이미 켜져 있거나 옛 동기화 프로그램일 수 있습니다).` + stderr 두 줄(web.mjs:213-218), 잠금은 해제하고 exit 1 (index.mjs:24-28,166-175).

---

## 4. SQLite 원본 (`src/pc/store/schema.mjs`, `database.mjs`)

- 스키마 판 `user_version = 2`, meta `schema='2'`, meta `institution=<code>`, `inbox_cursor(1,0,0)` 를 새 DB 생성 시 한 트랜잭션으로 (database.mjs:101-112).
- PRAGMA(쓰기 열기마다): `journal_mode=DELETE; synchronous=FULL; foreign_keys=ON; busy_timeout=5000;` 읽기전용: `busy_timeout=5000` 만 (schema.mjs:6, database.mjs:99).
- DDL 전문: schema.mjs:8-51 → 골든 `golden/data/pc/schema.json`(DDL·PRAGMAS·TABLES·생성된 `sqlite_master` 덤프).
- 열기 거절: 표 없음+user_version 0 → 생성(읽기전용이면 `missing` `원본 DB 가 비어 있습니다.`); `programs`/`sessions` 표 또는 meta.schema='1' 또는 user_version<2 → `migration_required` `이전 판(local-first v1) 원본입니다. 이행 절차(migrate-to-pc-original)를 먼저 실행해 주세요.`; 그 밖 판 다름/표 누락 → `schema_mismatch` `이 프로그램이 모르는 원본 판입니다. 프로그램을 최신으로 갱신해 주세요.`; meta.institution≠설정 → `institution_mismatch` `다른 기관의 원본 DB 입니다.` (database.mjs:113-121). 마이그레이션(v2 이후) 경로는 **없다**.
- 파일 권한 chmod 0600 시도; Windows 면 permissionWarning `Windows 에서는 chmod 0600 이 적용되지 않습니다. 폴더 ACL 로 보호해 주세요.` (:123-126).
- 트랜잭션: `BEGIN IMMEDIATE`, 중첩은 `SAVEPOINT sp<depth>` (:139-151).
- 멱등 작업 `operation(id,{request})`: `hash = sha256(canonical(request))`; 같은 id·같은 해시 → replay(이전 result), 다른 해시 → `conflict` `이미 사용된 작업 번호입니다(내용이 다름).`; 행 `operations(id,device,hash,result JSON,at)` + audit 한 줄 (:157-170).
- `canonical(v)`: null/undefined→`null`, 배열 `[..]`, 객체는 키 정렬·null/undefined 칸 제거 `{"k":v}`, 그 밖 `JSON.stringify`. 숫자 1 ≠ "1". Date/Map/Set/함수/bigint/TypedArray → `invalid` (:47-57). `canonicalizeEvent` = `{opId,kind,key,payload}` 만, 키 정렬, undefined 제거, null 보존 (:59-71). 골든 `golden/data/pc/canonical.json`.
- rev 규칙: local_rev = 변경 횟수(모든 출처 +1), dirty=1 ⇔ 출처 `pc|excel`, server_rev 는 서버 값 (:192-200). 물리 삭제 없음: 수업 `status='ended'`, 출결·개입 `deleted_at` 묘비.
- 쓰는 meta 키: `institution, schema, bootstrap_at, bootstrap_done_pending, pc_install_id, backup_folder, last_ack_seq, migration_cancelled, analysis.auto_month, pending_deletes.deferred_at, excel.snapshot, excel.snapshot_stale, excel.last_sync_at, excel.last_apply_at, excel.last_plan_id`. `institution`/`schema` 는 setMeta 금지(`forbidden`).
- ack 전 백업 강제 `markAcked(upTo)`: upTo>last_seq → `ack_ahead`; `backups.ack_seq>=upTo` 인 최근 5개 중 **파일이 있고 앞 1024바이트의 `"dbHash":"<64hex>"` 가 행과 같은** 것이 없으면 `backup_required`; 통과하면 acked_seq=MAX, meta last_ack_seq, `{ackedSeq,backupAt,dbHash}` (:542-563).
- 학기 창 `termWindow`: class_terms(start·end 둘 다) 우선(시작 전이면 null) → 오늘 포함 학기 → 직전 끝난 학기 → null (:487-499). KST 오늘 = `UTC+9` 날짜.

---

## 5. 담당자 화면 HTTP (`src/pc/app/web.mjs`) — `127.0.0.1:<port>` 에만 bind (web.mjs:211)

공통 가드(브릿지 라우트 **뒤**, 정적·/api 앞, web.mjs:100-104): `Host` ∈ {`localhost:<localPort>`, `127.0.0.1:<localPort>`} 그리고 (`Origin` 없음 또는 `http://<Host>`). 아니면 **403** `{"ok":false,"error":"이 PC의 프로그램 화면에서 사용해 주세요."}`. 통과 응답에 `Cache-Control: no-store`. JSON 본문 한도 256kb. `x-powered-by` 없음. 정적 파일 `web/pc/`(index.html 등).

오류 사상 `fail` (web.mjs:107-115): SyncNetworkError → **503** `{ok:false,error:"서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 눌러 주세요.",code:"OFFLINE",detail:null}`; SyncHttpError → **502** `서버가 요청을 받지 않았습니다(<code|status>). 잠시 뒤 다시 눌러 주세요.`; 그 밖 `e.status` 또는 code∈CONFLICT_STATUS(`RETENTION_BLOCKED RETENTION_STALE RETENTION_MISMATCH PLAN_STALE NO_PLAN FILE_LOCKED SNAPSHOT_MISSING SHEET_MISSING FILE_UNREADABLE NOT_READY backup_required`)이면 409, 아니면 400. `FILE_LOCKED` 의 error 는 항상 `엑셀 파일을 닫고 다시 눌러 주세요.` 본문 `{ok:false,error,code,detail}` (detail = blockers|detail|null).
setup 모드: 아래 POST 전부 **409** `{ok:false,error:"아직 준비가 끝나지 않았습니다. 화면의 안내를 따라 주세요.",code:"NOT_READY",detail:null}` (web.mjs:116-117). `/api/state`·`/api/shutdown` 은 setup 에서도 동작. 브릿지는 setup 에서 **등록하지 않는다**(→ /bridge/* 는 로컬 가드에 걸려 403 또는 404).

| 메서드 경로 | 요청 | 성공 응답 | 오류 | 인용 |
|---|---|---|---|---|
| POST `/api/shutdown` | — | 200 `{ok:true,종료:true}` 먼저 보낸 뒤 종료(§1.1). requestShutdown 없으면 409 `{ok:false,error:"이 실행 방식에서는 화면에서 끌 수 없습니다."}` | | :121-125 |
| GET `/api/state` | — | §5.1 | 500 `{ok:false,error:"화면 상태를 만들지 못했습니다."}` | :126 |
| POST `/api/sync` | — | `{ok:true,받은사건:<n>}` (ack→push→inbox wait=0) | fail | :127 |
| POST `/api/backup/now` | — | `{ok:true,시각:<at>}` | | :128 |
| POST `/api/conflicts/resolve` | `{id:int, 선택:"pc"|"web"}` | pc: `{ok:true,선택}`; web: `{ok:true,선택,적용:<'attendance'|'member'|'enrollment'|'class'|null>,올림:<n>,이미:<bool>}` | 400 `충돌 번호와 선택(pc/web)이 필요합니다.`; 404 `그 충돌 항목이 없습니다.`; 409 code `unsupported`/`CONFLICT_STALE` (문구 = resolve.mjs) | :133-145 |
| POST `/api/pending-deletes/decide` | `{키들:[str 1..500], 결정:"delete"|"keep"}` | `{ok:true,처리수,남은대기}` | 400 `키들과 결정(delete/keep)이 필요합니다.`; 409 `PENDING_STALE` `화면에 보인 삭제 대기 목록이 바뀌었습니다. 다시 확인해 주세요.` | :148-157 |
| POST `/api/pending-deletes/later` | — | `{ok:true,미룬시각:<ISO>}` (meta `pending_deletes.deferred_at`) | | :158 |
| POST `/api/handover/retry` | `{classId}` | `{ok:true,결과:<state.handovers[classId]>}` | 400 `classId 가 필요합니다.`; 기록 없음 400 `이관 기록이 없습니다.` | :160-164 |
| POST `/api/handover/unsynced` | `{classId,key,선택:"pc"|"server"}` | `{ok:true,남은칸,이관,올림}` | 400 `classId·key·선택(pc/server)이 필요합니다.` | :166-171 |
| POST `/api/retention/check` | — | `{ok:true,정리:<§5.1 정리>}` | | :175 |
| POST `/api/retention/confirm` | `{proposalId}` | `{ok:true, ...commit 결과}` | 400 `확인한 정리 제안 번호가 필요합니다.`; 409 `RETENTION_BLOCKED` error=blockers.join(' '), detail=blockers; 409 `RETENTION_STALE` `대조한 제안이 아닙니다. 다시 대조해 주세요.` | :176-183, client.mjs:304-306 |
| POST `/api/folder-sync` | `{scope?:"term"|"all"}` | `{ok:true,계획:<planDetail|null>,요약,재생성,첫동기화:<bool>,올림경고:<str|null>}` | r.ok=false → 409 `{ok:false,error:<r.message>,code:<r.code>,detail}` | :186-191 |
| POST `/api/folder-sync/apply` | `{planId,deleteIds?:[],choices?:{k:"file"|"store"},acceptFileAsTruth?:true}` | 200(ok) / **207**(반영됐지만 재생성 실패) 본문 = applyPlan 결과 `{ok,applied,replayed,regenerateError}` | 409 `NO_PLAN` `반영할 계획이 없습니다. [폴더 동기화]를 먼저 눌러 주세요.`; 409 `PLAN_STALE` `화면의 계획이 바뀌었습니다. 다시 확인해 주세요.`; 409 `SNAPSHOT_MISSING` | :192-199, index.mjs:124-134 |
| POST `/api/folder-sync/discard` | — | `{ok:true}` | | :200 |
| POST `/api/folder-sync/regenerate` | `{scope?}` | `{ok:true,...regenerateFiles 결과}` | | :201 |
| POST `/api/analysis/submit` | `{month?:"YYYY-MM"}` | `{ok:true,month}` | 400 `달은 YYYY-MM 형식이어야 합니다.` | :203-208 |

### 5.1 `/api/state`
- setup (web.mjs:22-39): `{ok:true,mode:"pc",준비:false,이유,이유코드,기관,설정파일,설치ID,설정필요:{빠짐:[한글 라벨],문제:[]},폴더:{db,백업,엑셀},이행:{완료:false,안내:CLI_HINT}}`. 이유 문구: config `설정 파일에 빠진 값이 있습니다.` / no-db `원본 DB 가 아직 없습니다. 초기 이행을 먼저 해 주세요.` / not-bootstrapped `원본 DB 는 있지만 서버에서 자료를 다 받지 못했습니다(이행 전 또는 중단). 초기 이행을 마쳐 주세요.` / store-error `원본 DB 를 열지 못했습니다: <e>`. 라벨: web.mjs:19. CLI_HINT 모양: migration-hint.mjs:10-31(실행 파일이면 `"<exe>" --migrate`, 아니면 `node scripts/migrate-to-pc-original.mjs`).
- ready (web.mjs:42-91): 키 `ok,mode,준비:true,기관,institution,폴더,연결코드:"<port>.<bridgeToken>",기관주소,설치ID,이행{완료,시각},동기화{돌고있음,모드,마지막poll,마지막ack,마지막push,오류,후퇴ms,제한해제,IP차단,미확인,미전송,거절,오프라인,반영,대행답},백업{시각,오류,진행중,오래됨(24h)},충돌[],열린충돌,삭제대기[],삭제대기미룸,이관[],정리{제안,없음,오류,거절,막힘,백업필요,가능},폴더동기화{계획,요약,만든시각,마지막,마지막반영},분석{최근달,받은시각,자동제출달,오류,진행중,시각},권한경고`. **syncKey·backupKey 는 절대 싣지 않는다.** 전화번호 미포함. 충돌은 최근 30일·최대 200. 오프라인 = lastPoll 이 (주간 90초/야간 6분)보다 오래됨 또는 lastError.

---

## 6. 브릿지 `/bridge/*` (기관 웹 → PC) (`src/bridge.mjs:20-35,38-69,90-114`)

ready 모드에서만, 로컬 가드보다 **먼저** 등록. 가드 순서:
1. webOrigin 파싱 실패 → 409 `{error:"PC에서 기관 연결을 먼저 완료해 주세요."}`
2. syncKey 형식 불량 또는 excelDirectory 없음 또는 slug 없음 또는 `Origin` ≠ webOrigin 의 origin(정확 일치) → 403 `{error:"허용되지 않은 기관 화면입니다."}`
3. `Host` ∉ {localhost:<port>, 127.0.0.1:<port>} → 403 (본문 `Forbidden` 텍스트)
4. CORS 헤더: `Access-Control-Allow-Origin:<origin>`, `Vary: Origin`, `Access-Control-Allow-Headers: Authorization, Content-Type, X-TC-Version`, `Access-Control-Allow-Methods: GET, POST, PUT, OPTIONS`, `Access-Control-Allow-Private-Network: true`, `Cache-Control: no-store`. `OPTIONS` → 204.
5. `Authorization` ≠ `Bearer <bridgeToken>` (상수시간 비교, 길이 다르면 실패) → 401 `{error:"PC 연결 코드를 확인해 주세요."}`
6. `?slug=` ≠ slug → 403 `{error:"다른 기관의 폴더입니다."}`

라우트(전부 sync 잠금으로 직렬화, 오류 → `e.status||400` `{ok:false,error,code}`; JSON 한도 64kb):

| 경로 | 응답 |
|---|---|
| GET `/bridge/status` | `{ok:true,mode:"pc",slug,폴더,마지막동기화,pendingPlan,lastBackupAt,lastAckSeq,serverConnected}` (index.mjs:139-146) |
| POST `/bridge/sync` | `{ok:true}` |
| POST `/bridge/folder-sync` `{scope?}` | scope ∉ {all,term} → 400 `{ok:false,code:"BAD_SCOPE",error:"scope 는 'all' 또는 'term' 이어야 합니다."}`; 실패 409 `{ok:false,code,error}`; 성공 `{ok:true,plan:<summary|null>,regenerated:<counts|null>}` (실명 없음, 반영은 PC 화면에서만) |
| GET `/bridge/interventions?date=&memberNo=` | 둘 다 없으면 400 `date 또는 memberNo 가 필요합니다.`; `{ok:true,items:[{id,classId,memberNo,sessionDate,action,reasons,recordedBy,recordedAt}]}` (이름 없음) |
| GET `/bridge/file/:name` | name ∈ {`현재출석.xlsx`,`수업.csv`,`참여자.csv`,`출결.csv`,`읽어주세요.txt`} 아니면 400 `허용되지 않은 파일입니다.`; 일반파일 아님 400 `일반 파일만 사용할 수 있습니다.`; >20MB 400 `파일이 20MB를 넘습니다.`; 없음 404 `{error:"파일이 없습니다.",missing:true}`; 성공 `{ok:true,version:<sha256 hex>,data:<base64>}` |
| PUT `/bridge/file/:name` (`application/octet-stream`, ≤20MB) | `X-TC-Version` ≠ 현재 sha256(없으면 `missing`) → 409 `{error:"확인하는 동안 파일이 변경되었습니다. 다시 동기화해 주세요."}`; 임시파일(wx)→원자 교체; `{ok:true,version}` |

**확인 필요**: PC 브릿지 라우트 오류는 `{ok:false,error,code}` 이지만 파일 라우트(공유 코드)의 오류는 같은 래퍼라 동일; 가드 오류만 `{error}` (ok 없음).

---

## 7. 동기화 클라이언트 (`src/pc/sync/http.mjs`, `client.mjs`)

헤더(모든 /api/pc/*): `content-type: application/json`, `accept: application/json`, `cache-control: no-store`, `authorization: Bearer <syncKey>`, `x-pc-install: <pcInstallId>` (http.mjs:14-16). base = server 끝 `/` 제거. 기본 타임아웃 20s, inbox 는 `(wait+15)s`.
오류: HTTP 비-2xx → SyncHttpError(status, code=body.code, retryAfter=`Retry-After` 헤더 또는 body.retryAfter, >0 일 때); 2xx 라도 `ok:false` 면 SyncHttpError; fetch 실패 → SyncNetworkError (http.mjs:26-36).

| 호출 | 메서드·경로 | 본문/쿼리 |
|---|---|---|
| inbox | GET `/api/pc/inbox?after=&wait=&limit=500` | 응답 `{events:[{seq,opId,kind,key,payload,origin?,createdAt}],nextAfter,headSeq,queries:[]}` |
| ack | POST `/api/pc/ack` | `{upTo,backupAt,dbHash}` |
| push | POST `/api/pc/push` | `{ops:[{opId,kind,key,baseRev,payload}] (≤200), after:<last_seq>}` → `{results:[{opId,status:'applied'|'duplicate'|other,serverRev?,appliedAtSeq?,assigned?:{tmpKey,memberNo},recordedAt?,recordedBy?,code?}],inbox?}` |
| reply | POST `/api/pc/reply` | `{queryId,payload:{items}}` |
| handover | GET `/api/pc/class/<id>/handover?part=&page=` / POST `…/handover/ack` | §9 |
| retention | GET `/api/pc/retention/proposal`, GET `/api/pc/retention/slice?proposalId=&key=`, POST `/api/pc/retention/commit {proposalId,hashes,backupAt}` | §10 |
| analysis | GET `/api/pc/analysis/context`, POST `/api/pc/analysis/submit` | §14 (헤더는 makeClient: `Authorization`,`X-PC-Install`,`Accept`) |

루프 (client.mjs:239-284):
- 한 사이클: 잠금{ ack 잔여(ackLeading) → push 전부 } → `inbox(after=last_seq, wait)` (잠금 밖 롱폴) → 잠금{ 반영 → 이관 → 조회대행 답 → ack } → 잠금{ 학기정리 자동 대조(주간, KST 하루 1회) }.
- 주간 = KST 시 ∈ [7,22): wait=20(longPollSeconds). 야간: wait=0, 사이클 뒤 5분 대기. 사건을 받았으면 즉시 다음 poll. 주간 사이클이 1초 미만이면 1초 쉼.
- 429 → `Retry-After`(없으면 60)초 대기, lastError `서버가 잠시 늦추라고 합니다(<n>초)`.
- 403 `IP_NOT_ALLOWED` → 60s→120→…→max(300s,60s) 후퇴, `ipBlocked{since,retryAt,message}`, lastError = IP_BLOCKED_TEXT (client.mjs:22).
- 그 밖 → 1s→2→4…→300s 후퇴; 네트워크면 lastError `서버에 연결하지 못했습니다: <msg>`.
- ack: last_seq>acked_seq 면 백업(backupNow) → markAcked(last_seq)(backup_required 면 한 번 더) → POST ack. 서버 ack 실패(HTTP, 429 제외)는 같은 upTo 를 다음 사이클 재전송(ackRetry) (client.mjs:63-91).
- push 순서(client.mjs:114-175): tmp- 키 작업은 `member.new` 가 확정된 뒤에만; ① assigned(tmpKey→memberNo) 이관 ② 동봉 inbox 를 **markPushed 전에** 반영(C1 가드 유지; `appliedAtSeq` 보다 뒤 웹 사건이 있는 키는 먼저 release) ③ 표식 내림 — applied/duplicate 면 markPushed+markSynced(출결은 서버 recordedAt/By 로 덮음), 아니면 conflicts `push.rejected`(chosen null) + audit. 결과가 빈 배열이면 중단. 최대 50라운드.
- KIND_TO_SYNC: client.mjs:18.

## 8. 사건 반영 규칙 (`src/pc/sync/apply.mjs`)
- 한 사건 = 한 트랜잭션: `inboxSeen(seq)` 면 skip; `operation(opId, request=canonicalizeEvent)` 멱등; 같은 opId 다른 내용 → 첫 판 유지 + audit `inbox.opid-conflict`; 모르는 kind → audit `inbox.unknown` 후 통과; 마지막에 `advanceInbox(seq)`. seq 오름차순, 하나 실패하면 거기서 멈춤 (apply.mjs:258-297).
- 핸들러 표: apply.mjs:215-245 — `attendance.set/clear/restore`, `roster.upsert/remove`, `member.*`, `member.assigned`, `class.upsert/end/end.cancel`, `intervention.record/delete`, `action.record`, `schedule.put`(analysis_context `schedule:<key>`), `terms.put`(putTerms), `analysis.request`(context 저장 + 잠금 밖 일꾼이 제출), `conflict.notice`(같은 키·칸·값 이미 있으면 중복 안 적음, chosen 'pc'), `query.interventions`(대행 큐).
- C 규칙: C1 같은 칸 PC 미전송 → PC 값 유지 + conflicts; C2 다른 칸 → 둘 다; C4 PC 가 지운/뺀/끝낸 것을 웹이 고침 → skip(사람에게); C5 웹 clear vs PC 미전송 수정 → PC 우선; `attendance.clear` 는 오늘이면 묘비, 지난 날짜면 pending_deletes (apply.mjs:64-180). **세부 분기는 apply.mjs 와 test/pc-sync-apply.test.mjs 가 정본 — Rust 는 그 시험을 옮겨 쓴다.**
- 삭제 대기 결정: delete = 묘비(clearedBy `pc-decision`); keep = 묘비면 되살림 + outbox `pending.keep` (apply.mjs:300-312).
- 충돌 [웹 값으로]: resolve.mjs — 출결/이름/등록/수업 칸 별 PC 변경 + outbox, `row`·`push.rejected` 는 `unsupported` 문구 `이 충돌(<field>)은 웹 값을 자동으로 넣을 수 없습니다 — <why>. 웹 화면에서 직접 확인해 주세요.`

## 9. 수업 종료 이관 (`src/pc/sync/handover.mjs`)
class.end 수신 → handover_log pending → (C9) push 먼저 → part `enrollments,attendance,notices` 별 page=0.. `more` 까지 → 반영 → PC 재구성 해시 대조 → 백업 → POST ack `{counts,hash,backupAt}`. 불일치·PC dirty 행이 서버와 다르면 `mismatch`(ack 안 함, 화면 `미확정`). 해시 = §15 handover.

## 10. 학기 정리 (`src/pc/sync/retention.mjs`)
proposal → 묶음 `classId|YYYY-MM`(dated: 출결+결석계) / `classId|enrollments`(slice 행으로 해시, PC 등록이 전부 inactive 여야) → 다르면 slice 받아 **PC 에 없는 행만** 합치고 재대조 → 사람 확인 → commit `{proposalId,hashes(모든 묶음),backupAt}` → retention_log. PC 에서 지우지 않는다. 막힘(retention.mjs:61-68): `24시간 내 백업이 없습니다.` `받은편지함에 아직 확인(ack)하지 않은 사건이 있습니다.` `서버에 올리지 않은 PC 변경이 있습니다.` `수업 종료 이관이 끝나지 않은 수업이 있습니다.` 서버 409 code 그대로 전달.

## 11. 백업 (`src/pc/store/backup.mjs`)
| 항목 | 값 |
|---|---|
| 키 | 설정 `backupKey` 32바이트 base64. 없거나 빈 값이면 생성·원자 저장. **값이 있는데 모양이 틀리면 멈춘다** `설정 파일의 backupKey 모양이 틀립니다(…)` (:31-44) |
| 스냅숏 | SQLite online backup → 평문 바이트, `dbHash = sha256(평문) hex` |
| 암호 | AES-256-GCM, IV 12바이트 랜덤, AAD = UTF-8 `tc-backup-v2:<institution>`, tag 16바이트 |
| 파일 | `<backupDirectory>/<institution>-<at의 ':' '.' → '-'>.tcbackup`, JSON(한 줄, 원자 저장, 0600) `{v:2,schema:2,institution,at,ackSeq,dbHash,iv(b64),tag(b64),ciphertext(b64)}` — **키 순서 그대로**(markAcked 가 앞 1024바이트에서 `"dbHash":"…"` 를 찾는다) |
| ackSeq | 스냅숏 직전 inbox last_seq |
| 백업 폴더 | 절대 경로, DB 폴더와 달라야 `백업 폴더는 운영 DB 와 다른 폴더여야 합니다.` |
| 관리자 | 변경 뒤 디바운스 2s, 한 번에 하나; 실패 state.error = invalid 면 문구, 아니면 `백업 폴더의 연결·권한을 확인해 주세요.` |
골든: `golden/data/pc/backup/` (고정 키·IV 의 AES-GCM 벡터 + JS 가 만든 `.tcbackup` 표본과 복원 기대값).

## 12. 복원 CLI (`scripts/restore-pc-backup.mjs`)
`--restore-backup <파일> --to <새 경로> [--config] [--use] [--accept-loss]`. 설정 기본 `TC_CONFIG` → 실행 파일 옆 config.json. 검사 순서: 인자(2) → 설정 읽기(2) → institution(2) → backupKey 모양(2, 새 키 만들지 않음) → `--to`==설정 db(2) → 잠금 소유자 생존(2) → 복호·검증(`v==2`, institution 일치 `institution_mismatch`, GCM 실패 `decrypt_failed` `백업을 열지 못했습니다. 백업 키를 확인해 주세요.`, dbHash `corrupt`, 대상 존재 `exists`, integrity/foreign_key/user_version/meta.institution) 실패 → stdout `{ok:false,error:{code,message}}` exit 1 → 지금 원본과 비교, 뒤처진 백업이면 exit **4** `backup_behind` (`--accept-loss` 로 진행) → 성공 JSON exit 0; `--use` 면 설정 db 를 새 파일로 원자 저장. 오류 문구 접두 `[복원] 오류: ` (stderr). 비교 표: restore-pc-backup.mjs:23-37.

## 13. 이행 CLI (`scripts/migrate-to-pc-original.mjs`, `src/pc/migration/*`)
인자: `--institution --db --config --legacy-config --commit --dry-run --from-server --server --approval-code(env TC_APPROVAL_CODE) --backup-dir --sync-key(비권장) --from-csv <폴더> --out --from-v1 <파일> --apply-review <폴더> --mark-bootstrapped --resume-done --help`. 기본 드라이런(임시 사본에 적용). 동기화 키 우선: env `TC_SYNC_KEY` > 설정 syncKey > 옛 config `기관.동기화키` > `--sync-key`.
- 오류 `die`: stderr `[이행] 오류: <msg>` exit 2(인자) / 3(예외). 결과: stdout pretty JSON(2칸) `{institution,db,dryRun,startedAt,steps:{v1?,server?,csv?,review?,mark?,config?},integrity,counts,error?,finishedAt,message}`, exit 0/1.
- 커밋 때만 잠금 `<db>.lock` 획득(드라이런은 소유자 확인만) — `PC 원본 프로그램이 실행 중입니다(pid N). 프로그램을 닫은 뒤 다시 실행하십시오.`
- pcInstallId: 설정에 없으면 §2 식으로 만들고 커밋이면 설정에 저장. 커밋 시 meta `pc_install_id`,`backup_folder`.
- 부트스트랩 프로토콜(contract.mjs:1-22): GET `/api/pc/bootstrap?code=&part=&page=` (헤더 `Authorization: Bearer`, `X-PC-Install`, `Cache-Control: no-store`, `Accept`) → `{ok,part,rows,page,more,counts:{rows,broken},hash,inboxSeq}`; parts 순서 `classes,terms,members,enrollments,attendance,notices,interventions,analysisContext`. 해시 = sha256(rows.map(JSON.stringify).join("\n")) 를 **받은 순서·칸 순서 그대로**. 대조 통과 + DB 재확인 + 백업 → meta `bootstrap_done_pending`(승인코드 제외 본문) → POST `/api/pc/bootstrap/done {code,counts,hashes,seq,backupAt}` → 200 이면 meta `bootstrap_at`. 재시도: GET 네트워크·5xx 3회 지수(500ms·2^n); done 은 네트워크·503 `CONTROL_DOWN|BOOTSTRAP_INCOMPLETE` 만 (client.mjs:13-49). 409 `BOOTSTRAP_MISMATCH`/403 `APPROVAL_CODE`/`MIGRATION_CANCELLED` 면 pending 표식 삭제 (bootstrap.mjs:16).
- 승인코드 지문 `codeTag = sha256("tc-approval|"+code) hex[0:16]`.
- 성공 커밋 + `--db` 가 설정 db 와 다르면 설정 `db` 갱신.
- CSV 들여오기(`csv.mjs`)·v1(`v1.mjs`)·검토 목록: test/pc-migration.test.mjs 가 정본.
가짜 서버: `src/pc/migration/fake-server.mjs` (적합성 시험이 그대로 쓴다).

## 14. 연결 분석
- 제출 `submitAnalysis` (analysis/submit.mjs:45-66): periodDays ∈ {56,112,168}(기본 168), month 기본 지난달(KST). GET context → `ok` 와 배열 2개·`asOf` 문자열 확인 → analysis_context 저장(`expectedSessions`,`scheduleWindows`,`term`) → `asOfFor(month, ctx.asOf)` (미래 달 거절, 지난달이면 월말) → `projectAnalysisPc` → `forbiddenKeyIn` → analysis_inputs 저장 → POST submit `{month,termId,periodDays,input}` → analysis_results.
- 투영 `projectAnalysisPc` (analysis/projection.mjs) 는 **서버 `buildInput` 을 그대로 import** — 집계 규칙 한 벌. Rust 는 `golden/data/shared/analysis-build-input.json` 으로 맞춘다.
- 자동 일정 (app/analysis-schedule.mjs): 기동 15초 뒤 1회 + 1시간마다. `dueMonth(now)` = KST 달, 단 KST 1일 09시 전이면 null. meta `analysis.auto_month`==달 이면 skip; bootstrap_at 없으면 skip; 대상 = 지난달; 성공 때만 표식. 벡터: `golden/data/shared/analysis-schedule.json`.
- inbox `analysis.request` → 잠금 밖 일꾼 큐 → `onAnalysisRequest`(key=달, payload.periodDays 허용값 아니면 168).

## 15. 공유 계산(서버 ↔ 에이전트) — `golden/data/shared/`
| 파일 | 내용 | JS 에이전트 | 서버 |
|---|---|---|---|
| `contract-hash.json` | `hashRows(rows)` = sha256(rows.map(JSON.stringify).join("\n")); 빈 배열 = sha256("") | migration/contract.mjs:29-30, sync/apply.mjs:15-18 | worker/src/pc-queries.js:20-26 |
| `handover-hash.json` | `hashParts(enr,att,not)` = sha256(text(enr)+"\n"+text(att)+"\n"+text(not)) + 행 모양·정렬 | sync/apply.mjs:23-30 | pc-queries.js classSnapshot |
| `rounds.json` | `roundNoOfDate(date, recurrence)` = floor((UTC(date)−UTC(2026-01-01))/864e5/7)+1, daily 는 YYYYMMDD 정수, 잘못된 날짜 0 | src/pc/rounds.mjs:6-11 | worker/src/attendance.js:63-68 (+ daily: :305) |
| `schedule.json` | `scheduledOn(cls,date)`(weekly 요일 `일월화수목금토`, biweekly anchor 부터 14일 배수, daily 항상), `recentScheduleDates`, `scheduleDatesBetween`(학사일정 반영, tc-xlsx) | deploy/tc-xlsx.js:758-829 | worker/src/schedule.js:14-26 |
| `analysis-build-input.json` | `buildInput({institutionName,asOf,periodDays,rows,history,scheduled,windows})` → `{input,undated}` | (import) | worker/src/analysis-projection.js:68 |
| `analysis-schedule.json` | `dueMonth`, `previousMonth`, `monthEnd`, `asOfFor`, `kstToday` | app/analysis-schedule.mjs, analysis/submit.mjs | analysis-routes 의 asOf(확인 필요) |

생성기는 JS 에이전트 함수와 서버 함수를 **둘 다** 불러 같은 값인지 단언한 뒤 쓴다(다르면 생성 실패).

## 16. 엑셀 폴더 (`src/pc/excel/*`, `deploy/tc-xlsx.js`)
| 파일 | 형식 |
|---|---|
| `수업.csv` | UTF-8 **BOM**, CRLF, 마지막 줄도 CRLF. 머리 `수업ID,수업명,요일,시간,장소,강사,담당,정원` |
| `참여자.csv` | 머리 `회원번호,이름,수업ID,수업명` |
| `출결.csv` | 머리 `날짜,회차,수업ID,수업명,회원번호,이름,상태` |
| `읽어주세요.txt` | BOM + CRLF 줄, 빈 줄 제거 |
| `현재출석.xlsx` | 시트 `수업`,`참여자`,`출결` + 이전본 `백업 <stamp>` 최대 12 (zip, 시각 헤더) |
CSV 칸: 숫자형이 아닌 글자값이 `^'*[=+\-@\t\r]` 로 시작하고 순수 숫자가 아니면 앞에 `'`; `" , \n \r` 포함 시 `"` 로 감싸고 `""` (tc-xlsx.js:41-61). 파일 교체는 임시파일 → rename 전부 성공 뒤 meta `excel.snapshot` 기록(실패 시 stale). 엑셀이 연 파일(EBUSY/EPERM/EACCES)은 쓰기 전 `FILE_LOCKED`. 골든: `golden/data/pc/excel/`.

## 17. 적합성 시험 (`rust/conformance/pc-*.test.mjs`)
- `TC_IMPL=js` → `node agent/src/index.mjs --config <tmp>/config.json`. 아니면 `TC_BIN_SYNC=<bin>` → `<bin> --config <file>` (같은 바이너리, 설정 mode:"pc"). 둘 다 없으면 skip.
- 프로세스는 임시 `HOME`/`USERPROFILE`, 임시 설정, 가짜 서버(127.0.0.1)로 띄운다. 원본 DB 표본은 JS `openStore` 로 만든다(SQLite 파일이 계약) 또는 `--migrate` + migration fake-server.
- 순수 벡터(`golden/data/shared/*`, `golden/data/pc/canonical.json` 등): JS 모드는 함수를 import 해 비교. 바이너리 모드는 **TODO 훅** env `TC_BIN_VECTORS=<명령>`: 명령을 `<명령> <vector-file-basename>` 으로 실행하고 stdin 에 `{"fn":"<이름>","input":<input>}` JSON 한 줄, stdout 에 output JSON 한 줄을 기대한다. 미설정이면 해당 시험 skip.
  fn 이름: `hashRows handoverHash retentionDatedHash sortHandoverAttendance sortRetentionAttendance roundNoOfDate scheduledOn recentScheduleDates scheduleDatesBetween buildInput dueMonth kstToday previousMonth monthEnd asOfFor normalizePcConfig installId canonical canonicalizeEvent hashOf aesGcmEncrypt`. 오류 결과는 `{"error":"<CODE>"}`. 입력 모양은 각 벡터의 `input`(fn 칸 제외).
- 파일: `pc-lib.mjs`(가짜 동기화 서버·가짜 원본 DB·기동기), `pc-vectors.test.mjs`(순수 벡터), `pc-app.test.mjs`(기동·준비 전·로컬 가드·동기화 헤더·백업→ack·브릿지 가드·종료·단일 인스턴스·포트 점유·폴더 동기화 CSV 바이트·설치 ID 불일치·`--migrate --commit` 스키마), `pc-restore.test.mjs`(`--restore-backup`).
- 골든 재생성: `node rust/golden/gen/shared-vectors.mjs && node rust/golden/gen/pc-vectors.mjs`. `backup/sample.tcbackup` 은 IV 가 랜덤이라 재생성 때마다 바이트가 바뀐다(키·평문 DB 는 고정, 복원 기대값은 같음) — 커밋된 표본이 기준.
- 생성기 주의: 서버 `attendance.js` 는 `jose` 를 끌어와 import 할 수 없어, 회차 공식 부분만 원문에서 잘라 평가한다(shared-vectors.mjs).

## 18. 구현자용 미결·주의
확인 필요:
- `/api/state` ready 본문 전체 모양은 키 목록만 고정(값 모양은 web.mjs:42-91 이 정본). 화면(web/pc/index.html)이 실제로 읽는 키가 최소 계약.
- 오류 상태 사상: 일반 `Error`(code 없음)는 400 — Rust 에서 내부 오류를 500 으로 바꾸면 화면 문구가 달라진다. JS 동작(400) 유지 권장.
- 브릿지 `/bridge/folder-sync` 성공 본문의 `plan` 은 `r.summary`(계획 요약) — 요약 모양은 folder-sync.mjs:205-220 정본.
- 폴더 동기화 계획·반영(C3·B-1~B-7)과 tc-xlsx 의 xlsx 생성(zip·시트 XML)은 바이트 골든이 없다(xlsx 는 시각 포함). Rust 는 tc-xlsx 를 그대로 옮기거나 JS 시험(test/pc-excel-folder-sync.test.mjs)을 이식해야 한다.
- 사건 반영 C1~C9·이관·정리의 세부 분기는 이 문서에 표로 옮기지 않았다 — test/pc-sync-apply.test.mjs·pc-sync-loop.test.mjs·e2e/* 가 정본.
- `--migrate` 의 CSV(`csv.mjs`)·v1(`v1.mjs`)·검토 파일 형식은 미기술(test/pc-migration.test.mjs 정본).
- `derivePcInstallId` 는 `os.hostname()` 과 **절대 db 경로 문자열**에 의존 — Windows 에서 Rust 가 경로를 정규화(대소문자·구분자)하면 JS 와 다른 ID 가 나와 서버 PC_INSTALL_MISMATCH. 경로 문자열은 `path.resolve` 결과 그대로 써야 한다.
- 요점: (1) 포트 점유 시 잠금 해제 후 exit 1, 잠금 running 은 exit 0; (2) 브릿지 가드 오류 본문엔 `ok` 가 없다; (3) `.tcbackup` JSON 키 순서가 기능에 쓰인다; (4) 설정 저장은 들여쓰기 없는 한 줄 JSON; (5) KST 계산은 전부 UTC+9 고정(서머타임 없음).

## 자동 결석 문자 (2026-11-02, w16-pcsms)
- JS `agent/src/pc/app/auto-sms.mjs`(startPcApp 이 등록) = Rust `crates/tc-sync/src/pc_auto.rs`(tc-pc `StartOptions.on_ready` 훅으로 붙음, tc-pc 는 tc-sync 에 기대지 않는다).
- 서버 모드 auto.mjs/auto.rs·send·missed 를 그대로 쓰고 출처만 SQLite: 오늘 출결(지운 것·비활성 등록 제외, 결석계=absence_notices)·members(phone·opt_out, 서버 모드와 같은 전화번호검사)·interventions(개입 있음 제외)·sms_log(보낸 기록: 발송키 / `모의|`발송키 / `확인불가|`발송키 — 이행 CLI 와 같은 키).
- 주기: 설정 `문자.자동발송.점검주기`(기본 `*/10 * * * *`). 한 주기 = export/sms-policy 규칙받기(메모리에만) → 자동점검 → heartbeat(rows 0, 자동발송 칸 = 장치상태).
- 설정 파일 `문자.사용`(기본 false)·`문자.모의발송`(기본 true)·`문자.자동발송.로컬정지`. 서버 규칙을 받기 전 자동발송은 꺼짐.
- 미발송 기록·이력 CSV 는 원본 DB 옆 `자동문자/` 폴더(.동기화상태.json·문자_발송이력.csv) — 서버 모드와 같은 파일.
- 적합성: `conformance/pc-auto-sms.test.mjs`(TC_IMPL=js / TC_BIN_SYNC).
