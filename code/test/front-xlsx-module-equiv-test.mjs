/*
 * 동치 테스트 — deploy/tc-xlsx.js(공유 모듈) 가 **브라우저 창 안(index.html 배선)** 과 **Node** 에서
 * 같은 입력에 같은 바이트·같은 결과를 내는지 본다. 2026-10-13 PC 원본 전환(excel-pc → web-adapt 조정).
 *
 * ★ 2026-10-14 web-adapt — index.html 의 인라인 엑셀 구현은 지워졌고 <script src="/tc-xlsx.js"> 로 같은 모듈을 싣는다.
 *   load-app.mjs(jsdom) 는 <script src> 를 받지 않으므로 beforeParse 에서 모듈 소스를 창에 eval 해 실제 배선을 재현한다.
 *   그래서 이제 비교는 "같은 코드 두 벌" 이 아니라 **두 실행 경로**다 — 브라우저: DecompressionStream·DOMParser·전역 설치,
 *   index.html 의 호출 어댑터(XL_OPTS·xlBuildOpts·CLASSES 인자) / Node: node:zlib·miniXml·CJS. 모듈 교체 전 인라인 구현과의
 *   바이트 동일은 front-pc-mode-xlsx-bytes-test.mjs 의 골든 해시가 지킨다.
 *
 * 왜 — web-adapt 가 index.html 을 모듈로 갈아 끼운 "배선이 맞다" 의 근거가 이 파일이다.
 *   · xlsxBlob 바이트 동일(zip 헤더 시각은 양쪽 Date 를 같은 값으로 고정)
 *   · xlsxParse 결과 동일 — 우리 파일 + 엑셀이 저장한 모양(deflate + sharedStrings; Node 는 zlib, 브라우저는 DecompressionStream)
 *   · csvCell/toCsv/csvUnguard · xesc · safeSheetName · fsAttDateKey · fsTimeFromSheet · fsNum · sheetObjs · 백업 시트
 *   · fsRows/fsCurrentSheets/fsBuildFiles(읽어주세요.txt 포함) · fsPlanFromWorkbook(변경안 JSON 동일)
 *
 * 실행: node test/front-xlsx-module-equiv-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import zlib from "node:zlib";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";

const require = createRequire(import.meta.url);
const X = require("../deploy/tc-xlsx.js");
const XLSX_SRC = readFileSync(new URL("../deploy/tc-xlsx.js", import.meta.url), "utf8");

/* 양쪽 Date 를 같은 시각으로 고정한다 — zipStore 가 헤더에 new Date() 를 적는다. */
const FIXED = new Date(2026, 9, 13, 15, 30, 42).getTime();
const RealDate = Date;
const fixDate = (Base) => class extends Base {
  constructor(...a){ a.length ? super(...a) : super(FIXED); }
  static now(){ return FIXED; }
};

const dom = loadAppDom({
  url: "https://example.test/",
  beforeParse(w) {
    w.DecompressionStream = globalThis.DecompressionStream;
    w.Response = globalThis.Response;
    w.Blob = globalThis.Blob;
    w.eval(XLSX_SRC);   /* (W16: TC_IMPL=rust 면 Node 쪽 X 만 Rust — 창은 JS 그대로 두어 이 시험이 JS↔Rust 차등 비교가 된다)  = <script src="/tc-xlsx.js"> (jsdom 은 외부 스크립트를 받지 않는다) */
  },
});
const w = dom.window;
const G = (expr) => w.eval(expr);
/* index.html 의 호출부가 쓰는 모양 그대로 — 전역 CLASSES 와 XL_OPTS(classDatesISO 인라인판)를 넘긴다 */
const wCur = () => G("fsCurrentSheets(CLASSES, XL_OPTS)");
const wRows = () => G("fsRows(CLASSES, XL_OPTS)");
const wPlan = (sheets) => { w.__sheets = sheets; return G("fsPlanFromWorkbook(window.__sheets, CLASSES, XL_OPTS)"); };
const setClasses = (list) => { w.__test = list; w.eval("CLASSES = window.__test"); };
w.Date = fixDate(w.Date);
globalThis.Date = fixDate(RealDate);

