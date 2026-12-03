// 차등 비교용 기대값 — 원본 JS(sms-auto-rules.js · auto-missed.js · attendance.js)의 순수 함수 출력.
// 실행(저장소 뿌리에서): node rust/wasm/tc-worker/src/domain/tests/golden/gen-rules.mjs → rules-vectors.json
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../../..");
const src = (f) => pathToFileURL(path.join(root, "backend-base/worker/src", f)).href;
const rules = await import(src("sms-auto-rules.js"));
const missed = await import(src("auto-missed.js"));

const TPLS = [
  "[{기관}] {이름}님, 오늘 {수업} 수업에 결석하셨습니다. {이름}님 안부가 궁금합니다.",
  "{이름}님 {수업}({기관}) 결석 — {기관}",
  "a.b*c? {이름} (x|y) [{수업}] $^",
  "  ",
  null,
  "{이름}{이름}",
];
const NAMES = ["김복순", "가".repeat(20), "가".repeat(21), "A{B}", "줄\n바꿈", "😀"];
const CLASSES = ["노래교실", "요가(초급)", "a.b", null];
const tplCases = [];
for (const tpl of TPLS) {
  const m = rules.templateMatcher(tpl);
  for (const nm of NAMES) for (const cn of CLASSES) {
    const filled = String(tpl || "").replaceAll("{이름}", nm).replaceAll("{기관}", "영등포복지관").replaceAll("{수업}", cn ?? "");
    for (const content of [filled, "  " + filled + "\n", filled + "x", filled.replace(nm, "박영자")]) {
      tplCases.push({ tpl, content, className: cn, match: m ? m(content, cn) : null });
    }
  }
}

const cand = [
  { to: "01012345678", content: "x", memberNo: "M1", date: "2026-11-01" },
  { to: "0212345678", content: "x", memberNo: "M2", classId: 3, date: "2026-11-01" },
  { to: "01012345678", content: "x", memberNo: "M3", date: "2026-10-31" },
  { to: 1012345678, content: "x", memberNo: "M4", classId: null, date: "2026-11-01" },
  { to: "", content: "x", date: "2026-11-01" },
  { to: "0101234567", content: "x", memberNo: "M6", date: 20261101 },
];
const pre = rules.precheckAuto(cand, "2026-11-01");
const contentList = [
  { content: "가".repeat(45), memberNo: "A", classId: 1, date: "d", className: "노래교실" },
  { content: "가".repeat(46), memberNo: "B", date: "d" },
  { content: "[영등포복지관] 김복순님, 오늘 노래교실 수업에 결석하셨습니다. 김복순님 안부가 궁금합니다.", memberNo: "C", classId: 2, date: "d", className: "노래교실" },
  { content: "[영등포복지관] 김복순님, 오늘 요가 수업에 결석하셨습니다. 김복순님 안부가 궁금합니다.", memberNo: "D", classId: 2, date: "d", className: "노래교실" },
];
const cc = [null, TPLS[0]].map((tpl) => ({ tpl, out: rules.contentCheck(contentList, tpl) }));

const texts = ["", "마지막 결과", "마지막 결과 · 미발송 오늘 3건·어제 1건(자동 재발송 안 함)", "x ⟦미발송 오늘 9건·어제 9건·확인불가 9건 — 자동 재발송 안 함⟧ y",
  "가".repeat(250), "😀".repeat(150), " · 앞점 · ", "미발송 오늘 1건·어제 2건 · 발송확인불가 3건(자동 재발송 안 함)"];
const ms = [null, { 오늘: 0, 어제: 0, 확인불가: 0 }, { 오늘: 3, 어제: 1, 확인불가: 0 }, { 오늘: 10000, 어제: 10000, 확인불가: 10000 }];
const compose = [];
for (const t of texts) for (const m of ms) /* 서로게이트 쌍을 가른 결과는 D1(UTF-8)에 U+FFFD 로 들어간다 — 그 모양(toWellFormed)으로 비교한다 */
  compose.push({ text: t, m, max: 200, out: missed.composeReason(t, m, 200).toWellFormed() });
const splits = [null, "", "abc", ...compose.map((c) => c.out), "⟦미발송 오늘 10001건·어제 0건·확인불가 0건 — 자동 재발송 안 함⟧", "a ⟦미발송 오늘 007건·어제 0건·확인불가 0건 — 자동 재발송 안 함⟧ b"]
  .map((s) => ({ in: s, out: missed.splitReason(s) }));
const parses = [{}, { 오늘미발송수: 1, 어제미발송수: 2, 오늘확인불가수: 3 }, { 오늘미발송수: 1 }, { 오늘미발송수: 1.5, 어제미발송수: 0, 오늘확인불가수: 0 },
  { 오늘미발송수: -1, 어제미발송수: 0, 오늘확인불가수: 0 }, { 오늘미발송수: null, 어제미발송수: 0, 오늘확인불가수: 0 }, [], "x", null]
  .map((a) => ({ in: a, out: missed.parseMissedCounts(a) }));

const misc = {
  byteLen: ["", "abc", "가나", "😀", "á"].map((s) => [s, rules.byteLen(s)]),
  isMobile: ["01012345678", "0101234567", "010123456", "011-1234-5678", "01512345678", "0191234567８"].map((s) => [s, rules.isMobile(s)]),
};

fs.writeFileSync(path.join(here, "rules-vectors.json"), JSON.stringify({ tplCases, pre, cc, compose, splits, parses, misc }, null, 1) + "\n");
console.log(`rules-vectors.json: 틀 ${tplCases.length} · 꼬리표 ${compose.length}/${splits.length}`);
