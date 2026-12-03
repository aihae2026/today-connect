# PC 원본 방식 — 서버 계약과 PC 스키마 (설계 발췌)

기관 PC 를 출결·명단의 원본으로 두는 방식(PC 원본)의 **서버 API 계약**(부록 C)과 **PC 쪽 SQLite 스키마**(부록 D),
컨트롤 DB 칸(부록 E), PC 브릿지 엔드포인트(부록 F)를 설계 문서에서 그대로 옮긴 것입니다.
코드 주석의 "설계안 §… · 부록 C-…" 는 이 문서를 가리킵니다. 본문(배경·결정 과정)은 내부 문서라 싣지 않았습니다.
`agent/test/pc-store.test.mjs` 가 부록 D 의 DDL 과 실제 PC 저장소 스키마가 같은지 검사합니다.

### 부록 C. Worker API 계약 (동기화 키 `Authorization: Bearer tcsync_…` + `X-PC-Install: <pc_install_id>`; 오류는 `{error, code}`)

**C-1. 받은편지함 롱폴**
```
GET /api/pc/inbox?after=<seq>&wait=<0..20>&limit=<1..500>
200 { ok:true, events:[ { seq, opId, kind, key, payload, origin:'web'|'pc', createdAt } ],
      nextAfter:<seq>, headSeq:<seq>, serverTime, queries:[ { id, kind:'interventions', params } ] }
      -- wait 초 안에 새 사건이 없으면 events:[] (204 아님)
429 { error, code:'PC_RATE', retryAfter:60 }    -- 헤더 Retry-After 동봉
kind 와 payload:
  attendance.set    key 'classId|memberNo|sessionDate'  { roundNo, status:'출석'|'결석'|'공결', recordedAt, recordedBy, rowVersion }
  attendance.clear  같은 key                             { roundNo, clearedAt, clearedBy }
  roster.upsert     key 'classId|memberNo'               { name(평문, inbox 에서만 열림), status, nameBroken?:true }
  roster.remove     같은 key                             { removedAt }
  member.assigned   key 'tmp-<uuid>'                     { memberNo }
  class.upsert      key classId                          { name, day, recurrence, anchorDate, time, startTime, endTime, place, tch, mgr, cap, rowVersion }
  class.end         key classId                          { requestedAt, requestedBy, counts:{attendance,enrollments,notices}, hash }
  class.end.cancel  key classId                          { cancelledAt }
  intervention.record key opId                           { classId, memberNo, sessionDate, action, reasons:[code], recordedBy, recordedAt }   -- purge: immediate
  intervention.delete key opId(원 기록)                   { deletedAt, deletedBy }                                                            -- immediate
  action.record     key opId                             { memberNo, action, recordedBy, recordedAt, resultMonth }                            -- immediate
  schedule.put      key memberNo                         { startDate, endDate }
  terms.put         key 'terms'                          { terms:[…], classTerms:[…], breaks:[…] }
  analysis.request  key month                            { requestedBy, periodDays }
  conflict.notice   key(원 key)                          { field, webValue, pcValue, at }
```

**C-2. ack**
```
POST /api/pc/ack  { upTo:<seq>, backupAt:<iso>, dbHash:<sha256> }
200 { ok:true, lastAckSeq, purged:{ immediate:<n>, expired:<n> } }
409 { code:'ACK_AHEAD' }  -- upTo > headSeq
```

**C-3. push (PC → 서버)**
```
POST /api/pc/push  { ops:[ { opId, kind, key, baseRev, payload } ≤200 ], after:<seq> }
  kind: attendance.set | attendance.clear | attendance.restore(C5) | roster.upsert{name 평문} | roster.remove |
        class.upsert | class.end(PC 에서 종료) | member.new{tmpKey, name, …} | pending.keep(C5 되살림)
200 { ok:true, results:[ { opId, status:'applied'|'duplicate'|'rejected', code?, assigned?:{tmpKey, memberNo}, serverRev } ],
      inbox:{ events:[…], nextAfter } }   -- C-1 과 같은 모양을 동봉
```

**C-4. 조회 대행 답(개입)**
```
POST /api/pc/reply  { queryId, payload:{ items:[ { id, classId, memberNo, sessionDate, action, reasons, recordedBy, recordedAt } ] } }
200 { ok:true }   -- 서버는 pc_queries.reply 에 넣고 웹이 가져가면(또는 60초 뒤) 행 삭제
웹 쪽: GET /api/interventions?date=…|memberNo=…  (pc 모드)
   → 200 { ok:true, source:'pc', items:[…] }  |  { ok:true, source:'offline', items:[], pcLastSeenAt }   (최대 5초 대기)
```