let pass = 0, fail = 0;
const section = (t) => console.log("\n▌" + t);
const ok = (c, m, detail = "") => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m + (detail ? "  → " + detail : "")); } };
const guard = async (fn) => { try { await fn(); } catch (e) { fail++; console.log("  ✗ 구역이 예외로 멈춤 — " + (e && e.stack || e)); } };
const isMap = (x) => x && typeof x === "object" && Object.prototype.toString.call(x) === "[object Map]";   /* jsdom 렐름의 Map 은 instanceof 가 false 다 */
const J = (v) => JSON.stringify(v, (k, x) => (isMap(x) ? Object.fromEntries(x) : x));
const bytes = async (blob) => Buffer.from(await blob.arrayBuffer());

const ISO = ["2025-12-08", "2025-12-15", "2025-12-22", "2025-12-29", "2026-01-05", "2026-01-12"];
const LAB = ["12/8(월)", "12/15(월)", "12/22(월)", "12/29(월)", "1/5(월)", "1/12(월)"];
const classes = () => [
  { id: "k1", name: "노래교실", day: "월", time: "10:00-11:00", place: "3층 강당", tch: "박OO", mgr: "김OO", cap: 15,
    cur: 5, dates: LAB.slice(), _iso: ISO.slice(),
    rows: [{ name: "김민수", memberNo: "000123", tail: "", hist: ["", "", "", "출석", "", ""] },
           { name: "이영희", memberNo: "000124", tail: "", hist: ["", "", "", "", "", ""] }] },
  { id: "k2", name: "체조교실", day: "화", time: "14:00-15:00", place: "", tch: "", mgr: "", cap: 12,
    cur: 5, dates: ["—", "12/16(화)", "12/23(화)", "12/30(화)", "1/6(화)", "1/13(화)"],
    _iso: ["", "2025-12-16", "2025-12-23", "2025-12-30", "2026-01-06", "2026-01-13"],
    rows: [{ name: "박 \"따옴표\" 씨", memberNo: "", tail: "", hist: ["출석", "", "", "", "", ""] },
           { name: "최O,쉼표", memberNo: "000200", tail: "", hist: ["", "결석", "", "", "", "공결"] }] },
];

/* 값 왕복에 까다로운 셀들 — 한글·앞자리 0·따옴표·수식 문자·제어문자·비문자·홀 서로게이트·이모지·숫자 */
const TRICKY = ["홍길동", "000123", "a\"b", "a,b", "=1+1", "+82 10", "-5", "+1", "-1.5", "@SUM(A1)", "\tx", "\rx", "'=x", "'",
  "제어\x01문자\x1F", "비문자￾￿", "홀\uD800서로게이트", "짝😀이모지", "<태그>&amp;", "", 15, -3, 0.5, 1e21, "  공백  "];

section("1. xlsxBlob — 같은 시트에 같은 바이트");
await guard(async () => {
  const sheets = [
    { name: "수업", rows: [X.HD.cls, ["k1", "노래교실", "월", "10:00-11:00", "3층 강당", "박OO", "김OO", 15]] },
    { name: "까다로운:시트/이름?*[긴]이름이름이름이름이름이름이름이름", rows: [TRICKY, [], TRICKY.slice().reverse()] },
    { name: "수업", rows: [["중복 이름"]] },
    { name: "", rows: [] },
  ];
  const a = await bytes(w.xlsxBlob(sheets)), b = await bytes(X.xlsxBlob(sheets));
  ok(a.equals(b), "★ xlsxBlob 바이트 동일(" + a.length + "B)", a.length + " vs " + b.length);
  const cur = classes();
  setClasses(cur);
  const a2 = await bytes(w.xlsxBlob(wCur())), b2 = await bytes(X.xlsxBlob(X.fsCurrentSheets(cur)));
  ok(a2.equals(b2), "★ fsCurrentSheets → xlsxBlob 바이트 동일(X5 연도 날짜·\"—\" 포함)");
  ok(J(wCur()) === J(X.fsCurrentSheets(cur)), "fsCurrentSheets 행 동일");
  ok(J(wRows()) === J(X.fsRows(cur)), "fsRows 동일");
  ok(w.sheetXml([TRICKY]) === X.sheetXml([TRICKY]), "sheetXml 동일");
  ok(TRICKY.every((v) => w.xesc(v) === X.xesc(v)), "xesc 동일(제어문자·비문자·홀 서로게이트 제거)");
  const used1 = new Set(), used2 = new Set();
  ok(["a:b", "a:b", "", "x".repeat(40), "x".repeat(40)].every((n) => w.safeSheetName(n, used1) === X.safeSheetName(n, used2)), "safeSheetName 동일");
});

