/*
 * W16 차등 비교 — 같은 입력을 JS 판과 Rust(WASM) 판에 넣고 결과가 같은지 본다(JS 판이 기준).
 *
 * 정본 deploy/index.html 을 jsdom 창 두 개에 띄운다 — 하나는 그대로(JS 판), 하나는 deploy/wasm/tc-web.js 를 먼저 실어서(Rust 판).
 * 두 창에 deploy/tc-xlsx.js 도 같은 방식으로 싣는다. 그런 다음 index.html·tc-xlsx.js 의 같은 이름 함수를
 * 고정 사례 + 시드 고정 무작위 입력(짝 없는 서로게이트·전각 공백·$& 치환·숫자 표기 등 경계 포함)으로 불러 JSON 으로 견준다.
 * TC_IMPL 과 상관없이 늘 두 판을 다 띄운다(이 파일 자체가 비교라서).
 *
 * 실행: node test/front-web-rust-diff-test.mjs
 */
import fs from "node:fs";
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";

const WASM_SRC = fs.readFileSync(new URL("../deploy/wasm/tc-web.js", import.meta.url), "utf8");
const XLSX_SRC = fs.readFileSync(new URL("../deploy/tc-xlsx.js", import.meta.url), "utf8");
const FIXED = Date.UTC(2026, 9, 14, 3, 21, 7);   /* 2026-10-14 12:21:07 KST */
const open = (rust) => loadAppDom({ url: "https://example.test/", beforeParse(w) {
  w.Blob = globalThis.Blob;
  if (rust) w.eval(WASM_SRC);
  w.eval(XLSX_SRC);
  w.Date.now = () => FIXED;
} });
const J = open(false).window, R = open(true).window;

let pass = 0, fail = 0;
const ok = (c, m, d = "") => { if (c) pass++; else { fail++; console.log("  ✗ " + m + (d ? "  → " + d : "")); } };
const ser = (v) => JSON.stringify(v, (k, x) => (typeof x === "number" && !Number.isFinite(x) ? "§" + String(x) : x === undefined ? "§undef" :
  (x && typeof x === "object" && Object.prototype.toString.call(x) === "[object Map]") ? { "§map": Array.from(x) } :
  (x && typeof x === "object" && Object.prototype.toString.call(x) === "[object Set]") ? { "§set": Array.from(x) } : x));
const run = (w, f, args) => { try { return { v: ser(w.eval(f).apply(null, args)) }; } catch (e) { return { e: String(e && e.message) }; } };
/* args 를 함수로 주면 판마다 새로 만든다(Set 처럼 호출이 바꾸는 인자 — 두 판이 같은 객체를 나눠 쓰면 비교가 틀어진다). */
function same(f, args, label) {
  const mk = typeof args === "function" ? args : () => args;
  const a = run(J, f, mk()), b = run(R, f, mk());
  args = mk();
  ok(JSON.stringify(a) === JSON.stringify(b), `${f}(${label || ser(args).slice(0, 80)})`, `JS ${JSON.stringify(a).slice(0, 200)} | Rust ${JSON.stringify(b).slice(0, 200)}`);
}

/* 시드 고정 난수 */
let seed = Number(process.env.TC_DIFF_SEED || 20261101);   /* 더 넓게: TC_DIFF_SEED=… TC_DIFF_N=… */
const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const POOL = ["0", "1", "2", "5", "7", "9", "-", "/", ".", ",", " ", "　", " ", "﻿", "\u0085", "\t", "\r", "\n", "=", "+", "@", "'", '"',
  "월", "화", "요일", "매주", "명", "~", ":", "$&", "$'", "$`", "$$", "{이름}", "{수업}", "{날짜}", "\uD800", "\uDC00", "😀", "홍", "A", "x", "<", "&", "*", "?", "|", "\\", "\x01", "82", "010", "070", "02", "1e3", "Infinity"];
const rstr = (n = 1 + Math.floor(rnd() * 8)) => Array.from({ length: n }, () => pick(POOL)).join("");
const rval = () => { const k = rnd(); return k < 0.55 ? rstr() : k < 0.75 ? Math.floor(rnd() * 200000) - 1000 : k < 0.85 ? rnd() * 3 : k < 0.9 ? null : k < 0.95 ? "" : pick([0, -0, 1e21, 0.1 + 0.2, NaN, true]); };
const rdate = () => { const k = rnd(); return k < 0.6 ? `20${20 + Math.floor(rnd() * 10)}-${String(1 + Math.floor(rnd() * 12)).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 31)).padStart(2, "0")}`
  : k < 0.8 ? rstr() : pick(["2026-02-30", "2026-13-01", "0026-01-01", "26-1-1", "2026-1-5", "2026-01-01T00:00", "", null, 20260101, "2024-02-29", "2023-02-29"]); };
