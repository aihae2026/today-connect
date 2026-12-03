/*
 * 출결 저장 계약(C1·C2) 검증 — 2026-09-03 신설
 *
 * 왜 생겼나 — 1차 검증자가 이렇게 적었다:
 *   "회귀 도구가 이번 변경의 핵심을 안 본다. 308 통과는 '안 깨졌다' 는 증거일 뿐,
 *    verify-attendance-save.mjs 는 localStorage 만 보고 roundNo·sessionDate 문자열이 0건이다."
 * 실제로 1차의 blocker(제출 경로가 sessionDate 에 날짜 **배열**을 실어 보내 늘 403)는
 * 기존 도구 4개가 전부 초록인 채로 배포 직전까지 갔다. 이 도구는 그 구멍만 막는다.
 *
 * 지키려는 것:
 *  §1 정적 — 정본 인라인 스크립트를 **주석·문자열을 걷어낸 뒤** 본다(lib/source.mjs).
 *    1) roundNo 를 만드는 실행 코드가 파일 전체에 한 곳(putAttendance)뿐인가
 *    2) 회차 계산식(기준일 2026-01-01 · 86400000/7)이 정본 roundNoOf() 한 곳뿐인가 —
 *       워커·에이전트에 두 벌째가 없는가 (읽기만 한다)
 *    3) 세 저장 경로(셀 클릭·일괄 제출·폴더 동기화)가 전부 putAttendance() 를 지나고,
 *       그 안에서 회차·날짜를 따로 만들지 않는가
 *  §2 동적 — jsdom 으로 정본을 띄우고 fetch 를 가로채 **실제로 나가는 PUT 본문**을 본다.
 *    4) roundNoOf() 가 계약 식과 같은 값을 주는가 (경계값 포함)
 *    5) 미래 날짜 열이 만들어지지 않는가 · 범위 밖 열은 저장을 거부하는가
 *    6) sessionDate 가 언제나 "YYYY-MM-DD" **단일 문자열**인가 (배열이면 잡는다)
 *    7) 빈 상태("", null, 없음)가 걸러지지 않고 status:"" 로 **전송**되는가 (C2)
 *    8) 세 경로가 같은 수업·같은 열에 대해 **같은 (roundNo, sessionDate)** 를 보내는가 —
 *       1차 사고(제출 cur+1 ↔ 셀 colIdx 가 같은 날짜를 두 행으로 갈랐다)의 직접 재현
 *
 * 응답 필드 계약(워커 ↔ 정본)은 verify-worker-contract.mjs 가 본다. 여기서는 요청 쪽만.
 *
 * 실행: cd backend-base && node tools/verify-attendance-contract.mjs
 *   고의로 망가뜨린 사본을 검사하려면: --canon=<html 경로> --worker=<attendance.js 경로>
 *   (검사가 정말 결함을 잡는지 확인할 때만 쓴다. 기본은 정본·워커 소스다.)
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { loadAppDom, click, tick, CANON, ROOT, rel } from "./lib/load-app.mjs";
import { inlineScriptOf, stripCommentsAndStrings, findAll, bodyRangeOf } from "./lib/source.mjs";

const argOf = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? path.resolve(hit.slice(name.length + 3)) : null;
};
const HTML = argOf("canon") || CANON;
const WORKER = argOf("worker") || path.join(ROOT, "backend-base/worker/src/attendance.js");
const AGENT_SRC = path.join(ROOT, "agent/src");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const lines = (hits) => hits.map((h) => h.line).join(", ");

/* 계약의 기준 구현 — 도구 안에만 있다. 정본이 이것과 같은 값을 주는지 볼 뿐이고,
   워커·에이전트가 이것을 가져다 쓰면 그 순간 "두 벌째" 가 된다. */
const refRoundNo = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;
};
const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

console.log(`대상: ${rel(HTML)} · ${rel(WORKER)}`);

/* ═══ §1 정적 ═══════════════════════════════════════════════════════════════ */
const raw = inlineScriptOf(HTML);                 /* 스크립트 밖은 공백 · 길이 보존 */
const code = stripCommentsAndStrings(raw);        /* 주석·문자열도 공백 · 길이 보존 */
/* 걷어낸 결과가 원본의 절반도 안 남으면 걷어내기 자체가 깨진 것이다(정규식 오판 등).
   그 위에서 "0건" 을 세면 검사가 통과처럼 보이므로 먼저 막는다. */