section("2. xlsxParse — 우리 파일·엑셀 모양(압축+sharedStrings) 결과 동일");
await guard(async () => {
  const sheets = [
    { name: "수업", rows: [X.HD.cls, ["k1", "노래교실", "월", "10:00-11:00", "3층 강당", "박OO", "김OO", 15]] },
    { name: "참여자", rows: [X.HD.mem, ["000123", "김OO", "k1", "노래교실"], [], ["", "이OO", "k1", "노래교실"]] },
    { name: "값", rows: [TRICKY, TRICKY] },
  ];
  const buf = await (X.xlsxBlob(sheets)).arrayBuffer();
  const pa = await w.xlsxParse(buf.slice(0)), pb = await X.xlsxParse(buf.slice(0));
  ok(J(pa) === J(pb), "★ 우리가 쓴 파일 파싱 결과 동일(CR 줄끝 정규화 포함)", diffAt(J(pa), J(pb)));
  ok(J(w.sheetObjs(pa.get("참여자"), X.HD.mem)) === J(X.sheetObjs(pb.get("참여자"), X.HD.mem)), "sheetObjs 동일(빈 행·앞자리 0)");

  const ex = excelStyleXlsx();
  const ea = await w.xlsxParse(ex.buffer.slice(ex.byteOffset, ex.byteOffset + ex.length));
  const eb = await X.xlsxParse(Buffer.from(ex));
  ok(J(ea) === J(eb) && X.sheetObjs(eb.get("수업"), X.HD.cls)[0]["수업명"] === "합창교실", "★ 엑셀 모양(deflate + sharedStrings + 엔티티·숫자·불리언 셀) 결과 동일", diffAt(J(ea), J(eb)));
  ok(J(ea.get("수업")[1]) === J(eb.get("수업")[1]) && typeof eb.get("수업")[1][7] === "number", "숫자 셀은 양쪽 모두 숫자");

  /* 손상 파일 — 양쪽이 같은 종류의 오류를 낸다 */
  const bad = async (fn) => { try { await fn(); return ""; } catch (e) { return "ERR:" + String(e.message); } };   /* Node DecompressionStream 은 message 가 빈 오류를 낸다 */
  /* 압축 본문을 깨뜨린다 — sheet1 의 로컬 헤더(이름 + extra 4바이트) 바로 뒤가 deflate 데이터다 */
  const broken = Buffer.from(ex);
  const at = broken.indexOf(Buffer.from("xl/worksheets/sheet1.xml")) + "xl/worksheets/sheet1.xml".length + 4;
  for (let k = 0; k < 24; k++) broken[at + k] = 0xFF;
  const m1 = await bad(() => w.xlsxParse(new Uint8Array([1, 2, 3]).buffer)), m2 = await bad(() => X.xlsxParse(new Uint8Array([1, 2, 3]).buffer));
  ok(m1 === m2 && /엑셀 파일이 아니거나/.test(m2), "zip 아님 — 같은 오류 문구", m1 + " | " + m2);
  const m3 = await bad(() => w.xlsxParse(broken.buffer.slice(broken.byteOffset, broken.byteOffset + broken.length))), m4 = await bad(() => X.xlsxParse(broken));
  ok(!!m3 && !!m4, "손상 파일 — 양쪽 모두 오류(조용히 빈 결과를 내지 않는다)", m3 + " | " + m4);
  const xmlBad = xlsxWithSheetXml("<worksheet><sheetData><row r=\"1\"><c r=\"A1\" t=\"inlineStr\"><is><t>x</t></is></row></sheetData></worksheet>");
  const m5 = await bad(() => w.xlsxParse(xmlBad.buffer.slice(xmlBad.byteOffset, xmlBad.byteOffset + xmlBad.length))), m6 = await bad(() => X.xlsxParse(xmlBad));
  ok(/읽지 못했습니다/.test(m5) && m5 === m6, "XML 깨짐 — 같은 오류 문구", m5 + " | " + m6);
});

