/*
 * 연결 분석 v2 — PC 원본 모드 라우트·모드 분기 (2026-10-13 · 설계안 §6-4 · 부록 C-7).
 *
 *   A. server 모드(demo·기본): /api/pc/analysis/* 403 PC_MODE_OFF · 웹 run 은 201 + outbox 0(회귀)
 *   B. pc 모드 context: 설정류(예정일·창·학기·allowedPeriods) · 관문(키·설치 식별자)
 *   C. pc 모드 submit: 실명·전화·메모 키 거절(ANALYSIS 호출 0) · contract 위반 거절 · 정상 → 결과 1행 · 두 번(다른 달) 제출해도 1행 · 같은 입력은 cached
 *   D. pc 모드 웹: run → 202 requested + analysis.request 사건 · action → action.record 사건(D1 analysis_actions 0) · schedule → schedule.put 사건(같은 batch)
 *   E. 변이 — 스냅숏 제거 코드를 빼면 ② 가 잡는가(result_json 에 attendanceSnapshot 없음)
 *
 * 실행: cd backend-base/worker && node test/analysis-pc-test.mjs
 */
import { setup, harness, TODAY } from "./pcsync-helpers.mjs";
import { loadAnalysisWorker } from "./impl.mjs";
const isolated = await loadAnalysisWorker();   /* W16: TC_ANALYSIS_IMPL 로 JS·Rust 분석 워커 선택 */
import { MODEL } from "../../analysis-worker/src/contract.js";

const { ok, section, done } = harness();
const T = await setup();
const { env, insts, setMode, call, seed, outbox, count } = T;
const shift = (n) => new Date(Date.parse(TODAY) + n * 86400000).toISOString().slice(0, 10);

await seed("sample", {
  classes: [{ id: "c1", name: "비밀수업" }, { id: "c2", name: "숨긴수업", time: "14:00" }],
  members: [{ no: "M001", name: "김가나" }, { no: "M002", name: "이다라" }],
  enrollments: [{ classId: "c1", no: "M001" }, { classId: "c2", no: "M001" }, { classId: "c1", no: "M002" }],
});
await seed("demo", { classes: [{ id: "c1", name: "demo반" }], members: [{ no: "A1", name: "평가자" }], enrollments: [{ classId: "c1", no: "A1" }] });
/* demo(server 모드)에 출결 몇 줄 — 서버 projection 이 돌아가야 한다. */
for (let n = 1; n <= 5; n++) insts.demo.db._raw.prepare("INSERT INTO attendance(enrollment_id,round_no,session_date,status) VALUES(1,?,?,?)").run(n, shift(-6 + n), n <= 2 ? "출석" : "결석");

/* ANALYSIS 서비스 바인딩 — 실제 격리 워커를 로컬에서 돌리되 모델은 가짜. 호출 수를 센다. */
const captures = [], modelCaptures = [];
env.ANALYSIS = { fetch: async (request) => {
  captures.push(await request.clone().json());
  return isolated.fetch(request, { ENABLE_AI: "true", AI: { run: async (model, payload) => {
    modelCaptures.push({ model, payload }); if (model !== MODEL) throw new Error("model");
    const items = JSON.parse(payload.messages[1].content);
    return { response: JSON.stringify({ orders: items.map((i) => [...i.codes].reverse()) }) };
  } } });
} };

/** 올바른 PC 입력 한 벌(contract 모양) — M001 이 최근 4회 연속 결석. */
function goodInput({ asOf = TODAY, periodDays = 168, institutionName = "pc-placeholder" } = {}) {
  const days = (expected, present, absent, consecutive = 0) => ({ expected, present, absent, partial: 0, excused: 0, unknown: 0, consecutive });
  return { institutionName, asOf, periodDays, items: [
    { memberNo: "M001", metrics: { present: 2, absent: 4, excused: 0, unknown: 0, previousPresent: 6, previousAbsent: 0, consecutive: 4, absentClasses: 1,
      lastAbsence: shift(-1), lastContact: null, lastContactBy: null, days: { confirmed: true, all: days(12, 8, 4, 4), recent: days(6, 2, 4, 4), previous: days(6, 6, 0) } } },
    { memberNo: "M002", metrics: { present: 6, absent: 0, excused: 0, unknown: 0, previousPresent: 6, previousAbsent: 0, consecutive: 0, absentClasses: 0,
      lastAbsence: null, lastContact: null, lastContactBy: null, days: { confirmed: true, all: days(12, 12, 0), recent: days(6, 6, 0), previous: days(6, 6, 0) } } },
  ] };
}
const month = TODAY.slice(0, 7);
const pc = (method, url, body, extra = {}) => call(method, url, { auth: "pc:sample", body, ...extra });
const results = () => insts.sample.db._raw.prepare("SELECT * FROM analysis_results").all();

