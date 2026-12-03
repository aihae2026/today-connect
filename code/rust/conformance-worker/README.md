# 서버 워커 적합성 시험 배선 (W16 · H 팀)

기존 JS 시험(`backend-base/worker/test/*.mjs`)을 **단언은 그대로 두고** 구현만 바꿔 돌린다.

## 구현 고르기

| 환경변수 | 값 | 뜻 |
|---|---|---|
| `TC_WORKER_IMPL` | `js`(기본) | 지금과 같다. 부분 앱 시험은 그 시험이 만든 Hono 부분 앱 |
| | `js-full` | 부분 앱 시험도 `src/index.js` 전체 앱으로(Rust 로 바꿔 끼워도 되는지 보는 대조군) |
| | `rust` | Rust 워커(workers-rs 산출물)를 같은 shim env 로 부른다 |
| `TC_WORKER_RUST_ENTRY` | 경로 | 기본 `rust/wasm/tc-worker/build/worker/shim.mjs` (상대 경로는 cwd 기준) |
| `TC_ANALYSIS_IMPL` | `js` / `rust` | 분석 워커(isolated). Rust 는 `rust/wasm/tc-analysis-worker/build/worker/shim.mjs` |
| `TC_ANALYSIS_RUST_ENTRY` | 경로 | 분석 워커 산출물 경로 |
| `TC_WORKER_RUST_ISOLATE` | `shared`(기본) / `env` | `env` 면 env 객체마다 새 wasm 인스턴스(모듈 상태 분리) |

```sh
# 빌드(worker 0.8.7 ↔ worker-build 0.8.7 — 0.1.x 는 shim 모양이 다르다)
cargo install worker-build --version 0.8.7 --locked --root ~/.cargo-tools/wb087
cd rust/wasm/tc-worker && ~/.cargo-tools/wb087/bin/worker-build --release

node rust/conformance-worker/run.mjs                      # js 와 rust
node rust/conformance-worker/run.mjs --impl js-full        # 대조군
node rust/conformance-worker/run.mjs --impl rust --only pcsync-outbox,iplock
node rust/conformance-worker/run.mjs --analysis rust       # 분석 워커도 Rust
node backend-base/analysis-worker/test/differential-test.mjs 3000   # 분석 워커 JS↔Rust 차등 비교
node rust/conformance-worker/smoke/smoke-test.mjs           # 배선 자체 확인(smoke 크레이트 빌드 후)
```

러너는 시험당 120초 타임아웃(초과 = 실패), 통과·실패·생략을 구현별로 센다. `--json out.json` 으로 결과 저장.

## 배선 방식

- `backend-base/worker/test/impl.mjs` — 구현 선택. Rust 산출물을 `{ fetch(req, env, ctx), request(url, init, env) }` 로 감싼다
  (Hono `app.request` 와 같은 규칙: 상대 경로 → `http://localhost`).
- `backend-base/worker/test/rust-loader-hooks.mjs` — Node `module.registerHooks`:
  `cloudflare:workers` → 최소 대체(WorkerEntrypoint 가 `(ctx, env)` 를 받음 · 전역 `addEventListener` 빈 함수),
  `*.wasm` default import → `WebAssembly.Module`.
- **바인딩 모양**: workers-rs 의 `EnvBinding::get` 은 `constructor.name` 으로 종류를 검사한다. 그래서 shim env 값을
  같은 이름의 얇은 클래스로 감싼다(요청마다 — 시험이 호출 사이에 env 를 바꾼다).
  - `D1Database`(prepare/batch/exec/withSession) · `D1PreparedStatement`(bind/first(col)/all/run/raw) —
    결과는 실제 D1 모양(`success`, `results`, `meta{changes,last_row_id,…}`). 불리언 인자는 1/0.
    `batch` 는 SELECT 결과도 돌려준다(d1-shim 은 meta 만). `prepare` 가 던지면(시험의 장애 주입) 실행 시점으로 미룬다 —
    workers-rs `D1Database::prepare` 가 `unwrap()` 이라 그대로면 wasm panic.
  - `Fetcher`(ANALYSIS 서비스 바인딩 — 항상 `Request` 를 넘긴다) · `Ratelimit`(CODE_RL_IP) · `Ai`.
  - 문자열 var·secret 은 그대로(`env.var()`·`env.secret()` 둘 다 동작 확인).
  - `ctx.waitUntil` 은 기다리지 않고 띄워 둔다(JS 시험의 `settle()` 이 그 뒤를 따라간다).
- Miniflare 시험(`sms-flow-harness`·`analysis-runtime-test`)은 `miniflareScript()` 로 esbuild 번들 대신
  worker-build 산출물(`index.js` + `index_bg.wasm`, CompiledWasm)을 올린다 — 실제 workerd·실제 D1 바인딩.