**C-5. 수업 종료 이관**
```
GET  /api/pc/class/:id/handover?part=enrollments|attendance|notices&page=<n>
200 { ok:true, part, rows:[…], page, more:bool, counts:{…}, hash }   -- enrollments 의 name 은 평문(열어 줌)
POST /api/pc/class/:id/handover/ack  { counts, hash, backupAt }
200 { ok:true, deleted:{ attendance, enrollments, instructorCodes, notices, classes:1 } }
409 { code:'HANDOVER_MISMATCH', server:{counts,hash} }  |  { code:'HANDOVER_PENDING_PUSH' }(C9)
웹 쪽: PUT /api/classes { deletes:[id] } (pc 모드) → 200 { ok:true, pendingHandover:[id] }
       이후 그 수업 편집·재삭제 → 409 { code:'CLASS_ENDING' } ; 취소 POST /api/classes/:id/end-cancel
```

**C-6. 학기 정리**
```
GET  /api/pc/retention/proposal
200 { ok:true, proposalId, termsHash, window:{keepFrom}, buckets:[ { classId, month, counts:{attendance, enrollmentsInactive, notices}, hash } ] }
GET  /api/pc/retention/slice?proposalId=&classId=&month=   → { rows:[…] }
POST /api/pc/retention/commit { proposalId, hashes:{ '<classId>|<month>': hash }, backupAt }
200 { ok:true, runId, deleted:{…} }   409 { code:'RETENTION_MISMATCH'|'RETENTION_STALE'|'RETENTION_UNACKED' }
```

**C-7. 분석**
```
GET  /api/pc/analysis/context → { asOf, termId, termStart, expectedSessions:[…], scheduleWindows:[…], allowedPeriods:[56,112,168] }
POST /api/pc/analysis/submit { month:'YYYY-MM', termId, periodDays, input:{ institutionName, asOf, periodDays, items:[{memberNo, metrics}] } }
200 { ok:true, result:{ month, mode:'ai'|'fallback'|'rules', items:[ { memberNo, order, codes:[…], explanation } ], createdAt } }
웹: GET /api/analysis/recommendations → analysis_results 1행(같은 result 모양 + feedback)
```

**C-8. 부트스트랩·모드**
```
POST /api/admin/pc-mode/start   (관리자 세션)  → { ok, approvalCode(8자리, 30분), mode:'pc-migrating' }
GET  /api/pc/bootstrap?code=&part=classes|terms|members|enrollments|attendance|notices|interventions|analysisContext&page=
200 { ok, part, rows, page, more, counts, hash, inboxSeq }
POST /api/pc/bootstrap/done { counts, hashes, seq, backupAt } → { ok, mode:'pc', purgedInterventions:<n> }
POST /api/admin/pc-mode/replace (관리자) → 새 pc_install_id 등록·옛 것 폐기
```

### 부록 D. PC SQLite 스키마 v2 (DDL)

