/*
 * 수업 날짜 계산 — index.html 인라인판 ↔ 공유 모듈(tc-xlsx.js) 판 동치 (2026-10-14 · web-adapt)
 *
 * 왜 둘인가 — excel-pc 가 classDatesISO·학사일정 판정(B-7)을 tc-xlsx.js 로 순수 이식했다(PC 프로그램이 같은 열 날짜를 만들게).
 *   index.html 은 인라인판을 **그대로 둔다**: 강사 출석부·공개 화면의 열 날짜가 이 함수에 달려 있어, 모듈(/tc-xlsx.js)을
 *   못 받은 기기(옛 셸 캐시·네트워크 실패)에서도 출석부는 떠야 한다(엑셀 버튼만 죽는다 — XL_MODULE_MISSING).
 *   그 대신 두 벌이 어긋나면 PC 가 만든 엑셀 열과 화면 열이 다른 날을 가리킨다 — 이 테스트가 그 어긋남을 잡는다.
 *
 * 비교: 인라인 classDatesISO(cls) / scheduleDatesBetween / termAllows / scheduledOn / normalizeTermCalendar
 *   == 모듈 X.classDatesISO(cls, today, TERM_CAL) … — 오늘 날짜 4개 × 달력 5종 × 수업 14종.
 *
 * 실행: node test/front-pc-mode-schedule-equiv-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";

const require = createRequire(import.meta.url);
const X = require("../deploy/tc-xlsx.js");
const XLSX_SRC = readFileSync(new URL("../deploy/tc-xlsx.js", import.meta.url), "utf8");

let NOW = Date.UTC(2026, 9, 14, 3, 0, 0);
const fixDate = (Base) => class extends Base {
  constructor(...a){ a.length ? super(...a) : super(NOW); }
  static now(){ return NOW; }
};
const dom = loadAppDom({ url: "https://example.test/", beforeParse(w){ w.Blob = globalThis.Blob; IMPL.win(w); w.eval(XLSX_SRC); } });
const w = dom.window;
w.Date = fixDate(w.Date);
const G = (e) => w.eval(e);

let pass = 0, fail = 0;
const ok = (c, m, d = "") => { if (c) { pass++; } else { fail++; console.log("  ✗ " + m + (d ? "  → " + d : "")); } };
const J = (v) => JSON.stringify(v);

/* 인라인판이 정말 인라인인가(모듈 전역이 이기면 비교가 무의미하다) */
ok(G("classDatesISO") !== G("TcXlsx.classDatesISO") && G("classDatesISO.length") === 1, "index.html 인라인 classDatesISO 가 살아 있다(모듈 전역이 덮지 않음)");
ok(G("termAllows") !== G("TcXlsx.termAllows"), "인라인 termAllows 가 살아 있다");

const CLASSES = [
  ...["일","월","화","수","목","금","토"].map((d, i) => ({ id: "w" + i, day: d, recurrence: "weekly" })),
  { id: "d1", day: "월", recurrence: "daily" },
  { id: "b1", day: "수", recurrence: "biweekly", anchorDate: "2026-09-02" },
  { id: "b2", day: "수", recurrence: "biweekly", anchor_date: "2026-10-07" },
  { id: "b3", day: "수", recurrence: "biweekly", anchorDate: "" },
  { id: "x1", day: "", recurrence: "weekly" },          /* 요일 이상 → 오늘 요일 */
  { id: "x2", day: "아무", },
  { id: "ov", day: "화", recurrence: "weekly" },        /* 수업별 예외 대상 */
];
const CALS = {
  "빈 달력": {},
  "학기+방학": { terms: [{ id: "t1", name: "1학기", start: "2026-03-02", end: "2026-07-17", breaks: [{ name: "중간", start: "2026-04-20", end: "2026-04-26" }] },
                         { id: "t2", name: "2학기", start: "2026-08-31", end: "2026-12-18", breaks: [{ name: "추석", start: "2026-09-24", end: "2026-10-04" }] }] },
  "오늘이 학기 밖": { terms: [{ id: "t1", name: "1학기", start: "2026-03-02", end: "2026-07-17", breaks: [] }] },
  "수업별 예외": { terms: [{ id: "t2", name: "2학기", start: "2026-08-31", end: "2026-12-18", breaks: [] }],
                   classOverrides: { ov: { start: "2026-09-15", end: "2026-11-30", breaks: [{ name: "쉼", start: "2026-10-06", end: "2026-10-12" }] } } },
  "잘못된 값 섞임": { terms: [{ start: "2026-13-01", end: "2026-02-30" }, null, { id: "t3", start: "2026-08-01", end: "2026-12-31", breaks: [{ start: "x", end: "y" }, null] }], classOverrides: { w1: null, w2: "x" } },
};
const NOWS = [Date.UTC(2026, 9, 14, 3), Date.UTC(2026, 9, 13, 15, 30), Date.UTC(2026, 6, 30, 1), Date.UTC(2026, 0, 1, 14, 59)];

for (const now of NOWS) {
  NOW = now;
  const today = G("todayKstISO()");
  ok(today === X.todayKstISO(now), `todayKstISO 동일(${today})`);
  for (const [cname, raw] of Object.entries(CALS)) {
    w.__raw = raw;
    G("TERM_CAL = normalizeTermCalendar(window.__raw)");
    const calW = JSON.parse(G("JSON.stringify(TERM_CAL)"));
    const calX = X.normalizeTermCalendar(raw);
    ok(J(calW) === J(calX), `normalizeTermCalendar 동일 · ${cname}`, J(calW) + " vs " + J(calX));
    for (const c of CLASSES) {
      w.__c = c;
      const a = JSON.parse(G("JSON.stringify(classDatesISO(window.__c))"));
      const b = X.classDatesISO(c, today, calX);
      ok(J(a) === J(b), `classDatesISO 동일 · ${today} · ${cname} · ${c.id}`, J(a) + " vs " + J(b));
      const from = "2026-08-20", to = "2026-11-10";
      const a2 = JSON.parse(G(`JSON.stringify(scheduleDatesBetween(window.__c, "${from}", "${to}"))`));
      const b2 = X.scheduleDatesBetween(c, from, to, calX);
      ok(J(a2) === J(b2), `scheduleDatesBetween 동일 · ${cname} · ${c.id}`, J(a2) + " vs " + J(b2));
      for (let t = Date.UTC(2026, 8, 20); t <= Date.UTC(2026, 9, 20); t += 86400000) {
        const d = new Date(t).toISOString().slice(0, 10);
        if (G(`termAllows(window.__c, "${d}")`) !== X.termAllows(c, d, calX)) ok(false, `termAllows 동일 · ${cname} · ${c.id} · ${d}`);
        if (G(`scheduledOn(window.__c, "${d}")`) !== X.scheduledOn(c, d)) ok(false, `scheduledOn 동일 · ${c.id} · ${d}`);
      }
    }
  }
}
ok(G("SHEET_COLS") === X.SHEET_COLS && G("SCHEDULE_SCAN_DAYS") === X.SCHEDULE_SCAN_DAYS && G("SCHEDULE_SPAN_MAX_DAYS") === X.SCHEDULE_SPAN_MAX_DAYS, "상수 SHEET_COLS·SCAN·SPAN 동일");

console.log(`${fail ? "✗" : "✓"} front-pc-mode-schedule-equiv: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