const N = Number(process.env.TC_DIFF_N || 300);

console.log("\n▌index.html — 날짜·회차·학사일정");
const CAL = { terms: [{ id: "t1", name: "1학기", start: "2026-03-02", end: "2026-07-17", breaks: [{ name: "중간", start: "2026-04-20", end: "2026-04-24" }] },
  { id: "t2", name: "2학기", start: "2026-09-01", end: "2026-12-18", breaks: [] }, { start: "x", end: "2026-01-01" }],
  classOverrides: { c9: { start: "2026-10-01", end: "2026-10-31", breaks: [{ start: "2026-10-09", end: "2026-10-09" }] }, "7": { start: "", end: "" } } };
for (const w of [J, R]) w.eval(`TERM_CAL = normalizeTermCalendar(${JSON.stringify(CAL)})`);
const CLS = [{ id: "c1", day: "화" }, { id: "c9", day: "금", recurrence: "weekly" }, { day: "x" }, { day: "" }, { recurrence: "daily", day: "월" },
  { recurrence: "biweekly", anchorDate: "2026-09-03", day: "목" }, { recurrence: "biweekly", anchor_date: "2026-10-06" }, { recurrence: "biweekly", anchorDate: "bad" }, { id: 7, day: "수" }];
for (let i = 0; i < N; i++) {
  const d = rdate();
  same("roundNoOf", [d]); same("validScheduleDate", [d]); same("sheetDateLabel", [d]); same("paperDateLabel", [d]);
  const c = pick(CLS);
  same("scheduledOn", [c, d]); same("termAllows", [c, String(d)]); same("termOn", [String(d)]);
  same("inTermBreak", [pick([CAL.terms[0], CAL.classOverrides.c9, {}, { breaks: [{ start: "2026-01-01", end: "2026-12-31" }] }]), String(d)]);
}
for (const c of [...CLS, "월", "토", "x", null, 3]) {
  same("classDatesISO", [c]); same("classDates", [c]); same("recurrenceLabel", [c]);
  same("recentScheduleDates", [typeof c === "object" && c ? c : { day: c }, "2026-10-14"]);
  same("recentScheduleDates", [typeof c === "object" && c ? c : { day: c }, "2026-10-14", 12]);
  same("scheduleDatesBetween", [typeof c === "object" && c ? c : { day: c }, "2026-08-01", "2026-12-31"]);
  same("scheduleDatesBetween", [typeof c === "object" && c ? c : { day: c }, "2026-12-31", "2026-08-01"]);
}
same("todayKstISO", []);
for (const raw of [CAL, null, {}, [], "x", { terms: [{}, null, { id: 0, name: "", start: 5 }], classOverrides: { a: null, b: 1, "2": { breaks: [null, {}] } } }]) {
  same("normalizeTermCalendar", [raw]); same("termCalendarIsEmpty", [raw]);
}

console.log("▌index.html — 표시 문구·전화번호·문자 바이트·권한");
const ISO = ["2026-10-14T03:21:07.000Z", "2026-10-14T03:20:07Z", "2026-10-13T12:00:00Z", "2026-10-01", "2026-10-14T12:21:07", "garbage", "", null, undefined, "2025-01-01T00:00:00+09:00", "2026-10-14T03:51:07Z"];
for (const iso of ISO) { same("agoKo", [iso]); same("hhmmKst", [iso]); same("ymdhmKst", [iso]); }
for (let i = 0; i < N; i++) {
  const s = rval();
  same("smsBytes", [s]); same("fileSafe", [s]); same("printFilePart", [s]); same("phoneCheck", [s]);
  same("absDateKr", [rdate()]);
  const r = { name: rval(), cls: rval(), date: rdate() };
  same("absFill", [rstr(), r]); same("freeFill", [rstr(), r]);
}
for (const p of ["01012345678", "+82 10-1234-5678", "8210123456789", "1012345678", "0212345678", "021234567", "0311234567", "07012345678", "05012345678", "050123456789",
  "12345", "0101234567890123", "8221234567", "82501234567890", "", null, undefined, 1012345678]) same("phoneCheck", [p]);
/* W16 통합 — 변이 검사(070 뒤 자리수 8→7~8)가 잡히지 않아 앞자리별 자리수 경계를 전부 넣는다(뒤 자리 6~9자리 × 앞자리). */
for (const head of ["010", "011", "016", "019", "02", "031", "064", "070", "050", "0505", "080", "+82 10", "8210", "822", "8270", "82505"])
  for (const n of [6, 7, 8, 9]) same("phoneCheck", [head + "1234567890".slice(0, n)]);
for (const plan of [null, {}, { adds: [1, 2], changes: 3, deletes: "4", rosterDrops: [1], webChanged: 0, bad: [1, 2, 3] }, { adds: 1.5, bad: "x", webChanged: true }])
  same("bridgePlanSummary", [plan]);