```sql
PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT);  -- institution, schema='2', last_ack_seq, bootstrap_at, pc_install_id, excel_folder, backup_folder
CREATE TABLE classes(id TEXT PRIMARY KEY, name TEXT NOT NULL, term TEXT, day TEXT, recurrence TEXT, anchor_date TEXT, time TEXT,
  start_time TEXT, end_time TEXT, place TEXT, tch TEXT, mgr TEXT, cap INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','ended')), ended_at TEXT, ended_by TEXT,
  server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE members(member_no TEXT PRIMARY KEY, name TEXT NOT NULL, name_broken INTEGER NOT NULL DEFAULT 0, phone TEXT, opt_out INTEGER NOT NULL DEFAULT 0,
  server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1);
CREATE TABLE enrollments(class_id TEXT NOT NULL REFERENCES classes(id), member_no TEXT NOT NULL REFERENCES members(member_no),
  status TEXT NOT NULL CHECK(status IN ('active','inactive','waiting')), server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(class_id, member_no));
CREATE TABLE enrollment_events(seq INTEGER PRIMARY KEY, class_id TEXT, member_no TEXT, status TEXT, effective TEXT, actor TEXT,
  source TEXT CHECK(source IN ('web','pc','excel','bootstrap')), reason TEXT);
CREATE TABLE attendance(class_id TEXT NOT NULL, member_no TEXT NOT NULL, session_date TEXT NOT NULL, round_no INTEGER,
  status TEXT CHECK(status IN ('출석','결석','공결') OR status IS NULL), recorded_at TEXT, recorded_by TEXT,
  deleted_at TEXT, deleted_by TEXT, server_rev INTEGER, local_rev INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(class_id, member_no, session_date));
CREATE INDEX ix_att_date ON attendance(session_date);
CREATE TABLE absence_notices(class_id TEXT, member_no TEXT, session_date TEXT, submitted_at TEXT, method TEXT, PRIMARY KEY(class_id, member_no, session_date));
CREATE TABLE interventions(id TEXT PRIMARY KEY, class_id TEXT NOT NULL, member_no TEXT NOT NULL, session_date TEXT NOT NULL,
  action TEXT NOT NULL, reasons TEXT, recorded_by TEXT NOT NULL, recorded_at TEXT NOT NULL, source TEXT CHECK(source IN ('web','pc','bootstrap','csv')),
  deleted_at TEXT, deleted_by TEXT);
CREATE INDEX ix_iv_key ON interventions(class_id, member_no, session_date);
CREATE INDEX ix_iv_member ON interventions(member_no, recorded_at);
CREATE TABLE memos(id INTEGER PRIMARY KEY, written_at TEXT NOT NULL, session_date TEXT, class_id TEXT, member_no TEXT, memo TEXT NOT NULL, written_by TEXT);  -- 서버로 가지 않음
CREATE TABLE analysis_actions(id TEXT PRIMARY KEY, member_no TEXT, action TEXT, recorded_by TEXT, recorded_at TEXT, result_month TEXT);  -- 서버 통과분
CREATE TABLE sms_log(key TEXT PRIMARY KEY, sent_at TEXT, first_seen_at TEXT, kind TEXT);
CREATE TABLE terms(id TEXT PRIMARY KEY, name TEXT, start_date TEXT, end_date TEXT, sort INTEGER);
CREATE TABLE class_terms(class_id TEXT PRIMARY KEY, start_date TEXT, end_date TEXT);  -- D1 class_terms 와 같은 모양(term_id 없음, 수업별 예외 기간)
CREATE TABLE term_breaks(id INTEGER PRIMARY KEY, scope TEXT, owner_id TEXT, name TEXT, start_date TEXT, end_date TEXT, sort INTEGER);  -- id·name 은 D1 term_breaks 값 그대로(sync-server 가 breaks 행에 id 를 실어 준다)
CREATE TABLE analysis_context(key TEXT PRIMARY KEY, value TEXT);   -- expectedSessions, scheduleWindows 사본
CREATE TABLE analysis_inputs(month TEXT PRIMARY KEY, period_days INTEGER, input_json TEXT, submitted_at TEXT);
CREATE TABLE analysis_results(month TEXT PRIMARY KEY, result_json TEXT, received_at TEXT);
CREATE TABLE pc_outbox(op_id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, base_rev INTEGER,
  created_at TEXT NOT NULL, pushed_at TEXT, result TEXT);
CREATE TABLE inbox_cursor(id INTEGER PRIMARY KEY CHECK(id=1), last_seq INTEGER NOT NULL, acked_seq INTEGER NOT NULL);
CREATE TABLE pending_deletes(key TEXT PRIMARY KEY, kind TEXT, from_seq INTEGER, seen_at TEXT, decided TEXT CHECK(decided IN ('delete','keep') OR decided IS NULL));
CREATE TABLE conflicts(id INTEGER PRIMARY KEY, key TEXT, field TEXT, pc_value TEXT, web_value TEXT, chosen TEXT, at TEXT);
CREATE TABLE handover_log(class_id TEXT PRIMARY KEY, requested_at TEXT, received_at TEXT, counts TEXT, hash TEXT, acked_at TEXT, status TEXT CHECK(status IN ('pending','received','acked','mismatch')));
CREATE TABLE retention_log(run_id TEXT PRIMARY KEY, proposal_id TEXT, committed_at TEXT, counts TEXT, hashes TEXT);
CREATE TABLE operations(id TEXT PRIMARY KEY, device TEXT, hash TEXT, result TEXT, at TEXT);   -- local-first 그대로
CREATE TABLE audit(seq INTEGER PRIMARY KEY, at TEXT, actor TEXT, op TEXT, key TEXT, detail TEXT);
CREATE TABLE backups(at TEXT PRIMARY KEY, path TEXT, ack_seq INTEGER, db_hash TEXT);
```
- 상태 어휘는 D1 과 같다(`출석/결석/공결`). local-first v1 의 `present/absent/excused` 는 이행 때 매핑.

### 부록 E. 컨트롤 DB

```sql
-- backend-base/sql/migrate-control-add-data-mode.sql  (ALTER — 재적용 불가, 별도 파일. 기존 add-text-size 와 같은 틀)
ALTER TABLE institutions ADD COLUMN data_mode TEXT NOT NULL DEFAULT 'server' CHECK (data_mode IN ('server','pc-migrating','pc'));
ALTER TABLE institutions ADD COLUMN pc_install_id TEXT NULL;
ALTER TABLE institutions ADD COLUMN pc_mode_changed_at TEXT NULL;
-- schema-control.sql 에도 같은 세 열을 CREATE TABLE 안에 반영(새 DB 용)
```
- `requireSyncKey(env, request)`(`synckey.js:50`) 반환값에 `dataMode`·`pcInstallId` 를 더해 `pcsync.js` 가 `X-PC-Install` 헤더와 대조한다. 불일치 → 403 `PC_INSTALL_MISMATCH` + `control_audit`.
- 모드 전환은 `control_audit` 에 "누가 언제"(관리자 이메일).