const kept = code.replace(/\s/g, "").length, total = raw.replace(/\s/g, "").length;
ok(`주석·문자열 걷어내기가 정상 (실행 코드 ${Math.round(kept / total * 100)}% 남음)`, kept > total * 0.35,
  `${kept}/${total}`);

const FN = {
  putAttendance: "async function putAttendance(",
  roundNoOf: "function roundNoOf(",
  cell: "async function saveAttendanceToServer(",
  submit: "async function submitAttendance(",
  folder: "async function fsApplyPlan(",
};
const range = {};
for (const [k, header] of Object.entries(FN)) range[k] = bodyRangeOf(code, header);
const inRange = (r, idx) => !!r && idx >= r.start && idx < r.end;

section("1. roundNo 를 만드는 실행 코드는 한 곳뿐이다 (C1)");
ok("putAttendance() · roundNoOf() 함수가 정본에 있다", !!range.putAttendance && !!range.roundNoOf);
/* 본문에 실어 보내는 자리(roundNo:) 와 변수에 넣는 자리(roundNo =) 를 모두 센다.
   `roundNo ==` 비교는 만드는 것이 아니라 뺀다. */
const roundNoMakers = [
  ...findAll(code, /\broundNo\s*:/),
  ...findAll(code, /\broundNo\s*=(?!=)/),
];
ok(`roundNo 를 만드는 자리가 정본 전체에 정확히 1곳 (${lines(roundNoMakers) || "없음"}줄)`,
  roundNoMakers.length === 1, `${roundNoMakers.length}곳`);
ok("그 1곳이 putAttendance() 안이다", roundNoMakers.length === 1 && inRange(range.putAttendance, roundNoMakers[0].index));
const roundNoValue = roundNoMakers.length === 1 ? code.slice(roundNoMakers[0].index, roundNoMakers[0].index + 60) : "";
ok("그 값은 roundNoOf(sessionDate) 다 — 열 번호(colIdx·cur+1)가 아니다",
  /^roundNo\s*:\s*roundNoOf\(\s*sessionDate\s*\)/.test(roundNoValue), roundNoValue.trim().slice(0, 50));

section("2. 회차 계산식은 정본 roundNoOf() 한 곳뿐이다 — 워커·에이전트에 두 벌째가 없다");
const EPOCH_RE = /Date\.UTC\(\s*2026\s*,\s*0\s*,\s*1\s*\)/;
const WEEK_RE = /86400000\s*\/\s*7/;
const epochHits = findAll(code, EPOCH_RE), weekHits = findAll(code, WEEK_RE);
ok(`기준일 Date.UTC(2026,0,1) 이 정본에 1곳 (${lines(epochHits) || "없음"}줄)`, epochHits.length === 1, `${epochHits.length}곳`);
ok(`주 단위 나눗셈(86400000/7) 이 정본에 1곳 (${lines(weekHits) || "없음"}줄)`, weekHits.length === 1, `${weekHits.length}곳`);
ok("그 나눗셈이 roundNoOf() 안이다", weekHits.length === 1 && inRange(range.roundNoOf, weekHits[0].index));
/* 기준일은 상수(ROUND_EPOCH_UTC)로 두어도, 식에 바로 써도 좋다 — 다만 roundNoOf() 가 그 둘 중
   하나를 실제로 참조해야 한다(참조가 없으면 다른 기준으로 세고 있다는 뜻이다). */
const rnBody = range.roundNoOf ? code.slice(range.roundNoOf.start, range.roundNoOf.end) : "";
ok("roundNoOf() 가 그 기준일을 쓴다", /ROUND_EPOCH_UTC|Date\.UTC\(\s*2026\s*,\s*0\s*,\s*1\s*\)/.test(rnBody));

/* 워커는 화면이 보낸 roundNo 를 **다시 계산하지 않는다** — 계산 지점이 둘이면 언젠가 어긋난다.
   attendance.js 주석에 계산식이 인용되어 있어 반드시 주석을 걷어낸 뒤 센다. */