for (const s of [null, { kind: "dev" }, { kind: "staff", role: "adm" }, { kind: "staff", role: "pm" }, { kind: "staff", role: "mgr" }, { kind: "tch" }, "x"]) same("modeOf", [s]);
for (const st of [401, 403, 500, "401"]) for (const m of ["jwt exp claim failed", "EXP  claim", "세션이 만료되었습니다", "코드를 다시 입력해 주세요", "토큰 검증 실패", "", null]) {
  for (const code of [undefined, "PAST_ROUND", "CLASS_PASS_EXPIRED", "X"]) same("looksExpired", [st, m, code]);
  same("isClassPassExpired", [st, { error: m }]); same("isClassPassExpired", [st, { code: "CLASS_PASS_X" }]); same("isClassPassExpired", [st, null]);
}

console.log("▌tc-xlsx.js — 셀·CSV·되읽기 보조·시트");
for (let i = 0; i < N; i++) {
  const v = rval();
  for (const f of ["csvCell", "xesc", "fsNum", "fsTimeFromSheet", "fsTimeStart", "fsAttDateKey", "colIndex"]) same(f, [v]);
  same("fsSame", [v, rval()]);
  same("safeSheetName", () => [v, new Set(["수업", "시트"])]);
  same("csvUnguard", [rstr() + "\r\n" + rstr()]);
  same("csvUnguard", [pick(['﻿수업ID,수업명,요일,시간,장소,강사,담당,정원', "회원번호,이름,수업ID,수업명", "날짜,회차,수업ID,수업명,회원번호,이름,상태"]) + pick(["\r\n", "\n"]) + Array.from({ length: 4 }, rstr).join(pick([",", "\n", "\r\n"]))]);
}
for (let i = 0; i < 40; i++) {
  const rows = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => Array.from({ length: Math.floor(rnd() * 6) }, rval));
  same("sheetXml", [rows]); same("toCsv", [["a", "b"], rows]);
  same("sheetObjs", [[["수업ID", " 수업명 ", "x"], ...rows], ["수업ID", "수업명", "없음"]]);
}
same("colName", [0]); same("colName", [25]); same("colName", [26]); same("colName", [16383]);