section("3. CSV(X3) — csvCell·toCsv·csvUnguard 동일");
await guard(async () => {
  ok(TRICKY.every((v) => w.csvCell(v) === X.csvCell(v)), "csvCell 동일");
  const rows = [TRICKY.slice(0, 4), ["=9", "a", "k1", "x"], ["@8", "'", "k1", "'"], ["000103", "'=x", "k1", "=a"], ["\rx", "+c", "k1", "=d"]];
  const ca = w.toCsv(X.HD.mem, rows), cb = X.toCsv(X.HD.mem, rows);
  ok(ca === cb, "★ toCsv 동일", JSON.stringify([ca.slice(0, 80), cb.slice(0, 80)]));
  ok(w.csvUnguard(ca) === X.csvUnguard(cb), "★ csvUnguard 동일(우리 CSV)");
  const other = "이름,메모\r\n홍길동,'=x\r\n";
  ok(w.csvUnguard(other) === X.csvUnguard(other) && X.csvUnguard(other) === other, "남의 CSV 는 둘 다 손대지 않는다");
  for (const h of ["cls", "mem", "att"]) ok(w.toCsv(G("HD")[h], []) === X.toCsv(X.HD[h], []), "머리글 " + h + " 동일");
});

section("4. 되읽기 보조 — fsAttDateKey·fsTimeFromSheet·fsNum·fsTimeStart·백업 시트 동일");
await guard(async () => {
  const dates = ["2026-01-05(월)", "1/5(월)", "9.3", "2026.9.3", "—", "-", "", "46027", "46027.5", "19999", "80000", "abc", "10:00"];
  ok(dates.every((d) => J(w.fsAttDateKey(d)) === J(X.fsAttDateKey(d))), "fsAttDateKey 동일");
  const times = ["", "0.4166666666666667", "0", "1", "10", "10:00~11:00", "9:30〜10:30", "abc", "0.99999"];
  ok(times.every((t) => J(w.fsTimeFromSheet(t)) === J(X.fsTimeFromSheet(t))), "fsTimeFromSheet 동일");
  ok(["10:00-11:00", "9:30~10:30", "", "x"].every((t) => w.fsTimeStart(t) === X.fsTimeStart(t)), "fsTimeStart 동일");
  const nums = ["15", "15.0", "15.5", "1,000", "15명", "약 15", "", null, 12];
  ok(nums.every((n) => G("fsNum")(n) === X.fsNum(n)), "fsNum 동일");
  const at = new Date(2026, 8, 2, 15, 30);
  ok(w.fsBackupName(at) === X.fsBackupName(at), "fsBackupName 동일");
  const used = new Set(["백업 09-02 15시30분", "백업 09-02 15시30분(2)"]);
  ok(w.fsBackupNameUnique(at, used) === X.fsBackupNameUnique(at, used), "fsBackupNameUnique 동일");
  const prev = new Map([["수업", [X.HD.cls, ["k1", "노래교실"]]], ["참여자", []], ["백업 01-01 00시00분", [["x"]]]]);
  ok(J(w.fsBackupSheet(prev, at, "백업 09-02 15시30분(3)")) === J(X.fsBackupSheet(prev, at, "백업 09-02 15시30분(3)")), "fsBackupSheet 동일");
  ok(J(w.fsBackupSheet(null, at)) === J(X.fsBackupSheet(null, at)), "fsBackupSheet(첫 쓰기) 동일");
});