- 단언을 바꾼 곳은 없다. 바꾼 파일은 맨 아래 목록.

## 시험 분류 (33개)

**Rust 대상 — 전체 앱 HTTP 경유 (Node, d1-shim)** 20개
`analysis-pc` `analysis` `attendance-past-round` `attendance` `class-pass-revoke` `class-schema-fallback` `concurrency`
`connection` `deploy-defaults` `export-sync` `institution-text-size` `interventions` `iplock` `pcsync-outbox`
`pcsync-protocol` `retention` `sms-auto-reserve` `sms-flow-kst-boundary` `sms-policy` `terms`
(부분 앱 13개는 `js-full` 대조군에서 전부 통과 — 전체 앱으로 바꿔도 단언이 그대로 성립한다.)

**Rust 대상 — Miniflare(로컬 workerd) 경유** 4개
`analysis-runtime` `sms-auto-missed` `sms-auto-sent-route` `sms-flow-e2e`

**JS 전용 — 앱 내부 함수를 직접 단언** 6개 (Rust 모드에서 생략)
`catalog`(normalizeClass·upsertClasses·upsertRoster) · `codes-gate`(gateAttempts) · `control`(control.js 전반) ·
`namebox`(seal/open) · `recurrence`(scheduledOn·recentScheduleDates) · `sms-auto-rules`(templateMatcher·precheckAuto 등)

**구현 무관 — SQL 정본** 2개: `pcsync-schema` `schema-drift`
**생략** 1개: `analysis-cloud`(remoteBindings — 원격 호출 금지)

### Rust 대상 파일 안의 JS 전용 단언 (Rust 모드에서도 **JS 함수**를 검사 — Rust 검증 아님)

| 시험 | 직접 부르는 내부 함수 | 비고 |
|---|---|---|
| analysis | `projectAnalysis` `combineDays` `recommendations` `REASONS` | 기대값 계산(오라클)으로도 쓴다 |
| attendance-past-round | `roundNoOfDate` `PAST_ROUND_MSG` | 1건 단위 비교 + 기대 문구 |
| class-pass-revoke | `forgetIpPolicy` `ipLockRowForInst` `setInstitutionStatus` | ★ `forgetIpPolicy` 는 JS 캐시만 비운다(아래 조정 필요) |
| class-schema-fallback | `hasRecurrenceColumns` `RECURRENCE_DEFAULT` | 캐시 절(§캐시) 전체가 JS 전용 |
| deploy-defaults | `devDomain` `devReservedDomains` `isDevAccount` `resolveAccess` `pushOne` | 앞 절 전체 |
| institution-text-size | control.js 의 textSize·appRatio·institution 함수 전반 | §10(공개 라우트)만 HTTP |
| iplock | `isIpExempt` `hasIpLockColumns` `publicAuditBudget` `MODE` | 탐침 TTL·예산 단위 시험 |
| pcsync-protocol | `pcGate`(§J 미니 앱) | §J 는 항상 JS |
| retention | `institutionWindow` `WINDOW` | 기대 행 계산 |
| sms-auto-missed | `composeReason` `splitReason` `parseMissedCounts` `MISSED_MAX` | §6 단위 |
| sms-flow-kst-boundary | `kstToday` | 날짜 기준값 |
| sms-policy | `inQuietHours` | 1건 |
| terms | `normalizeTermCalendar` `validScheduleDate` `narrowCalendarToClass` | 앞 절 |

설정(seed)용 JS 호출 — `registerInstitution` `setupInstitution` `saveSyncKey` `saveSmsConf` `issueSessionToken`
`issueClassPass` `sealSecret` `sealName` `upsertClasses` `updateInstitution` — 은 Rust 모드에서도 JS 로 DB·토큰을 만든다.
즉 **JS 가 만든 토큰·봉투를 Rust 가 읽는지**가 자동으로 함께 검증된다(공통 지침 원칙 4).

## Rust 구현이 맞춰야 할 시험 판의 성질 (W1·W2 참고)

- 모듈 상태 공유: 한 시험 프로세스는 wasm 인스턴스 하나(기본). 시험이 env·DB 를 여러 벌 만들어도 Rust 의 전역 캐시는 남는다
  (JS 도 모듈 캐시가 남는 것은 같다 — 그래서 `forgetIpPolicy` 같은 JS 함수로 지운다). `TC_WORKER_RUST_ISOLATE=env` 로 비교해 볼 수 있다.
- `pcsync-helpers` 는 D1 `prepare` 호출 수를 센다(롱폴 읽기 ≤ 11 등) — Rust 도 문장 수가 같아야 한다.
- 시험이 `env.CONTROL.prepare` 를 갈아 끼워 장애를 주입한다 — Rust 는 실행 오류(`D1_ERROR: down`)로 받는다.