/* ═══ W16 2차 — 업무 로직·HTML 문자열 ═══ */
const both = (code) => { for (const w of [J, R]) w.eval(code); };
const setG = (name, v) => { for (const w of [J, R]) { w.__v = JSON.parse(JSON.stringify(v)); w.eval(`${name} = window.__v`); } };
console.log("▌2차 — 표 붙여넣기·명단·전화 명부");
const HEADS = ["수업명", "프로그램", "요일", "시간", "정원", "장소", "강사", "담당", "수업ID", "회원번호", "이름", "성명", "전화번호", "휴대폰", "대기", "신청", "day", "Cap", " 이 름 ", "x", "�", "수업", "참여자명"];
const CELLS = ["노래교실", "요가 ", "월", "화요일", "수", "x", "10:00~11:00", "20명", "15", "", "000123", "홍길동", "010-1234-5678", "+82 10 1234 5678", "1012345678", "\"따옴\"", "12", "k1", "c-song", " 가상 이름 ", "１"];
const rtable = () => {
  const sep = pick(["\t", ",", "  ", "   ", " "]);
  const cols = 1 + Math.floor(rnd() * 6);
  const head = Array.from({ length: cols }, () => pick(HEADS)).join(sep);
  const lines = Array.from({ length: Math.floor(rnd() * 6) }, () => Array.from({ length: cols + Math.floor(rnd() * 3) - 1 }, () => pick(CELLS)).join(sep));
  return pick(["", "﻿"]) + [head, ...lines, pick(["", "  ", "\r"])].join(pick(["\n", "\r\n"]));
};
for (let i = 0; i < N; i++) {
  const t = rtable();
  for (const f of ["parseTable", "parseRoster", "parsePhones", "safeParse", "safeParseRoster"]) same(f, [t]);
  same("((r) => { const t = splitTable(r); return t.error ? t : { lines: t.lines, head: t.head, cut: t.lines.map(t.cut) }; })", [t], "splitTable+cut");
  const head = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(HEADS).replace(/\s+/g, "").toLowerCase());
  same("matchHeads", [head, J.eval("HEAD_ALIAS")]); same("matchHeads", [head, J.eval("ROSTER_ALIAS")]);
  same("looksLikeRoster", [head]); same("looksLikeClasses", [head]);
  same("memberKey", [pick(["000123", "0", "00", "12a", "", "0012", "١٢"])]);
}
console.log("▌2차 — 명단 묶기·결석자·[오늘의 확인]");
const mkClasses = () => Array.from({ length: 1 + Math.floor(rnd() * 4) }, (_, ci) => ({
  id: pick(["c1", "c2", "c3", "c1"]) + (ci > 2 ? ci : ""), name: pick(["노래교실", "노래 교실", "요가", "스마트폰"]), day: pick(["월", "화", "수"]), cur: pick([5, 3, 0, undefined]),
  _iso: ["", "2026-09-29", "2026-10-06", "2026-10-13", "2026-10-20", "2026-10-27"], dates: ["—", "9/29(화)", "10/6(화)", "10/13(화)", "10/20(화)", "10/27(화)"],
  rows: Array.from({ length: Math.floor(rnd() * 5) }, () => ({ name: pick(["가온", "다정", undefined, "온유"]), memberNo: pick(["000101", "101", "102", "", undefined, "103"]),
    hist: Array.from({ length: 6 }, () => pick(["출석", "결석", "결석", "공결", ""])) })),
}));
const PH = { "000101": "010-1234-5678", "101": "01012345678", "0102": "02-123-4567", "102": "12345", "00103": "1012345678", "103": "070 1234 5678" };
for (let i = 0; i < 60; i++) {
  const cls = mkClasses();
  setG("CLASSES", cls); setG("PHONES", pick([PH, {}, { "101": "01099998888", "0101": "01077776666" }])); both("PHONE_NORM = null");
  setG("AUTO_SENT", { ["2026-10-13|c1|101"]: { at: "x" } });
  setG("V_SPAN", pick([4, 2, 6]));
  const absD = pick(["2026-10-13", "2026-10-27"]);
  for (const w of [J, R]) { const sel = w.document.getElementById("absDate"); sel.innerHTML = `<option>2026-10-13</option><option>2026-10-27</option>`; sel.value = absD; }
  for (const w of [J, R]) { const sel = w.document.getElementById("freeCls"); sel.innerHTML = `<option>c1</option><option>c2</option>`; sel.value = "c" + (1 + (i % 2)); }
  same("absRows", []); same("freeRows", []); same("vAbsences", []); same("vByPerson", () => [J.eval("vAbsences()")]);
  for (const no of ["000101", "101", "0102", "102", " 103 ", "", null, undefined, "999"]) same("phoneFor", [no]);
  const ab = J.eval("absRows()");
  same("absMatchExcluded", [ab, [{ 회원번호: "101", 수업ID: "c1" }, null, { 회원번호: "000101", 날짜: "2026-10-13", 코드: "DUP_IN_REQUEST" }, { 회원번호: "" }]]);
  same("groupRoster", [Array.from({ length: 6 }, () => ({ _row: Math.floor(rnd() * 9), cls: pick(["노래교실", "노래 교실", "요가", "없는수업", ""]), classId: pick(["", "c2", "zz"]), memberNo: pick(["", "101", "102"]), name: pick(["가", "나"]) }))]);
  same("classCommitPayload", [cls.map((c) => ({ ...c, updatedAt: pick(["2026-10-01T00:00:00Z", "", undefined, 5]), recurrence: pick([undefined, "daily"]) }))]);
  const bl = cls.map(({ rows, _iso, dates, cur, ...c }) => ({ ...c, time: pick(["10:00-11:00", "", undefined]), enr: pick([0, 3, undefined]) }));
  same("_buildClassesFromData", () => [bl.map((c) => ({ ...c })),
    (id) => (id === "c1" ? [{ name: "가온", memberNo: "101", phoneTail: "1234", history: [{ sessionDate: "2026-10-13", status: "결석", recordedAt: "t" }, { sessionDate: "2026-11-01", status: "출석" }, { sessionDate: "" , status: "x"}] }, { name: "다정", history: [] }] : null)]);
}
console.log("▌2차 — 문구·설정·시연 명단");
for (let i = 0; i < N; i++) {
  same("smsWhatToDo", [pick(["HTTP 401 x", "SIGNATURE bad", "3023", "발신번호 미등록", "http 404", "ncp:sms", "스팸", "가입자 없음", "TIMEOUT", "Abort", "SENS_KEK", "HTTP 503", "자격이 등록되지 않았습니다", "", null, rstr()])]);
  same("pcMigrateNoteText", [{ copied: pick([[], ["a.xlsx"], ["a", "b"]]), differ: pick([[], ["c.csv"]]) }, pick([null, "", "EACCES", undefined])]);
  same("histOnDate", [pick([null, {}, { histAll: { "2026-10-13": "결석", "2026-10-06": "" } }]), pick(["2026-10-13", "2026-10-06", "x"])]);
  same("normalizeSpacing", [pick([null, undefined, {}, { base: rval(), page: rval(), card: "12", bookmark: " " }, { base: 3.5, page: 99, card: -1, bookmark: "1e1" }])]);
  same("spacingPresetName", [pick([{ base: 8, page: 24, card: 12, bookmark: 8 }, { base: 4, page: 12, card: 8, bookmark: 4 }, { base: 12, page: 32, card: 20, bookmark: 12 }, { base: 8 }])]);
  same("hash", [rval()]);
  same("makeRoster", [{ id: rstr(), enr: Math.floor(rnd() * 12), cur: pick([5, 2, 0, undefined]) }]);
  const wbk = Math.floor(rnd() * 4);
  same("wbIsBlankTemplate", () => [([null, new Map(), new Map([["수업", [["수업ID", "수업명", "요일", "시간", "장소", "강사", "담당", "정원"]]], ["참여자", [["회원번호", "이름", "수업ID", "수업명"]]], ["출결", [["날짜"]]]]),
    new Map([["수업", [["수업ID"], ["k1"]]], ["참여자", []], ["출결", []]])])[wbk]]);
}
console.log("▌2차 — HTML 문자열(esc 바이트 동일)");
both(`SESSION = { kind:"staff", role:"adm", name:"관리자" }; SERVER.on = true; SERVER.token = "t";`);
for (let i = 0; i < N; i++) {
  const v = rval();
  same("esc", [v]); same("esc", [undefined]); same("esc", [{}]); same("esc", [[1, null, "<"]]);
  const key = pick(["c1|101|2026-10-13", "c<1>|'x'|&", ""]);
  both(`IV_OPEN.clear(); IV_PANEL_OPEN.clear(); IV_PICK.clear(); ATT_SAVING.clear(); IV.clear();`);
  if (rnd() < 0.5) both(`IV_OPEN.add(${JSON.stringify(key)}); IV_PICK.set(${JSON.stringify(key)}, new Set(["건강","가족"])); ATT_SAVING.add("iv|" + ${JSON.stringify(key)});`);
  if (rnd() < 0.5) both(`IV_PANEL_OPEN.add(${JSON.stringify(key)}); ivMemoSet(${JSON.stringify(key)}, ${JSON.stringify(rstr())});`);
  const it = { id: pick([7, undefined, "<x>"]), action: pick(["연락함", "대면", "보류", "<b>"]), recordedBy: pick(["kim@yh.or.kr", undefined, "<a>@x"]), recordedAt: pick(["2026-10-13T01:02:03Z", undefined, "bad"]),
    reasons: pick([undefined, [], ["건강", "<x>"]]), _pending: pick([true, false, undefined]), _first: pick([true, false]) };
  if (rnd() < 0.5) both(`IV.set(${JSON.stringify(key)}, [${JSON.stringify(it)}, ${JSON.stringify({ ...it, id: 9, _pending: false })}]);`);
  const mn = pick(["101", "", undefined]), dt = pick(["2026-10-13", "", undefined]);
  same("ivButtons", [key, mn, dt]); same("ivPanel", [key, mn, dt]); same("ivRecLine", [key, it]);
  const row = { nm: pick(["가온", "<b>", undefined]), meta: rstr(), run: pick([true, false]), memberNo: mn, date: dt, classId: "c1" };
  same("ivRow", [row]); same("vGroup", [rval(), pick(["", "참고 <n>", undefined]), [row, row], pick(["", "hot", undefined])]);
  same("tchFoot", [{ 출석: Math.floor(rnd() * 9), 결석: pick([0, 2]), 공결: pick([0, 1, undefined]), 미체크: pick([0, 3, "0"]) }]);
  both(`PERSON_IV.clear();`);
  const pst = pick([null, { loading: true, items: [] }, { error: "<실패>", source: pick(["offline", "pc"]) }, { items: [] }, { items: Array.from({ length: 10 }, (_, k) => ({ sessionDate: "2026-10-0" + (k % 9), action: "대면<", recordedAt: pick(["2026-10-13T01:02:03Z", undefined]), recordedBy: "lee@x" })) }]);
  if (pst) both(`PERSON_IV.set("101", ${JSON.stringify(pst)});`);
  same("personCard", [{ memberNo: "101", cls: [{ id: "c1", name: "노래<교실>", today: pick(["결석", "출석"]), date: pick(["2026-10-13", ""]) }, { id: "c2", name: "요가", today: "결석", date: "2026-10-13" }] }]);
  both(`ME = ${JSON.stringify(pick([null, { institution: { name: "가상<기관>" } }, { institution: {} }]))};`);
  same("pushPreview", [{ name: pick(["노래<교실>", "요가"]), cur: pick([5, 2]), dates: ["a", "b", "c<", "d", "e", undefined], rows: [{ name: "가온<", hist: ["", "", pick(["결석", "출석"]), "", "", ""] }, { name: "다정", hist: ["결석", "결석", "결석", "결석", "결석", "결석"] }] }]);
  same("ssoButtonHtml", [pick(["google", "microsoft", "naver"])]);
  const pc = { id: "c1", day: pick(["화", "x"]), recurrence: pick(["weekly", "daily"]), _iso: pick([undefined, ["", "", "2026-10-13", "", "2026-10-27", ""], ["", "", "", "", "", ""]]),
    dates: ["—", "—", "10/13(화)", "", "10/27(화)", "—"], rows: pick([[], [{ memberNo: "101", name: "<가온>" }, null, { name: "다정" }]]) };
  same("paperAttendanceColumns", [pc]); same("buildPaperAttendanceHtml", [pc]);
}