section("5. fsBuildFiles — CSV 세 개 + 읽어주세요.txt 동일");
await guard(async () => {
  const cur = classes();
  setClasses(cur);
  w.eval("ME = { institution: { name: '테스트기관', domain: 'test.example' } }");
  const a = G("fsBuildFiles(CLASSES, xlBuildOpts())"), b = X.fsBuildFiles(cur, { institution: "테스트기관", sheetCols: G("SHEET_COLS") });
  ok(a.length === b.length && a.every((f, i) => f[0] === b[i][0]), "파일 이름·개수 동일");
  for (let i = 0; i < a.length; i++) ok(a[i][1] === b[i][1], "★ " + a[i][0] + " 본문 동일", diffAt(a[i][1], b[i][1]));
});

section("6. fsPlanFromWorkbook — 같은 파일·같은 CLASSES 에 같은 변경안");
await guard(async () => {
  const cur = classes();
  setClasses(cur);
  const base = await X.xlsxParse(await X.xlsxBlob(X.fsCurrentSheets(cur)).arrayBuffer());
  const cases = [];
  cases.push(["안 고친 파일", base]);
  /* 출결 — 연도 날짜·옛 날짜·다른 해·"—" 에 새 상태·잘못된 상태·없는 회원·새 수업 */
  const att = base.get("출결").map((r) => r.slice());
  const i1 = att.findIndex((r) => r[0] === "2026-01-05(월)" && r[4] === "000124"); att[i1][6] = "결석";
  const i2 = att.findIndex((r) => r[0] === "2025-12-15(월)" && r[4] === "000123"); att[i2][0] = "12/15(월)"; att[i2][6] = "공결";
  const i3 = att.findIndex((r) => r[0] === "2025-12-22(월)" && r[4] === "000123"); att[i3][0] = "2024-12-22(일)"; att[i3][6] = "출석";
  const i4 = att.findIndex((r) => r[0] === "—" && r[4] === "000200"); att[i4][6] = "결석";
  const i5 = att.findIndex((r) => r[0] === "2026-01-13(화)" && r[4] === "000200"); att[i5][6] = "지각";
  att.push(["2026-01-13(화)", 6, "k2", "체조교실", "999999", "없는사람", "출석"], ["2026-01-13(화)", 6, "k9", "없는수업", "000200", "x", "출석"], ["", 1, "k1", "노래교실", "000123", "김민수", "출석"]);
  /* 수업 — 변경·새 수업 둘(같은 이름)·요일 깨짐·정원 소수·시간 일련값(같음/다름) */
  const cls = base.get("수업").map((r) => r.slice());
  cls[1][4] = "4층"; cls[1][7] = 20; cls[1][3] = "0.4166666666666667";
  cls[2][3] = "0.5"; cls[2][2] = "매주 수요일";
  cls.push(["", "미술교실", "목", "09:00-10:00", "2층", "최OO", "김OO", 8], ["", "미술교실", "금", "09:00-10:00", "2층", "최OO", "김OO", 8],
           ["", "서예교실", "무", "", "", "", "", 5], ["", "요가교실", "토", "10:00", "", "", "", "15.5"], ["", "줌바", "일", "10", "", "", "", 5]);
  const mem = base.get("참여자").map((r) => r.slice());
  mem.push(["", "정OO", "", "미술교실"], ["", "한OO", "", "서예교실"], ["000125", "새사람", "k1", "노래교실"], ["", "박 \"따옴표\" 씨", "k2", "체조교실"]);
  mem[1][1] = "김민수 정정";
  mem.splice(2, 1);   /* 000124 빠짐 */
  cases.push(["고친 파일", new Map([["수업", cls], ["참여자", mem], ["출결", att]])]);
  cases.push(["수업 시트 비움", new Map([["수업", [X.HD.cls]], ["참여자", mem], ["출결", att]])]);
  cases.push(["수업 시트 없음", new Map([["참여자", mem]])]);
  cases.push(["k2 만 빠짐", new Map([["수업", [X.HD.cls, cls[1]]]])]);
  cases.push(["null", null]);
  for (const [label, sheets] of cases) {
    const pa = wPlan(sheets), pb = X.fsPlanFromWorkbook(sheets, cur);
    const strip = (p) => { const { sheets: _s, ...rest } = p; return J(rest); };
    ok(strip(pa) === strip(pb), "★ 변경안 동일 — " + label + " (" + (pb.bad.length) + " bad · " + X.fsPlanTotal(pb) + " 변경 · " + pb.clsDel.length + " 삭제후보)", diffAt(strip(pa), strip(pb)));
    ok(pa.sheets === sheets && pb.sheets === sheets, "plan.sheets 는 읽은 그 Map 그대로");
  }
});