### 부록 E2. 화면 세션 — 같은 PC 의 다른 OS 계정 차단 (2026-11-25 개정)

127.0.0.1 바인딩·Host 검사만으로는 **같은 PC 의 다른 Windows 계정**이 `GET /api/state`(회원번호·이름·출결·경로·연결코드)를 읽고,
연결코드로 `/bridge/*` 를 쓰거나 Origin 없는 POST 로 끄기·충돌 선택·삭제 결정·학기 정리·동기화를 실행할 수 있었다. local-first(tc-local)와 같은 방식으로 막는다.

- 열쇠: 기동마다(단일 인스턴스 잠금 뒤) 32바이트 열쇠를 설정 파일 옆 `pc-session.key` 에 쓴다. Unix 0600, Windows 현재 사용자+SYSTEM 전용 ACL.
- 화면 열기: `오늘의연결-동기화.exe --open` 이 열쇠로 1회용 실행 토큰(`v1.<nonce>.<만료ms>.<HMAC-SHA256>`, 2분)을 만들어 `http://localhost:<포트>/launch?t=…` 를 연다.
  이미 켜져 있으면 두 번째 실행이 열쇠 파일을 읽어 화면만 열고 끝난다. `/launch` 는 HttpOnly·SameSite=Strict 쿠키 `tc_pc_sid`(12시간)를 주고 `/` 로 보낸다.
  쿠키 이름은 local-first(`tc_local_sid`)와 다르다 — 쿠키는 포트를 가리지 않는다.
- 검사: `/api/*` 와 화면 첫 장(`/`·`/index.html`)은 세션 쿠키 또는 `X-TC-Local-Key: <열쇠>`(같은 계정의 설치·제거 스크립트용)가 없으면 401. 나머지 정적 파일은 공개.
  상태를 바꾸는 요청(GET·HEAD 밖)은 `Origin: http://<Host>` 필수(없으면 403). `/bridge/*` 는 그대로 Bearer+Origin+slug — 연결코드는 세션이 있어야 보이는 `/api/state` 에만 나온다.
- 구현: `rust/crates/tc-pc/src/app/session.rs`·`web.rs`·`main.rs`, `agent/src/pc/app/session.mjs`(토큰·열쇠 쓰기·ACL 은 `local-first/session.mjs`·`acl.mjs` 공용)·`web.mjs`·`main.mjs`. 적합성: `rust/conformance/pc-app.test.mjs` "화면 세션".
- 설치·제거 스크립트의 `/api/shutdown` 은 `Origin` 과 `X-TC-Local-Key`(설치 폴더의 `pc-session.key`)를 실어야 한다. 화면은 주소 대신 `--open` 바로가기로 연다.

### 부록 F. 브릿지(127.0.0.1:<port>) 엔드포인트 — 기존 가드(Origin 정확 일치·Bearer·slug·Host, `bridge.mjs:18-31`) 그대로

| 메서드·경로 | 요청 | 응답 | 비고 |
|---|---|---|---|
| `GET /bridge/status` | — | `{ ok, slug, 폴더, 마지막동기화, mode:'pc', pendingPlan:bool, lastBackupAt, lastAckSeq, serverConnected:bool }` | 기존 + 상태 필드 |
| `POST /bridge/sync` | — | `{ ok:true }` | 기존. 뜻은 "받은편지함 즉시 반영"(롱폴 중이면 즉시 반환) |
| **`POST /bridge/folder-sync`** | `{ scope:'term'|'all'|{from,to} }` | `{ ok:true, plan:null }` (변경 없음 → 파일 재생성 완료) / `{ ok:true, plan:{adds, changes, deletes, webChanged, openInPc:true} }` (PC 화면에서 반영) | §5-1 ①~⑤. `단독실행` 으로 직렬화 |
| `GET /bridge/file/:name` | name ∈ `편집파일` | `{ ok, version, data:base64 }` | 기존. **파일은 원본에서 방금 재생성한 것**(`folder-sync` 를 먼저 부른다) |
| `PUT /bridge/file/:name` | octet-stream ≤20MB, `X-TC-Version` | `{ ok, version }` / 409 | 기존. 이어서 `folder-sync` 를 부르면 계획이 뜬다 |
| **`GET /bridge/interventions?date=|memberNo=`** | — | `{ ok, items:[…] }` | 원본 PC 브라우저에서는 서버 대행 없이 직접(선택, web-adapt 가 `source:'bridge'` 로 우선 시도) |