console.log("▌3차 — 학사일정 검증·조회 범위·코드 게이트·오늘 기록 칸·명부·표");
const rcal = () => ({
  terms: Array.from({ length: Math.floor(rnd() * 4) }, (_, i) => ({ id: "t" + i, name: pick(["", "1학기", "<가을>"]), start: rdate(), end: rdate(),
    breaks: Array.from({ length: Math.floor(rnd() * 3) }, () => ({ name: pick(["", "추석"]), start: rdate(), end: rdate() })) })),
  classOverrides: pick([{}, { c1: { start: rdate(), end: rdate(), breaks: [{ start: rdate(), end: rdate() }] }, zz: { start: "", end: "" } }]),
});
for (let i = 0; i < N; i++) {
  const cal = pick([rcal(), CAL, { terms: [{ name: "봄", start: "2026-03-01", end: "2026-06-30", breaks: [] }, { name: "여름", start: "2026-06-30", end: "2026-08-31", breaks: [] }, { name: "겨울", start: "2027-01-01", end: "2027-02-28", breaks: [] }], classOverrides: {} }]);
  for (const w of [J, R]) w.eval(`TERM_CAL = normalizeTermCalendar(${JSON.stringify(cal)})`);
  setG("CLASSES", [{ id: "c1", name: "노래<교실>", day: "화", rows: [{ memberNo: " 101 ", name: "가온" }, { memberNo: "", name: "x" }, { memberNo: "102" }] }, { id: "c2", name: "", day: "수", recurrence: "daily", rows: [] }]);
  setG("SHEET_RANGE", pick([{ mode: "month", month: "", from: "", to: "" }, { mode: "month", month: "2026-02", from: "", to: "" }, { mode: "range", month: "", from: "2026-10-01", to: "2026-10-31" },
    { mode: "range", month: "", from: "bad", to: "" }, { mode: "month", month: "2026-13" }, { mode: "month", month: "2026-00" }]));
  same("validateTermCalendar", []); same("termFallbackTerm", []); same("defaultSheetMonth", []); same("sheetRangeBounds", []); same("termOutsideNote", []);
  same("normalizeBreakList", [pick([null, [], [{ name: 1, start: null }], [null, { end: "2026-01-01" }], "x"])]);
  setG("CODES", { c1: { code: "ABC123", exp: pick(["2026-10-13", "2026-10-14", "2026-12-31", "", undefined]) }, c2: { code: "XYZ999", exp: "" }, c3: { code: "ABC123", exp: "2099-01-01" } });
  same("findByCode", [pick([" abc123 ", "ABC123", "xyz999", "nope", 123]), pick([undefined, "c1", "c2", "c9", ""])]);
  const cl = pick([{ id: "c1", day: "수" }, { id: "c1", day: "월" }, { recurrence: "daily" }, { day: "수", _iso: ["", "", "", "", "", "2026-10-14"] }, { day: "수", _iso: ["", "", "", "", "", ""] }, null, "x"]);
  same("todaySheetCol", [cl]); same("sessionDateOf", [cl, pick([0, 5, 6, "5", 9])]);
  setG("SMS_JOURNAL", [{ memberNo: "101" }, { memberNo: "777" }, { memberNo: 5 }]);
  same("smsJournalMembers", []); same("absDates", []);
  setG("IV_OFFLINE", pick([null, { at: 1, pcLastSeenAt: "2026-10-14T01:00:00Z" }, { at: 1, pcLastSeenAt: null }, { at: 1, pcLastSeenAt: "garbage" }]));
  same("ivOfflineBanner", []);
  const rei = Math.floor(rnd() * 3);
  for (const w of [J, R]) w.eval(`rosterEditClass = () => CLASSES[${rei}] || null`);
  same("rosterEditorHtml", []);
}