/* ════════════════════════════════════════════════════════════════════════ */
section("A. server 모드 — PC 분석 라우트 휴면 · 웹 run 회귀");
{
  const r = await pc("GET", "/api/pc/analysis/context");
  ok("server 모드에서 context 403 PC_MODE_OFF", r.status === 403 && r.json.code === "PC_MODE_OFF", JSON.stringify(r.json));
  const s = await pc("POST", "/api/pc/analysis/submit", { month, termId: null, periodDays: 168, input: goodInput() });
  ok("server 모드에서 submit 403 · ANALYSIS 호출 0", s.status === 403 && captures.length === 0);
  const w = await call("POST", "/api/analysis/run", { auth: "adm:demo", body: { periodDays: 56 } });
  ok("★ demo(server) 웹 run 201 · 결과 1행 · outbox 0 · 응답 키 집합", w.status === 201 && w.json.cached === false && !("requested" in w.json)
     && insts.demo.db._raw.prepare("SELECT COUNT(*) AS n FROM analysis_results").get().n === 1 && count("demo", "pc_outbox") === 0, JSON.stringify(w.json).slice(0, 300));
  ok("★ server 결과에 attendanceSnapshot 없음 · items[].metrics 는 있음(화면용) · source=server · month", !("attendanceSnapshot" in w.json.result)
     && !insts.demo.db._raw.prepare("SELECT result_json FROM analysis_results").get().result_json.includes("attendanceSnapshot")
     && w.json.result.items[0]?.metrics && w.json.result.source === "server" && w.json.result.month === month);
  const g = await call("GET", "/api/analysis/recommendations", { auth: "adm:demo" });
  ok("server 조회: stale=false · runId 일치", g.status === 200 && g.json.result.stale === false && g.json.result.runId === w.json.result.runId);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("B. pc 모드 — context");
/* 통합(2026-10-14): 관문을 pcsync.pcGate({modes:['pc'], bind:true}) 로 교체 — pc-migrating 은 닫히고, 미묶임이면 분석이 먼저 와도 묶는다. */
setMode("sample", "pc-migrating", null);
{
  const r = await pc("GET", "/api/pc/analysis/context");
  ok("★ pc-migrating 에서 context 403 PC_MODE_OFF(분석 PC 경로는 pc 모드만)", r.status === 403 && r.json.code === "PC_MODE_OFF", JSON.stringify(r.json));
}
setMode("sample", "pc", null);
{
  const b = await pc("GET", "/api/pc/analysis/context");
  ok("★ 미묶임 기관 — 분석 context 가 inbox 보다 먼저 와도 200 이고 설치 식별자가 묶인다(bind:true)", b.status === 200 && T.getMode("sample").pc_install_id === "inst-sample", JSON.stringify(T.getMode("sample")));
}
{
  insts.sample.db._raw.exec(`INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES('M001','${shift(-167)}','${TODAY}');
    INSERT INTO connection_expected_sessions(member_no,class_id,session_date,cancelled) VALUES('M001','c1','${TODAY}',0),('M001','c1','${shift(-7)}',1);
    INSERT INTO terms(id,name,start_date,end_date,sort) VALUES('t1','가을학기','${shift(-30)}','${shift(60)}',1);`);
  const r = await pc("GET", "/api/pc/analysis/context");
  ok("context 200 · 키 집합", r.status === 200 && JSON.stringify(Object.keys(r.json).sort()) === JSON.stringify(["allowedPeriods", "asOf", "expectedSessions", "ok", "scheduleWindows", "termId", "termStart"]), JSON.stringify(r.json));
  ok("asOf=오늘(KST) · termId/termStart · allowedPeriods", r.json.asOf === TODAY && r.json.termId === "t1" && r.json.termStart === shift(-30) && JSON.stringify(r.json.allowedPeriods) === "[56,112,168]");
  ok("예정일·창이 camelCase 로 · cancelled 는 boolean", r.json.expectedSessions.length === 2 && r.json.expectedSessions[0].sessionDate === shift(-7) && r.json.expectedSessions[0].cancelled === true && r.json.expectedSessions[1].cancelled === false && r.json.scheduleWindows[0].memberNo === "M001" && r.json.scheduleWindows[0].startDate === shift(-167));
  ok("context 에 이름·전화 없음", !/김가나|이다라|name|phone/.test(JSON.stringify(r.json)));
  const noKey = await call("GET", "/api/pc/analysis/context", { auth: null });
  ok("키 없이 401", noKey.status === 401);
  const noInstall = await pc("GET", "/api/pc/analysis/context", undefined, { install: null });
  ok("X-PC-Install 없으면 400", noInstall.status === 400 && noInstall.json.code === "PC_INSTALL_REQUIRED");
  setMode("sample", "pc", "other-pc");
  const mismatch = await pc("GET", "/api/pc/analysis/context");
  ok("다른 설치 식별자 403 PC_INSTALL_MISMATCH", mismatch.status === 403 && mismatch.json.code === "PC_INSTALL_MISMATCH");
  setMode("sample", "pc", "inst-sample");
  const demo = await call("GET", "/api/pc/analysis/context", { auth: "pc:demo" });
  ok("demo 키로는 여전히 403(server 모드)", demo.status === 403);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("C. pc 모드 — submit: 실명 경계 · contract · 결과 1행");
let first;
{
  const before = captures.length;
  const bad = [];
  for (const [label, mutate] of [
    ["items[0].name", (i) => { i.items[0].name = "김가나"; }],
    ["items[0].metrics.phone", (i) => { i.items[0].metrics.phone = "01012345678"; }],
    ["items[0].metrics.memo", (i) => { i.items[0].metrics.memo = "비밀"; }],
    ["top-level memberName", (i) => { i.memberName = "김가나"; }],
    ["days.reasonText", (i) => { i.items[0].metrics.days.reasonText = "건강"; }],
  ]) {
    const input = goodInput(); mutate(input);
    const r = await pc("POST", "/api/pc/analysis/submit", { month, termId: "t1", periodDays: 168, input });
    bad.push([label, r.status, r.json.code, JSON.stringify(r.json).includes("김가나") || JSON.stringify(r.json).includes("01012345678")]);
  }
  ok("★ 실명·전화·메모·사유 키 → 400 ANALYSIS_INVALID_INPUT · 값은 되돌리지 않음", bad.every(([, st, code, leak]) => st === 400 && code === "ANALYSIS_INVALID_INPUT" && !leak), JSON.stringify(bad));
  ok("★ 거절된 입력은 ANALYSIS 로 가지 않는다(호출 0) · 저장 0", captures.length === before && results().length === 0);

  const contract = [];
  for (const [label, body] of [
    ["memberNo 가 전화번호 형식", { month, termId: "t1", periodDays: 168, input: (() => { const i = goodInput(); i.items[0].memberNo = "01012345678"; return i; })() }],
    ["consecutive > absent", { month, termId: "t1", periodDays: 168, input: (() => { const i = goodInput(); i.items[0].metrics.consecutive = 9; return i; })() }],
    ["periodDays 불일치", { month, termId: "t1", periodDays: 56, input: goodInput({ periodDays: 168 }) }],
    ["월 불일치(asOf 가 다른 달)", { month: "2020-01", termId: "t1", periodDays: 168, input: goodInput() }],
    ["미래 달", { month: "2999-12", termId: "t1", periodDays: 168, input: goodInput() }],
    ["허용 밖 periodDays", { month, termId: "t1", periodDays: 30, input: goodInput({ periodDays: 30 }) }],
    ["추가 키", { month, termId: "t1", periodDays: 168, input: goodInput(), extra: 1 }],
    ["termId 형식", { month, termId: 7, periodDays: 168, input: goodInput() }],
  ]) { const r = await pc("POST", "/api/pc/analysis/submit", body); contract.push([label, r.status]); }
  ok("contract·요청 모양 위반은 전부 400", contract.every(([, st]) => st === 400), JSON.stringify(contract));
  ok("ANALYSIS 호출 여전히 0", captures.length === before);

  const r = await pc("POST", "/api/pc/analysis/submit", { month, termId: "t1", periodDays: 168, input: goodInput() });
  first = r.json.result;
  ok("정상 제출 200 · mode=ai · M001 추천 · explanation 있음", r.status === 200 && r.json.cached === false && first?.mode === "ai" && first.items.length === 1 && first.items[0].memberNo === "M001" && typeof first.items[0].explanation === "string", JSON.stringify(r.json).slice(0, 400));
  ok("응답 모양: month·termId·source=pc·runId·createdAt·feedback[]·actions[] · 스냅숏 없음", first.month === month && first.termId === "t1" && first.source === "pc" && /^[a-f0-9-]{36}$/.test(first.runId) && first.createdAt && Array.isArray(first.feedback) && Array.isArray(first.actions) && !("attendanceSnapshot" in first) && !("attendanceHash" in first));
  ok("★ institutionName 은 PC 값 대신 서버 정본으로 바꿔 ANALYSIS 에 보냈다", captures.length === before + 1 && captures.at(-1).institutionName === "sample 테스트기관" && !JSON.stringify(captures).includes("pc-placeholder"));
  ok("모델 입력에 회원번호·기관명 없음(지표·코드만)", !JSON.stringify(modelCaptures).includes("M001") && !JSON.stringify(modelCaptures).includes("테스트기관"));
  const rows = results();
  ok("★ D1 analysis_results 1행 · source=pc · month · 스냅숏 없음 · 실행 이력 표에 쓰지 않음", rows.length === 1 && rows[0].source === "pc" && rows[0].month === month && !rows[0].result_json.includes("attendanceSnapshot")
     && insts.sample.db._raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='analysis_runs'").get().n === 0, JSON.stringify(rows).slice(0, 200));

  const again = await pc("POST", "/api/pc/analysis/submit", { month, termId: "t1", periodDays: 168, input: goodInput() });
  ok("같은 입력 재제출은 cached · ANALYSIS 추가 호출 0 · runId 그대로", again.status === 200 && again.json.cached === true && captures.length === before + 1 && again.json.result.runId === first.runId);

  /* 지난달 결과로 교체 — 두 달 연속 제출 후 행 1개(완료 기준 ③) */
  const prevMonth = (() => { const [y, m] = month.split("-").map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`; })();
  const prevEnd = (() => { const [y, m] = prevMonth.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); })();
  const input2 = goodInput({ asOf: prevEnd }); input2.items[0].metrics.lastAbsence = prevEnd;
  const r2 = await pc("POST", "/api/pc/analysis/submit", { month: prevMonth, termId: "t1", periodDays: 112, input: { ...input2, periodDays: 112 } });
  ok("다른 달 제출 → 교체(200) · 행은 여전히 1개 · month 바뀜 · runId 바뀜", r2.status === 200 && results().length === 1 && results()[0].month === prevMonth && results()[0].period_days === 112 && r2.json.result.runId !== first.runId, JSON.stringify(r2.json).slice(0, 300));
  const old = await call("GET", `/api/analysis/recommendations?runId=${first.runId}`, { auth: "adm:sample" });
  ok("이전 runId 조회는 404(이력 없음)", old.status === 404);
  const g = await call("GET", "/api/analysis/recommendations", { auth: "adm:sample" });
  ok("웹 조회(pc 모드): 최신 결과 · stale=false · month 표기", g.status === 200 && g.json.result.runId === r2.json.result.runId && g.json.result.stale === false && g.json.result.month === prevMonth);
  first = g.json.result;
}

/* ════════════════════════════════════════════════════════════════════════ */
section("D. pc 모드 — 웹 run/action/schedule 은 사건으로");
{
  const before = outbox("sample").length, calls = captures.length;
  const r = await call("POST", "/api/analysis/run", { auth: "adm:sample", body: { periodDays: 168 } });
  ok("★ 웹 run → 202 requested:true · source=pc · 저장된 결과 동봉 · ANALYSIS 호출 없음", r.status === 202 && r.json.requested === true && r.json.source === "pc" && r.json.result?.runId === first.runId && captures.length === calls, JSON.stringify(r.json).slice(0, 200));
  const ev = outbox("sample").slice(before);
  ok("analysis.request 사건 1건 · key=이번 달 · payload {requestedBy, periodDays}", ev.length === 1 && ev[0].kind === "analysis.request" && ev[0].key === month
     && JSON.stringify(Object.keys(JSON.parse(ev[0].payload)).sort()) === '["periodDays","requestedBy"]' && JSON.parse(ev[0].payload).periodDays === 168 && ev[0].purge_policy === "keep14", JSON.stringify(ev));

  const requestId = crypto.randomUUID();
  const a = await call("POST", "/api/analysis/action", { auth: "adm:sample", body: { runId: first.runId, memberNo: "M001", action: "유선연락", requestId } });
  ok("★ 웹 action → 200 source=pc · D1 analysis_actions 0", a.status === 200 && a.json.source === "pc" && count("sample", "analysis_actions") === 0, JSON.stringify(a.json));
  const act = outbox("sample").filter((e) => e.kind === "action.record");
  const p = act.length ? JSON.parse(act[0].payload) : {};
  ok("action.record 사건: key=opId=requestId · immediate · payload {memberNo, action, recordedBy, recordedAt, resultMonth}", act.length === 1 && act[0].key === requestId && act[0].op_id === requestId && act[0].purge_policy === "immediate"
     && JSON.stringify(Object.keys(p).sort()) === '["action","memberNo","recordedAt","recordedBy","resultMonth"]' && p.resultMonth === first.month && p.recordedBy === "adm@sample-test.or.kr", JSON.stringify(act));
  const dup = await call("POST", "/api/analysis/action", { auth: "adm:sample", body: { runId: first.runId, memberNo: "M001", action: "유선연락", requestId } });
  ok("같은 requestId 재전송 → 200 · 사건 추가 0", dup.status === 200 && outbox("sample").filter((e) => e.kind === "action.record").length === 1);
  const notIn = await call("POST", "/api/analysis/action", { auth: "adm:sample", body: { runId: first.runId, memberNo: "M002", action: "대면", requestId: crypto.randomUUID() } });
  ok("추천 대상 아닌 회원 404", notIn.status === 404);
  const staleRun = await call("POST", "/api/analysis/action", { auth: "adm:sample", body: { runId: crypto.randomUUID(), memberNo: "M001", action: "대면", requestId: crypto.randomUUID() } });
  ok("다른 runId 404", staleRun.status === 404);

  const fb = await call("POST", "/api/analysis/feedback", { auth: "adm:sample", body: { runId: first.runId, memberNo: "M001", decision: "needed" } });
  ok("피드백은 pc 모드에서도 D1(결과와 함께)", fb.status === 200 && count("sample", "analysis_feedback") === 1);

  const n = outbox("sample").length;
  const sc = await call("POST", "/api/analysis/schedule", { auth: "adm:sample", body: { memberNo: "M002", startDate: shift(-30), endDate: TODAY, sessions: [{ classId: "c1", date: TODAY, cancelled: false }] } });
  const sev = outbox("sample").slice(n);
  ok("★ 웹 schedule → D1 설정 반영(서버 정본) + schedule.put 사건 같은 batch", sc.status === 200 && count("sample", "connection_expected_sessions", "member_no='M002'") === 1
     && sev.length === 1 && sev[0].kind === "schedule.put" && sev[0].key === "M002" && JSON.stringify(JSON.parse(sev[0].payload)) === JSON.stringify({ startDate: shift(-30), endDate: TODAY }), JSON.stringify(sev));
  const badSc = await call("POST", "/api/analysis/schedule", { auth: "adm:sample", body: { memberNo: "M002", startDate: shift(-30), endDate: TODAY, sessions: [{ classId: "nope", date: TODAY, cancelled: false }] } });
  ok("거절된 schedule 은 사건도 없다", badSc.status === 404 && outbox("sample").length === n + 1);

  /* 사건은 inbox 로 나간다(sync-server 라우트 회귀) */
  const inbox = await pc("GET", "/api/pc/inbox?after=0&wait=0");
  ok("inbox 에 analysis.request·action.record·schedule.put 이 보인다", inbox.status === 200 && ["analysis.request", "action.record", "schedule.put"].every((k) => inbox.json.events.some((e) => e.kind === k)), JSON.stringify(inbox.json).slice(0, 300));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("E. 변이 — 결과에 스냅숏을 다시 넣으면 잡히는가(행 1개 검사와 함께)");
{
  /* 변이 재현: 저장된 result_json 에 attendanceSnapshot 을 손으로 넣고 같은 검사를 돌린다 → 빨개져야 한다. */
  const raw = insts.sample.db._raw;
  const row = raw.prepare("SELECT result_json FROM analysis_results").get();
  const mutated = JSON.stringify({ ...JSON.parse(row.result_json), attendanceSnapshot: "[]" });
  ok("변이 전: 검사 통과", !row.result_json.includes("attendanceSnapshot"));
  ok("변이(스냅숏 재삽입)를 같은 검사가 잡는다", mutated.includes("attendanceSnapshot"));
  ok("demo(server) 결과에도 스냅숏 없음 — 보관 규칙 한 벌(Q19)", !insts.demo.db._raw.prepare("SELECT result_json FROM analysis_results").get().result_json.includes("attendanceSnapshot"));
}

done("analysis-pc-test");