const workerRaw = readFileSync(WORKER, "utf8");
const workerCode = stripCommentsAndStrings(workerRaw);
ok("워커(attendance.js) 실행 코드에 기준일·주 나눗셈이 없다 (주석 인용은 제외)",
  findAll(workerCode, EPOCH_RE).length === 0 && findAll(workerCode, WEEK_RE).length === 0 && !/roundNoOf\s*\(/.test(workerCode),
  `기준일 ${findAll(workerCode, EPOCH_RE).length}곳 · 나눗셈 ${findAll(workerCode, WEEK_RE).length}곳`);
ok("워커는 body.roundNo 를 받아 쓰기만 한다", /body\.roundNo/.test(workerCode));

/* 에이전트는 서버 export 를 읽는 쪽이라 roundNo 필드를 **읽을** 수는 있어도 계산해선 안 된다. */
if (existsSync(AGENT_SRC)) {
  const agentHits = [];
  for (const f of readdirSync(AGENT_SRC).filter((n) => n.endsWith(".mjs") || n.endsWith(".js"))) {
    const c = stripCommentsAndStrings(readFileSync(path.join(AGENT_SRC, f), "utf8"));
    for (const h of [...findAll(c, EPOCH_RE), ...findAll(c, WEEK_RE), ...findAll(c, /roundNoOf\s*\(/)]) {
      agentHits.push(`${f}:${h.line}`);
    }
  }
  ok("에이전트(agent/src) 실행 코드에 회차 계산식이 없다", agentHits.length === 0, agentHits.join(", "));
} else {
  console.log("  … agent/src 가 없어 에이전트 검사는 건너뜀");
}

section("3. 세 저장 경로가 전부 putAttendance() 를 지난다 — 그 안에서 회차·날짜를 따로 만들지 않는다");
const CALL_RE = /\bputAttendance\s*\(/;
const callSites = findAll(code, CALL_RE).filter((h) => !inRange(range.putAttendance, h.index) || h.index !== range.putAttendance.start)
  .filter((h) => !/function\s*$/.test(code.slice(Math.max(0, h.index - 12), h.index)));
ok(`putAttendance() 호출이 3곳 이상 (${lines(callSites)}줄)`, callSites.length >= 3, `${callSites.length}곳`);
for (const [k, label] of [["cell", "셀 클릭 saveAttendanceToServer()"], ["submit", "일괄 제출 submitAttendance()"], ["folder", "폴더 동기화 fsApplyPlan()"]]) {
  const r = range[k];
  const body = r ? code.slice(r.start, r.end) : "";
  ok(`${label} 가 putAttendance() 를 부른다`, !!r && CALL_RE.test(body), r ? "" : "함수 없음");
  /* 1차 blocker 의 정확한 모양 — 제출 경로가 roundNo: c.cur+1 과 sessionDate: classDatesISO(...) 를
     스스로 만들었다. 그 낱말들이 세 함수 본문에 다시 나타나면 같은 사고다. */
  const own = [
    ...findAll(body, /\broundNo\s*[:=](?!=)/),
    ...findAll(body, /\bsessionDate\s*[:=](?!=)/),
    ...findAll(body, /\bclassDatesISO\s*\(/),
    ...findAll(body, /\broundNoOf\s*\(/),
  ];
  ok(`${label} 안에서 roundNo·sessionDate·classDatesISO 를 직접 만들지 않는다`, !!r && own.length === 0,
    own.map((h) => h.text.trim()).join(", "));
}
/* 서버로 가는 문은 하나다 — "/api/attendance" PUT 문자열은 putAttendance() 밖에 있으면 안 된다.
   문자열은 걷어낸 코드에서 비워지므로 원본(raw)에서 찾고, 위치는 걷어낸 코드의 범위로 판정한다
   (두 문자열은 길이가 같아 index 가 그대로 통한다). 주석 속 인용은 뺀다 — 문자열 자체도
   걷어낸 코드에서 공백이라 그 글자만 보면 구분이 안 되고, **그 줄 전체**가 공백이면 주석이다
   (진짜 호출이면 같은 줄에 `api(` 가 남아 있다). */
const lineIsBlank = (idx) => {
  const a = code.lastIndexOf("\n", idx) + 1, b = code.indexOf("\n", idx);
  return code.slice(a, b < 0 ? code.length : b).trim() === "";
};
const apiHits = findAll(raw, /["'`]\/api\/attendance["'`]/).filter((h) => !lineIsBlank(h.index));
ok(`"/api/attendance" 호출이 정본에 1곳이고 putAttendance() 안이다 (${lines(apiHits) || "없음"}줄)`,
  apiHits.length === 1 && inRange(range.putAttendance, apiHits[0].index), `${apiHits.length}곳`);
const putBody = range.putAttendance ? code.slice(range.putAttendance.start, range.putAttendance.end) : "";
ok("putAttendance() 는 sessionDate 를 sessionDateOf(cls, colIdx) 한 번으로 만든다",
  /const\s+sessionDate\s*=\s*sessionDateOf\(\s*cls\s*,\s*colIdx\s*\)/.test(putBody));
ok("putAttendance() 는 status 를 걸러내지 않는다 — 빈 값은 \"\" 로 보낸다 (C2)",
  /status\s*:\s*r\.status\s*\|\|\s*/.test(putBody) && !/\.filter\s*\(/.test(putBody));

/* ═══ §2 동적 ═══════════════════════════════════════════════════════════════ */
section("4. roundNoOf() 는 계약 식과 같다 (기준일 2026-01-01 · 7일마다 +1)");
const dom = loadAppDom({ file: HTML, storage: null, url: "http://localhost/" });
const w = dom.window;
const sent = [];
/* 네트워크는 없다 — 나가는 요청을 전부 붙잡아 두고, 워커의 성공 응답 모양으로 답한다.
   정본의 api() 는 j.ok 만 보고 예외를 던지므로 이 모양이면 저장 경로가 끝까지 흐른다. */
w.fetch = async (url, init = {}) => {
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch { body = "(JSON 아님) " + String(init.body).slice(0, 80); }
  sent.push({ url: String(url), method: init.method || "GET", body });
  return { ok: true, status: 200, json: async () => ({ ok: true, saved: [], deleted: [], skipped: [], skippedMemberNos: [], smsQueued: false }) };
};
await tick();
const G = (expr) => w.eval(expr);
const attPuts = () => sent.filter((s) => s.method === "PUT" && /\/api\/attendance(\?|$)/.test(s.url));

ok("정본이 roundNoOf·sessionDateOf·putAttendance·classDatesISO 를 전역에 노출한다",
  ["roundNoOf", "sessionDateOf", "putAttendance", "classDatesISO", "todayKstISO", "saveAttendanceToServer", "submitAttendance", "fsApplyPlan"]
    .every((n) => typeof w[n] === "function"));
const vectors = [
  ["2026-01-01", 1], ["2026-01-07", 1], ["2026-01-08", 2], ["2026-01-14", 2], ["2026-01-15", 3],
  ["2026-08-28", 35], ["2026-09-03", 36], ["2026-09-04", 36], ["2026-12-31", 53], ["2027-01-01", 53],
];
for (const [d, expect] of vectors) {
  ok(`roundNoOf("${d}") = ${expect}`, w.roundNoOf(d) === expect && refRoundNo(d) === expect, `실제 ${w.roundNoOf(d)}`);
}
ok("기준일 전(2025-12-31)은 0 — 음수·소수가 새지 않는다", w.roundNoOf("2025-12-31") === 0, String(w.roundNoOf("2025-12-31")));
ok("날짜 형식이 아니면 0 (\"\" · undefined · \"9/3(목)\")",
  w.roundNoOf("") === 0 && w.roundNoOf(undefined) === 0 && w.roundNoOf("9/3(목)") === 0);
/* 같은 요일 7일 간격이면 언제나 정확히 +1 — 두 해 분량을 훑는다. 이것이 "회차마다 유일" 의 근거다. */
let stepOk = true;
for (let i = 0; i < 104; i++) {
  const a = new Date(Date.UTC(2026, 0, 2 + i * 7)), b = new Date(Date.UTC(2026, 0, 9 + i * 7));
  if (w.roundNoOf(a.toISOString().slice(0, 10)) + 1 !== w.roundNoOf(b.toISOString().slice(0, 10))) stepOk = false;
}
ok("같은 요일 7일 뒤는 언제나 정확히 +1 (2026~2027 전 구간)", stepOk);

section("5. 미래 날짜 열은 만들어지지 않는다 · 범위 밖 열은 저장을 거부한다");
const SHEET_COLS = G("SHEET_COLS"), CUR_COL = G("CUR_COL");
const todayKst = w.todayKstISO();
const appToday = localISO(G("_today"));
ok(`SHEET_COLS(${SHEET_COLS}) 와 CUR_COL(${CUR_COL}) — 마지막 열이 '오늘 또는 그 이전' 이다`, CUR_COL === SHEET_COLS - 1);
const WD = ["일", "월", "화", "수", "목", "금", "토"];
let futureBad = [], shapeBad = [];
for (const day of WD) {
  const iso = w.classDatesISO(day);
  if (iso.length !== SHEET_COLS || !iso.every((s) => typeof s === "string" && ISO_RE.test(s))) shapeBad.push(day);
  if (iso.some((s) => s > todayKst)) futureBad.push(`${day}:${iso.filter((s) => s > todayKst).join("/")}`);
  for (let i = 1; i < iso.length; i++) {
    if ((Date.parse(iso[i]) - Date.parse(iso[i - 1])) !== 7 * 86400000) shapeBad.push(`${day}(간격)`);
  }
  const last = new Date(iso[iso.length - 1] + "T00:00:00");
  if (WD[last.getDay()] !== day) shapeBad.push(`${day}(요일)`);
  if ((Date.parse(appToday) - Date.parse(iso[iso.length - 1])) / 86400000 > 6) shapeBad.push(`${day}(너무 과거)`);
}
ok(`7개 요일 모두 열이 ${SHEET_COLS}개·ISO 문자열·7일 간격·요일 일치·마지막 열은 최근 7일 안`, shapeBad.length === 0, shapeBad.join(", "));
ok(`7개 요일 모두 오늘(KST ${todayKst}) 을 넘는 열이 없다`, futureBad.length === 0, futureBad.join(", "));
const fri = w.classDatesISO("금");
const CLS = { id: "verify-cls", name: "검증반", day: "금", time: "10:00-11:00", cap: 20, cur: CUR_COL, dates: w.classDates("금"), _iso: fri, rows: [] };
ok(`sessionDateOf(cls, ${SHEET_COLS}) — 범위 밖 열은 "" 다`, w.sessionDateOf(CLS, SHEET_COLS) === "");
{
  sent.length = 0;
  let threw = false;
  try { await w.putAttendance(CLS, SHEET_COLS, [{ memberNo: "1001", status: "출석" }]); } catch { threw = true; }
  ok("범위 밖 열로 putAttendance() 하면 예외를 던지고 아무것도 보내지 않는다", threw && attPuts().length === 0,
    `예외 ${threw} · 전송 ${attPuts().length}건`);
}

section("6·7. putAttendance() 본문 — sessionDate 는 단일 문자열, 빈 상태는 status:\"\" 로 전송된다");
G('SERVER.on = true; SERVER.token = "verify-token";');
const checkBody = (label, body, expectDate) => {
  ok(`${label} 본문의 키가 정확히 {classId, roundNo, sessionDate, rows}`,
    !!body && Object.keys(body).sort().join(",") === "classId,roundNo,rows,sessionDate", body ? Object.keys(body).join(",") : "본문 없음");
  if (!body) return;
  ok(`${label} sessionDate 가 문자열 하나다 — 배열·객체가 아니다 (${JSON.stringify(body.sessionDate)})`,
    typeof body.sessionDate === "string" && ISO_RE.test(body.sessionDate),
    `${Array.isArray(body.sessionDate) ? "배열" : typeof body.sessionDate}`);
  if (expectDate) ok(`${label} sessionDate 가 그 열의 날짜(${expectDate})와 같다`, body.sessionDate === expectDate, String(body.sessionDate));
  ok(`${label} roundNo 가 정수이고 roundNoOf(sessionDate)=${typeof body.sessionDate === "string" ? refRoundNo(body.sessionDate) : "?"} 와 같다`,
    Number.isInteger(body.roundNo) && typeof body.sessionDate === "string" && body.roundNo === refRoundNo(body.sessionDate),
    `roundNo=${JSON.stringify(body.roundNo)}`);
  ok(`${label} rows 의 각 항목이 {memberNo, status} 이고 status 는 문자열이다`,
    Array.isArray(body.rows) && body.rows.length > 0 && body.rows.every((r) => Object.keys(r).sort().join(",") === "memberNo,status" && typeof r.status === "string"));
};

sent.length = 0;
await w.putAttendance(CLS, CUR_COL, [
  { memberNo: "1001", status: "출석" }, { memberNo: "1002", status: "" }, { memberNo: "1003", status: null }, { memberNo: "1004" },
]);
ok("putAttendance() 1회 → /api/attendance PUT 정확히 1건", attPuts().length === 1, `${attPuts().length}건`);
const direct = attPuts()[0]?.body;
checkBody("putAttendance()", direct, fri[CUR_COL]);
ok("빈 상태 3행(\"\", null, 없음)이 걸러지지 않고 전부 status:\"\" 로 실렸다 (C2)",
  !!direct && direct.rows.length === 4 && direct.rows.slice(1).every((r) => r.status === ""),
  direct ? JSON.stringify(direct.rows) : "");
ok("classId 가 수업 id 그대로다", !!direct && direct.classId === CLS.id);

section("8. 세 경로가 같은 수업·같은 열에 대해 같은 (roundNo, sessionDate) 를 보낸다");
/* ① 셀 클릭 — 실제 DOM 클릭으로 간다. 관리자로 들어가 첫 수업의 마지막(오늘) 열을 누른다. */
w.enter({ kind: "staff", name: "QA검증", role: "adm" });
await tick();
G('CUR.rows.forEach((r, i) => { if(!r.memberNo) r.memberNo = "V" + (100 + i); }); renderAll();');
const curIso = G("JSON.parse(JSON.stringify(CUR._iso || classDatesISO(CUR.day)))");
const curId = G("CUR.id");
const cell = w.document.querySelector(`.cell[data-i="0"][data-j="${CUR_COL}"]`);
ok("출석부의 오늘 열 셀이 있고 눌리는 상태다", !!cell && !cell.disabled);
sent.length = 0;
if (cell) { click(w, cell); await tick(); }
const fromCell = attPuts()[0]?.body;
ok("셀 클릭 1회 → /api/attendance PUT 정확히 1건", attPuts().length === 1, `${attPuts().length}건`);
checkBody("셀 클릭", fromCell, curIso[CUR_COL]);
ok("셀 클릭 본문은 그 사람 한 행만 담는다", !!fromCell && fromCell.rows.length === 1 && fromCell.rows[0].memberNo === G("CUR.rows[0].memberNo"));
/* 미체크로 돌린 뒤에도 "삭제 요청" 이 나간다 — 예전에는 여기서 return 해 D1 에 결석이 남았다(C2). */
sent.length = 0;
G(`CUR.rows[0].hist[${CUR_COL}] = "결석";`);
await w.saveAttendanceToServer(G("CUR"), 0, CUR_COL, "결석");
G(`CUR.rows[0].hist[${CUR_COL}] = "";`);
sent.length = 0;
await w.saveAttendanceToServer(G("CUR"), 0, CUR_COL, "결석");
const cleared = attPuts()[0]?.body;
ok("셀을 미체크(\"\")로 돌리면 status:\"\" 삭제 요청이 서버로 간다 (C2)",
  attPuts().length === 1 && !!cleared && cleared.rows.length === 1 && cleared.rows[0].status === "",
  cleared ? JSON.stringify(cleared.rows) : `${attPuts().length}건`);

/* ② 일괄 제출 — 같은 CUR 로 submitAttendance(). confirm 은 로더가 true 로 막아 두었다. */
sent.length = 0;
G(`CUR.rows[0].hist[${CUR_COL}] = "출석"; CUR.rows[1].hist[${CUR_COL}] = "";`);
const memberCount = G("CUR.rows.filter(r => r.memberNo).length");
await w.submitAttendance();
await tick();
const fromSubmit = attPuts()[0]?.body;
ok("제출 1회 → /api/attendance PUT 정확히 1건 (회차 전체를 한 번에)", attPuts().length === 1, `${attPuts().length}건`);
checkBody("일괄 제출", fromSubmit, curIso[CUR_COL]);
ok(`제출 본문이 명단 전원 ${memberCount}명을 담고, 미체크도 status:"" 로 함께 간다 (C2)`,
  !!fromSubmit && fromSubmit.rows.length === memberCount && fromSubmit.rows.some((r) => r.status === ""),
  fromSubmit ? `${fromSubmit.rows.length}행 · 빈 상태 ${fromSubmit.rows.filter((r) => r.status === "").length}행` : "");

/* ③ 폴더 동기화 — 워크북의 회차(1부터) 가 열 번호+1 로 들어오고, fsApplyPlan 이 -1 해 putAttendance 로 넘긴다. */
const cls2 = { ...CLS, rows: [{ name: "가", memberNo: "1001", tail: "0001", hist: ["", "", "", "", "", "결석"] }] };
w.__cls2 = cls2;
G("CLASSES = [window.__cls2];");
sent.length = 0;
const plan = {
  clsUpd: [], clsNew: [], clsDel: [], memAdd: [], memRen: [], memDel: [], bad: [],
  att: [{ classId: cls2.id, className: cls2.name, round: CUR_COL + 1, date: cls2.dates[CUR_COL], memberNo: "1001", name: "가", from: "결석", to: "" }],
};
const applied = await w.fsApplyPlan(plan, false);
const fromFolder = attPuts()[0]?.body;
ok("폴더 동기화 반영 → /api/attendance PUT 정확히 1건 (다른 API 는 부르지 않음)",
  attPuts().length === 1 && sent.length === 1 && applied && applied.server === true, `attendance ${attPuts().length}건 · 전체 ${sent.length}건`);
checkBody("폴더 동기화", fromFolder, fri[CUR_COL]);
ok("워크북 회차(열+1) 가 열 번호로 되돌아가 그 열의 날짜로 저장된다 — 회차 번호를 round_no 로 그대로 보내지 않는다",
  !!fromFolder && fromFolder.sessionDate === fri[CUR_COL] && fromFolder.roundNo !== CUR_COL + 1);
ok("폴더에서 빈칸으로 바뀐 출결도 status:\"\" 삭제 요청으로 간다 (C2)",
  !!fromFolder && fromFolder.rows.length === 1 && fromFolder.rows[0].status === "");

/* 세 경로 교차 — 같은 수업·같은 열이면 (roundNo, sessionDate) 가 완전히 같아야 한다.
   셀 클릭·제출은 CUR(첫 수업), 폴더 동기화·직접 호출은 검증반(금)으로 갔으므로 짝을 맞춰 비교한다. */
const same = (a, b) => !!a && !!b && a.roundNo === b.roundNo && a.sessionDate === b.sessionDate;
ok("셀 클릭 ↔ 일괄 제출 — 같은 수업·같은 열의 (roundNo, sessionDate) 가 같다 (1차 사고 재현 지점)",
  same(fromCell, fromSubmit), `${JSON.stringify(fromCell && [fromCell.roundNo, fromCell.sessionDate])} vs ${JSON.stringify(fromSubmit && [fromSubmit.roundNo, fromSubmit.sessionDate])}`);
ok("폴더 동기화 ↔ putAttendance 직접 호출 — 같은 수업·같은 열의 (roundNo, sessionDate) 가 같다",
  same(fromFolder, direct), `${JSON.stringify(fromFolder && [fromFolder.roundNo, fromFolder.sessionDate])} vs ${JSON.stringify(direct && [direct.roundNo, direct.sessionDate])}`);
/* 회차는 수업이 아니라 **날짜**만의 함수다 — 다른 수업이라도 같은 날짜면 같은 회차여야 한다.
   (수업별 "n번째 시간" 으로 세기 시작하면 여기서 갈린다.) */
sent.length = 0;
await w.putAttendance({ ...CLS, id: "other-cls", day: G("CUR.day"), _iso: curIso }, CUR_COL, [{ memberNo: "1001", status: "출석" }]);
const otherCls = attPuts()[0]?.body;
ok("다른 수업이라도 같은 날짜면 같은 roundNo 다 — 회차는 수업이 아니라 날짜만의 함수다",
  same(otherCls, fromCell), `${JSON.stringify(otherCls && [otherCls.roundNo, otherCls.sessionDate])} vs ${JSON.stringify(fromCell && [fromCell.roundNo, fromCell.sessionDate])}`);

dom.window.close();
console.log(`\n${fail === 0 ? "전체 통과" : `${fail}건 실패`} — ${pass} 통과 · ${fail} 실패`);
process.exit(fail === 0 ? 0 : 1);