console.log("▌3차 — paper-flip.js 계산부(빛·이징·휘는 칸·깊이·그림자)");
const PF_SRC = fs.readFileSync(new URL("../deploy/paper-flip.js", import.meta.url), "utf8");
for (const w of [J, R]) w.eval(PF_SRC);
for (let i = 0; i < N; i++) {
  const x = rnd() * 400 - 110;
  same("PaperFlip._calc.spec", [x]);
  same("PaperFlip._calc.ease", [pick(["linear", "out", "inout", "back", "nope"]), rnd() * 1.2 - 0.1]);
}
same("PaperFlip._calc.spec", [34]); same("PaperFlip._calc.spec", [NaN]);
for (let i = 0; i < 80; i++) {
  const opts = { mode: pick(["single", "spread"]), segs: pick([2, 6, 12]), bend: rnd() * 40, gloss: rnd(), grab: 0.5 + rnd() * 2, shadow: rnd(), thick: pick([0, 0.4, 1.3]), spread: rnd() * 30, persp: pick([1800, 900]) };
  const ang = rnd() * 180, dir = pick([1, -1]), idx = Math.floor(rnd() * 3), act = Math.floor(rnd() * 3);
  const drive = (w) => {
    const host = w.document.createElement("div"); w.document.body.appendChild(host);
    const pf = new w.PaperFlip(host, { ...opts, pages: ["<p>1</p>", "<p>2</p>", "<p>3</p>", "<p>4</p>", "<p>5</p>", "<p>6</p>"] });
    pf.index = Math.min(idx, pf._last()); pf._paint();
    const still = host.innerHTML;
    pf._active = { i: Math.min(act, pf._leaves.length - 1), angle: ang, dir }; pf._makeBend(pf._active.i); pf._paint();
    const out = still + "\n" + host.innerHTML; pf.destroy(); host.remove();
    return out;
  };
  const a = drive(J), b = drive(R);
  ok(a === b, `PaperFlip _paint/_shape DOM 동일 (${JSON.stringify(opts)} angle=${ang.toFixed(2)})`, a.length + " vs " + b.length);
}
for (const [x, f] of [[0.0625, 3], [1.0005, 3], [-0.0001, 3], [2.5, 0], [1e21, 2], [123.456, 1], [0.000001, 4], [-1.5, 0]]) {
  const js = J.eval(`(${x}).toFixed(${f})`), rs = R.eval(`TcWeb.call("pf.toFixed", [${x}, ${f}])`);
  ok(js === rs, `toFixed(${x}, ${f})`, js + " | " + rs);
}