section("7. 수업 날짜 계산(B-7) — scheduledOn·termAllows·recentScheduleDates·scheduleDatesBetween·classDatesISO 동일(TERM_CAL 을 양쪽에 같이 심는다)");
await guard(async () => {
  const cals = [
    { terms: [], classOverrides: {} },
    { terms: [{ id: "t1", name: "가을", start: "2026-09-01", end: "2026-12-31", breaks: [{ name: "추석", start: "2026-09-28", end: "2026-10-04" }] },
              { id: "t0", name: "봄", start: "2026-03-01", end: "2026-06-30", breaks: [] }],
      classOverrides: { b2: { start: "2026-09-15", end: "2026-12-31", breaks: [{ name: "", start: "2026-10-01", end: "2026-10-07" }] }, bad: { start: "x", end: "", breaks: [{ start: "2026-10-01", end: "y" }] } } },
  ];
  const classes = [{ id: "w1", day: "월" }, { id: "b1", day: "수", recurrence: "biweekly", anchorDate: "2026-09-02" }, { id: "b1s", day: "수", recurrence: "biweekly", anchor_date: "2026-09-02" },
                   { id: "b2", day: "수" }, { id: "d1", recurrence: "daily" }, { id: "bad", day: "월" }, { id: "x", day: "무" }, { id: "n", day: "" }, { id: "nb", recurrence: "biweekly" }];
  const today = X.todayKstISO();
  const dates = ["2026-09-02", "2026-09-16", "2026-09-30", "2026-10-05", "2026-10-13", "2026-02-30", "x", "2026-07-15"];
  for (const cal of cals) {
    w.__cal = cal; w.eval("TERM_CAL = normalizeTermCalendar(window.__cal)");
    const nc = X.normalizeTermCalendar(cal);
    ok(J(G("TERM_CAL")) === J(nc), "normalizeTermCalendar 동일");
    for (const c of classes) {
      ok(dates.every((d) => w.scheduledOn(c, d) === X.scheduledOn(c, d) && w.termAllows(c, d) === X.termAllows(c, d, nc) && w.scheduledOnInTerm(c, d) === X.scheduledOnInTerm(c, d, nc)), `scheduledOn/termAllows 동일 — ${c.id}`);
      ok(J(w.recentScheduleDates(c, today, 6)) === J(X.recentScheduleDates(c, today, 6, nc)) && J(w.recentScheduleDates(c, "2026-10-13", 10)) === J(X.recentScheduleDates(c, "2026-10-13", 10, nc)), `recentScheduleDates 동일 — ${c.id}`);
      ok(J(w.scheduleDatesBetween(c, "2026-08-01", "2026-12-31")) === J(X.scheduleDatesBetween(c, "2026-08-01", "2026-12-31", nc)) && J(w.scheduleDatesBetween(c, "2026-12-31", "2026-08-01")) === J(X.scheduleDatesBetween(c, "2026-12-31", "2026-08-01", nc)), `scheduleDatesBetween 동일 — ${c.id}`);
      ok(J(w.classDatesISO(c)) === J(X.classDatesISO(c, today, nc)), `★ classDatesISO 동일 — ${c.id}`, J(w.classDatesISO(c)) + " vs " + J(X.classDatesISO(c, today, nc)));
    }
    ok(J(w.classDatesISO("화")) === J(X.classDatesISO("화", today, nc)), "classDatesISO(요일 문자열) 동일");
  }
  ok(G("SHEET_COLS") === X.SHEET_COLS && G("SCHEDULE_SCAN_DAYS") === X.SCHEDULE_SCAN_DAYS && G("SCHEDULE_SPAN_MAX_DAYS") === X.SCHEDULE_SPAN_MAX_DAYS, "상수 동일");
  ok(w.todayKstISO() === X.todayKstISO(), "todayKstISO 동일");
});

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail === 0 ? 0 : 1);

