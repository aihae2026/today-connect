/*
 * 모듈 교체 뒤 [전체 내려받기] 바이트 동일 — 골든 해시 (2026-10-14 · web-adapt)
 *
 * 2026-10-14 index.html 의 인라인 엑셀 구현(2ca591b 판)으로 **교체 직전에** 같은 CLASSES·같은 시각(Date 고정)으로 만든
 *   xlsxBlob(fsCurrentSheets())  → 17,763 B · sha256 a80d7787dd523966944f8c545b5f9e893959605f7065d3eb89e26280f94ff526
 *   fsBuildFiles()(CSV 3 + 읽어주세요.txt, 동기화 시각 줄만 지움) → sha256 39df7282ee7ef811b9bfcf9139f79909480486a3b3e4ea596525c740aece0a26
 * 지금은 index.html 이 /tc-xlsx.js 를 싣고 CLASSES·XL_OPTS 를 넘겨 부른다. 그 결과가 위 해시와 같아야 한다 —
 * 같으면 "담당자가 받는 파일이 한 바이트도 안 바뀌었다" 가 증명된다. 다르면 모듈 또는 호출 어댑터가 어긋난 것이다.
 * (HD 머리글·X5 연도 날짜·"—" 칸·따옴표·쉼표·빈 회원번호가 모두 든 고정 데이터다.)
 *
 * 실행: node test/front-pc-mode-xlsx-bytes-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";

const GOLDEN_XLSX = "a80d7787dd523966944f8c545b5f9e893959605f7065d3eb89e26280f94ff526";
const GOLDEN_XLSX_BYTES = 17763;
const GOLDEN_FILES = "39df7282ee7ef811b9bfcf9139f79909480486a3b3e4ea596525c740aece0a26";

const XLSX_SRC = readFileSync(new URL("../deploy/tc-xlsx.js", import.meta.url), "utf8");
const FIXED = new Date(2026, 9, 13, 15, 30, 42).getTime();
const fixDate = (Base) => class extends Base { constructor(...a){ a.length ? super(...a) : super(FIXED); } static now(){ return FIXED; } };
const dom = loadAppDom({ url: "https://example.test/", beforeParse(w){ w.Blob = globalThis.Blob; IMPL.win(w); w.eval(XLSX_SRC); } });
const w = dom.window; w.Date = fixDate(w.Date);

const ISO = ["2025-12-08", "2025-12-15", "2025-12-22", "2025-12-29", "2026-01-05", "2026-01-12"];
const LAB = ["12/8(월)", "12/15(월)", "12/22(월)", "12/29(월)", "1/5(월)", "1/12(월)"];
w.__test = [
  { id: "k1", name: "노래교실", day: "월", time: "10:00-11:00", place: "3층 강당", tch: "박OO", mgr: "김OO", cap: 15, cur: 5, dates: LAB.slice(), _iso: ISO.slice(),
    rows: [{ name: "김민수", memberNo: "000123", tail: "", hist: ["", "", "", "출석", "", ""] }, { name: "이영희", memberNo: "000124", tail: "", hist: ["", "", "", "", "", ""] }] },
  { id: "k2", name: "체조교실", day: "화", time: "14:00-15:00", place: "", tch: "", mgr: "", cap: 12, cur: 5, dates: ["—", "12/16(화)", "12/23(화)", "12/30(화)", "1/6(화)", "1/13(화)"],
    _iso: ["", "2025-12-16", "2025-12-23", "2025-12-30", "2026-01-06", "2026-01-13"],
    rows: [{ name: "박 \"따옴표\" 씨", memberNo: "", tail: "", hist: ["출석", "", "", "", "", ""] }, { name: "최O,쉼표", memberNo: "000200", tail: "", hist: ["", "결석", "", "", "", "공결"] }] },
];
w.eval("CLASSES = window.__test");
w.eval("ME = { institution:{ name:'테스트기관', domain:'test.example' } }");

let pass = 0, fail = 0;
const ok = (c, m, d = "") => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m + (d ? "  → " + d : "")); } };

console.log("\n▌[전체 내려받기] 바이트 — 교체 전 인라인 구현의 골든 해시와 비교");
const blob = w.eval("xlsxBlob(fsCurrentSheets(CLASSES, XL_OPTS))");      /* wbExportNow 가 부르는 그 모양 */
const buf = Buffer.from(await blob.arrayBuffer());
const sha = createHash("sha256").update(buf).digest("hex");
ok(buf.length === GOLDEN_XLSX_BYTES, `크기 ${GOLDEN_XLSX_BYTES}B`, String(buf.length));
ok(sha === GOLDEN_XLSX, "★ sha256 동일(인라인 구현 == 모듈 경유)", sha);

console.log("\n▌폴더 CSV 세 개 + 읽어주세요.txt — 골든 해시와 비교");
const files = w.eval("fsBuildFiles(CLASSES, xlBuildOpts())");
const h2 = createHash("sha256");
for (const [n, t] of files) h2.update(n).update("\0").update(t.replace(/마지막 동기화: .*/, "마지막 동기화: X")).update("\0");
const sha2 = h2.digest("hex");
ok(files.length === 4 && files.map((f) => f[0]).join() === "수업.csv,참여자.csv,출결.csv,읽어주세요.txt", "파일 네 개·이름 동일", files.map((f) => f[0]).join());
ok(sha2 === GOLDEN_FILES, "★ sha256 동일", sha2);
ok(/최근 6회차만/.test(files[3][1]) && /기관: 테스트기관/.test(files[3][1]), "읽어주세요.txt 에 회차 수(SHEET_COLS)·기관명이 들어간다");

console.log(`\n${fail ? "✗" : "✓"} front-pc-mode-xlsx-bytes: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