/* ═══ W16 통합 — 형식이 틀린 엑셀 XML(조정자 결정: JS 판 DOMParser 가 기준) ═══
   브라우저 JS 판은 DOMParser 로 읽어 parsererror 면 "엑셀 내부 파일을 읽지 못했습니다(경로)." 로 거부한다.
   Rust 판 xlsxParse 도 같은 경우에 같은 오류를 내야 하고, 바른 XML 은 같은 결과로 읽어야 한다. */
console.log("▌통합 — 형식이 틀린 엑셀 XML 은 두 판 모두 같은 오류로 거부");
{
  const enc = new TextEncoder();
  const WB = '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="수업" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const RELS = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
  const SST = '<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>공유</t></si></sst>';
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const sheet = (cells, rowAttr = 'r="1"') => `<?xml version="1.0" encoding="UTF-8"?><worksheet ${NS}><sheetData><row ${rowAttr}>${cells}</row></sheetData></worksheet>`;
  const SHEETS = {
    nbsp: sheet('<c r="A1" t="inlineStr"><is><t>노래&nbsp;교실</t></is></c>'),
    rawAmp: sheet('<c r="A1" t="inlineStr"><is><t>노래 & 요가</t></is></c>'),
    rawAmpSemi: sheet('<c r="A1" t="inlineStr"><is><t>a&b;</t></is></c>'),
    ampNoSemi: sheet('<c r="A1" t="inlineStr"><is><t>&amp</t></is></c>'),
    unquoted: sheet('<c r=A1 t="inlineStr"><is><t>x</t></is></c>'),
    unquotedRow: sheet('<c r="A1"><v>1</v></c>', "r=1"),
    attrNbsp: sheet('<c r="A1&nbsp;"><v>1</v></c>'),
    attrRawAmp: sheet('<c r="A&1"><v>1</v></c>'),
    attrNoValue: sheet('<c r="A1" hidden><v>1</v></c>'),
    attrDup: sheet('<c r="A1" r="B1"><v>1</v></c>'),
    attrNoSpace: sheet('<c r="A1"t="n"><v>1</v></c>'),
    attrLt: sheet('<c r="A<1"><v>1</v></c>'),
    charRefZero: sheet('<c r="A1" t="inlineStr"><is><t>&#0;</t></is></c>'),
    charRefBig: sheet('<c r="A1" t="inlineStr"><is><t>&#x110000;</t></is></c>'),
    charRefSurrogate: sheet('<c r="A1" t="inlineStr"><is><t>&#xD800;</t></is></c>'),
    charRefUpperX: sheet('<c r="A1" t="inlineStr"><is><t>&#X41;</t></is></c>'),
    charRefEmpty: sheet('<c r="A1" t="inlineStr"><is><t>&#;</t></is></c>'),
    ctrlChar: sheet('<c r="A1" t="inlineStr"><is><t>a\x01b</t></is></c>'),
    cdataEnd: sheet('<c r="A1" t="inlineStr"><is><t>a]]>b</t></is></c>'),
    twoRoots: sheet('<c r="A1"><v>1</v></c>') + "<extra/>",
    textAfterRoot: sheet('<c r="A1"><v>1</v></c>') + "꼬리",
    /* 바른 것 — 두 판이 같은 값으로 읽어야 한다 */
    okEntities: sheet('<c r="A1" t="inlineStr"><is><t>&lt;가&gt; &amp; &quot;나&quot; &apos;다&apos; &#65;&#x42;&#xAC00;</t></is></c><c r=\'B1\' t = "inlineStr"><is><t>a>b</t></is></c>'),
    okCdata: sheet('<c r="A1" t="inlineStr"><is><t><![CDATA[&nbsp; & <x>]]></t></is></c><c r="B1" t="s"><v>0</v></c>'),
    okWhitespace: sheet('<c\tr="A1"\n t="inlineStr" ><is><t xml:space="preserve"> a\r\n b </t></is></c><c r="B1"/>') + "\n\n",
  };
  const zipOf = async (files) => new Uint8Array(await J.TcXlsx.zipStore(files.map(([name, t]) => ({ name, data: enc.encode(t) })), new J.Date(FIXED)).arrayBuffer());
  const parseIn = async (w, u8) => { try { const m = await w.TcXlsx.xlsxParse(u8.slice().buffer); return { v: ser(Array.from(m)) }; } catch (e) { return { e: String(e && e.message) }; } };
  const cmp = async (label, files, wantErr) => {
    const u8 = await zipOf(files);
    const a = await parseIn(J, u8), b = await parseIn(R, u8);
    ok(JSON.stringify(a) === JSON.stringify(b), `xlsxParse(${label})`, `JS ${JSON.stringify(a).slice(0, 160)} | Rust ${JSON.stringify(b).slice(0, 160)}`);
    if (wantErr !== undefined) ok(wantErr ? /^엑셀 내부 파일을 읽지 못했습니다\(/.test(a.e || "") : !a.e, `xlsxParse(${label}) JS 판 ${wantErr ? "거부" : "수용"} 전제`, JSON.stringify(a).slice(0, 160));
  };
  for (const [k, x] of Object.entries(SHEETS))
    await cmp("sheet:" + k, [["xl/workbook.xml", WB], ["xl/_rels/workbook.xml.rels", RELS], ["xl/sharedStrings.xml", SST], ["xl/worksheets/sheet1.xml", x]], !k.startsWith("ok"));
  /* 시트 말고 통합문서·관계·공유 문자열이 깨진 경우 */
  await cmp("workbook:nbsp", [["xl/workbook.xml", WB.replace('name="수업"', 'name="수&nbsp;업"')], ["xl/_rels/workbook.xml.rels", RELS], ["xl/worksheets/sheet1.xml", SHEETS.okEntities]], true);
  await cmp("rels:unquoted", [["xl/workbook.xml", WB], ["xl/_rels/workbook.xml.rels", RELS.replace('Id="rId1"', "Id=rId1")], ["xl/worksheets/sheet1.xml", SHEETS.okEntities]], true);
  await cmp("sst:rawAmp", [["xl/workbook.xml", WB], ["xl/_rels/workbook.xml.rels", RELS], ["xl/sharedStrings.xml", SST.replace("공유", "공 & 유")], ["xl/worksheets/sheet1.xml", SHEETS.okCdata]], true);
  /* 무작위 — 바른 시트 본문에 위험 조각을 끼워 넣어 두 판을 견준다 */
  const FRAG = ["&nbsp;", "&", "&amp;", "&#65;", "&#x0;", "&lt;", "&copy;", "]]>", "<", ">", '"', "'", "\x01", "\t", "\r\n", "가", "&#xFFFE;", "&#xFFFD;"];
  for (let i = 0; i < Math.min(N, 120); i++) {
    const body = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => pick(FRAG) + pick(["x", "", "가"])).join("");
    const where = rnd();
    const x = where < 0.6 ? sheet(`<c r="A1" t="inlineStr"><is><t>${body}</t></is></c>`) : sheet(`<c r="A1" s="${body.replace(/"/g, "")}"><v>1</v></c>`);
    await cmp("rand:" + JSON.stringify(body), [["xl/workbook.xml", WB], ["xl/_rels/workbook.xml.rels", RELS], ["xl/worksheets/sheet1.xml", x]]);
  }
}
console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