/* ── 도우미 ── */
function diffAt(a, b) {
  if (a === b) return "";
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `첫 차이 @${i}: ${JSON.stringify(a.slice(Math.max(0, i - 30), i + 40))} vs ${JSON.stringify(b.slice(Math.max(0, i - 30), i + 40))}`;
}

/* 엑셀이 저장한 모양 — deflate 압축 + sharedStrings + 엔티티·불리언·오류 셀 */
function excelStyleXlsx() {
  const H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const strings = ["수업ID", "수업명", "요일", "시간", "장소", "강사", "담당", "정원", "k1", "합창교실", "화", "13:00-14:00", "2층 &amp; 3층 &lt;별관&gt; &#44608;&#xC2DC;", "최OO", "김OO"];
  const sst = `${H}<sst xmlns="${NS}" count="${strings.length}" uniqueCount="${strings.length}">` + strings.map((s) => `<si><t>${s}</t></si>`).join("") + `<si><r><t>부분</t></r><r><t xml:space="preserve"> 서식</t></r></si></sst>`;
  const cell = (ref, i) => `<c r="${ref}" t="s"><v>${i}</v></c>`;
  const sheet = `${H}<!-- 주석 --><worksheet xmlns="${NS}"><sheetData>`
    + `<row r="1">${["A1", "B1", "C1", "D1", "E1", "F1", "G1", "H1"].map((r, i) => cell(r, i)).join("")}</row>`
    + `<row r="2">${cell("A2", 8)}${cell("B2", 9)}${cell("C2", 10)}${cell("D2", 11)}${cell("E2", 12)}${cell("F2", 13)}${cell("G2", 14)}<c r="H2"><v>20</v></c></row>`
    + `<row r="4"><c r="A4" t="b"><v>1</v></c><c r="B4" t="e"><v>#N/A</v></c><c r="C4" t="n"><v>1.5e3</v></c><c r="D4" t="str"><v>12</v></c><c r="E4" t="s"><v>15</v></c><c r="F4"><v>007</v></c><c r="H4"/></row>`
    + `</sheetData></worksheet>`;
  const wbXml = `${H}<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="수업" sheetId="1" r:id="rId1"/><sheet name="없는시트" sheetId="2" r:id="rId9"/></sheets></workbook>`;
  const rels = `${H}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/>`
    + `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`;
  const root = `${H}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const ct = `${H}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`;
  return deflateZip([["[Content_Types].xml", ct], ["_rels/.rels", root], ["xl/workbook.xml", wbXml], ["xl/_rels/workbook.xml.rels", rels], ["xl/sharedStrings.xml", sst], ["xl/worksheets/sheet1.xml", sheet]]);
}
function xlsxWithSheetXml(sheetXml) {
  const H = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const wbXml = `${H}<workbook xmlns="${NS}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="수업" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const rels = `${H}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  return deflateZip([["xl/workbook.xml", wbXml], ["xl/_rels/workbook.xml.rels", rels], ["xl/worksheets/sheet1.xml", sheetXml]]);
}
function deflateZip(pairs) {
  const enc = new TextEncoder();
  const files = pairs.map(([name, text]) => { const raw = enc.encode(text); return { name, raw, comp: zlib.deflateRawSync(Buffer.from(raw)) }; });
  const parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = X.crc32(f.raw);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8);
    h.writeUInt32LE(crc, 14); h.writeUInt32LE(f.comp.length, 18); h.writeUInt32LE(f.raw.length, 22);
    h.writeUInt16LE(name.length, 26); h.writeUInt16LE(4, 28);           /* 로컬 extra 4바이트(중앙과 다르게) */
    parts.push(h, Buffer.from(name), Buffer.from([1, 2, 3, 4]), f.comp);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(8, 10);
    c.writeUInt32LE(crc, 16); c.writeUInt32LE(f.comp.length, 20); c.writeUInt32LE(f.raw.length, 24);
    c.writeUInt16LE(name.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, Buffer.from(name));
    off += 30 + name.length + 4 + f.comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22 + 5);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16); end.writeUInt16LE(5, 20); end.write("hello", 22);   /* zip 주석 */
  return Buffer.concat([...parts, cd, end]);
}
