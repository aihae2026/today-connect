/*
 * 공유 모듈 deploy/tc-xlsx.js 단독 회귀 — 2026-10-13 PC 원본 전환(excel-pc)
 *
 * front-excel-patch-test.mjs 가 index.html 에 대해 지키는 왕복(X3·X5)을 **모듈에 대해** 그대로 지킨다.
 * (동치 — 두 구현이 같은 바이트를 내는가 — 는 front-xlsx-module-equiv-test.mjs 가 본다.)
 *  X3 CSV 수식 주입 — = + - @ 탭 CR 로 시작하는 글자 값에 ' 접두, 숫자는 그대로, 되읽기(csvUnguard)에서 벗긴다(대칭)
 *  X5 [출결] 날짜에 연도가 들어간다 · 옛 파일(연도 없음)도 읽힌다 · "—" 칸이 bad/삭제로 번지지 않는다
 *  + 한글·앞자리 0·따옴표 왕복 · 브라우저(전역)·Node(CJS/ESM) 양쪽 로드 · Node 용 miniXml · 의존성 0
 *
 * 실행: node test/front-xlsx-module-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { JSDOM } from "../backend-base/node_modules/jsdom/lib/api.js";
import XEsm from "../deploy/tc-xlsx.js";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODULE_PATH = path.join(ROOT, "deploy/tc-xlsx.js");
const X = require(MODULE_PATH);
const { HD, SH } = X;

let pass = 0, fail = 0;
const section = (t) => console.log("\n▌" + t);
const ok = (c, m, detail = "") => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m + (detail ? "  → " + detail : "")); } };
const guard = async (fn) => { try { await fn(); } catch (e) { fail++; console.log("  ✗ 구역이 예외로 멈춤 — " + (e && e.stack || e)); } };
const safe = async (fn) => { try { return await fn(); } catch (e) { return { __err: String(e && e.message || e) }; } };

const ISO = ["2025-12-08", "2025-12-15", "2025-12-22", "2025-12-29", "2026-01-05", "2026-01-12"];
const LAB = ["12/8(월)", "12/15(월)", "12/22(월)", "12/29(월)", "1/5(월)", "1/12(월)"];
const baseClasses = () => [
  { id: "k1", name: "노래교실", day: "월", time: "10:00-11:00", place: "3층 강당", tch: "박OO", mgr: "김OO", cap: 15,
    cur: 5, dates: LAB.slice(), _iso: ISO.slice(),
    rows: [{ name: "김민수", memberNo: "000123", tail: "", hist: ["", "", "", "출석", "", ""] },
           { name: "이영희", memberNo: "000124", tail: "", hist: ["", "", "", "", "", ""] }] },
];
/* 우리 CSV 를 다시 자르는 최소 절단기(쉼표·따옴표) — 시험용. 앱의 splitTable 은 모듈 범위가 아니다. */
const cutCsv = (text) => text.replace(/^﻿/, "").split(/\r\n/).filter(Boolean).map((line) => {
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur); return out;
});

section("0. 로드 — 의존성 0 · Node CJS/ESM · 브라우저 전역");
await guard(async () => {
  const src = readFileSync(MODULE_PATH, "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "");   /* 주석을 뺀 코드만 본다 */
  ok(!/require\((?!"node:zlib")/.test(code) && !/\bimport\s/.test(code) && !/https?:\/\/cdn/.test(code), "★ 외부 의존성·CDN 없음(require 는 node:zlib 만)");
  ok(XEsm === X && typeof X.fsPlanFromWorkbook === "function", "ESM default import 와 CJS require 가 같은 객체");
  const dom = new JSDOM("<!doctype html>", { runScripts: "outside-only" });
  const w = dom.window;
  w.eval(src);   /* 실제 배포는 script src 로 싣는다 — 여기서는 같은 창 전역에서 평가 */
  ok(w.TcXlsx && typeof w.TcXlsx.xlsxParse === "function", "브라우저 — window.TcXlsx");
  ok(typeof w.xlsxParse === "function" && typeof w.csvCell === "function" && w.HD && w.HD.cls[0] === "수업ID", "★ 브라우저 — index.html 과 같은 이름의 전역(xlsxParse·csvCell·HD …)");
  const names = ["crc32","zipStore","zipRead","zipText","xlCanInflate","xesc","safeSheetName","sheetXml","xlsxBlob","xlsxParse","xlsxRows","sheetObjs",
    "csvCell","csvUnguard","toCsv","fsRows","fsBuildFiles","fsCurrentSheets","fsBackupName","fsBackupNameUnique","fsBackupSheet",
    "fsNum","fsTimeFromSheet","fsTimeStart","fsSame","fsAttDateKey","fsPlanTotal","fsPlanFromWorkbook"];
  ok(names.every((n) => typeof X[n] === "function" && typeof w[n] === "function"), "export 목록 — 함수 " + names.length + "개 양쪽 모두");
  ok(["BOM","HD","SH","XLSX_FILE","BACKUP_PREFIX","BACKUP_KEEP","WD_KR","ATT_OK","XL_INFLATE_MSG"].every((n) => n in X && n in w), "export 목록 — 상수");
  /* 브라우저 전역의 xlsxBlob 도 같은 바이트(zip 헤더 시각을 고정) */
  const at = new Date(2026, 9, 13, 9, 0, 0);
  const a = Buffer.from(await w.xlsxBlob([{ name: "수업", rows: [HD.cls] }], at).arrayBuffer()), b = Buffer.from(await X.xlsxBlob([{ name: "수업", rows: [HD.cls] }], at).arrayBuffer());
  ok(a.equals(b), "브라우저 전역 xlsxBlob 과 Node xlsxBlob 바이트 동일");
  ok(X.xlCanInflate() === true, "Node — zlib 경로로 압축 해제 가능");
});

section("X5. [출결] 날짜에 연도가 들어가고, 다시 읽어도 같은 열을 가리킨다");
await guard(async () => {
  const cls = baseClasses();
  const sheets = X.fsCurrentSheets(cls);
  const att = sheets.find((s) => s.name === SH.att).rows;
  ok(att[1][0] === "2025-12-08(월)", "★ 첫 회차 날짜가 연도 포함 \"2025-12-08(월)\"", JSON.stringify(att[1]));
  ok(att.slice(1).every((r) => /^\d{4}-\d{2}-\d{2}\(.\)$/.test(r[0])), "모든 출결 줄의 날짜에 연도가 있다");
  ok(!JSON.stringify(sheets).includes("tail"), "전화번호(tail)는 시트에 나가지 않는다");

  const back = await X.xlsxParse(await X.xlsxBlob(sheets).arrayBuffer());
  const mem = X.sheetObjs(back.get(SH.mem), HD.mem);
  const at = X.sheetObjs(back.get(SH.att), HD.att);
  ok(mem[0]["회원번호"] === "000123", "왕복 — 회원번호 앞자리 0 이 산다", mem[0]["회원번호"]);
  ok(mem[1]["이름"] === "이영희" && X.sheetObjs(back.get(SH.cls), HD.cls)[0]["장소"] === "3층 강당", "왕복 — 한글이 깨지지 않는다");
  ok(at[4]["날짜"] === "2026-01-05(월)", "왕복 — 연도 날짜 문자열 그대로", at[4]["날짜"]);

  let plan = X.fsPlanFromWorkbook(back, cls);
  ok(X.fsPlanTotal(plan) === 0 && plan.bad.length === 0 && plan.clsDel.length === 0, "안 고친 파일 — 변경 0 · 읽지 못한 줄 0 · 삭제 후보 0", JSON.stringify(plan.bad));

  const rows = back.get(SH.att).map((r) => r.slice());
  const i = rows.findIndex((r) => r[0] === "2026-01-05(월)" && r[4] === "000124");
  rows[i][6] = "결석";
  plan = X.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), cls);
  ok(plan.att.length === 1 && plan.att[0].round === 5, "★ 연도 날짜로 정확한 열(5번째)을 찾는다", JSON.stringify(plan.att));

  rows[i][0] = "2025-01-05(일)";
  plan = X.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), cls);
  ok(plan.att.length === 0 && plan.bad.some((b) => /2025-01-05/.test(b)), "다른 해 같은 월-일은 열에 붙이지 않는다", JSON.stringify(plan.bad));

  rows[i][0] = "1/5(월)";
  plan = X.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), cls);
  ok(plan.att.length === 1 && plan.att[0].round === 5, "옛 파일(\"1/5(월)\")도 월-일로 같은 열을 찾는다", JSON.stringify(plan.att));

  rows[i][0] = "46027";   /* 엑셀 날짜 일련번호 = 2026-01-05 */
  plan = X.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), cls);
  ok(plan.att.length === 1 && plan.att[0].round === 5, "엑셀 날짜 일련번호(46027)도 같은 열", JSON.stringify(plan.att));

  rows[i][6] = "지각";
  plan = X.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), cls);
  ok(plan.att.length === 0 && plan.bad.some((b) => /출석\/결석\/공결/.test(b)), "상태값 검증 — 모르는 값은 저장하지 않는다", JSON.stringify(plan.bad));
});

section("X5. 날짜 없는 \"—\" 칸이 bad·삭제로 번지지 않는다");
await guard(async () => {
  const cls = baseClasses();
  cls[0].dates[0] = "—"; cls[0]._iso[0] = "";
  cls[0].rows[0].hist[0] = "출석";
  const sheets = X.fsCurrentSheets(cls);
  const att = sheets.find((s) => s.name === SH.att).rows;
  ok(att.some((r) => r[0] === "—"), "날짜 없는 칸은 \"—\" 로 나간다");
  const back = await X.xlsxParse(await X.xlsxBlob(sheets).arrayBuffer());
  let plan = X.fsPlanFromWorkbook(back, cls);
  ok(plan.bad.length === 0, "★ 내보낸 그대로의 \"—\" 줄은 읽지 못한 줄로 잡히지 않는다", JSON.stringify(plan.bad));
  ok(X.fsPlanTotal(plan) === 0 && plan.clsDel.length === 0, "변경·삭제 후보도 없다");
  const rows = back.get(SH.att).map((r) => r.slice());
  const i = rows.findIndex((r) => r[0] === "—" && r[4] === "000124");
  rows[i][6] = "결석";
  plan = X.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), cls);
  ok(plan.att.length === 0 && plan.bad.some((b) => /날짜가 없는 칸/.test(b)), "새로 적은 상태는 저장하지 않고 이유를 알린다", JSON.stringify(plan.bad));
  ok(plan.memDel.length === 0 && plan.clsDel.length === 0, "삭제로 해석하지 않는다");
});

section("X3. CSV 수식 주입 방어 + 되읽기 왕복(대칭)");
await guard(async () => {
  const c = X.csvCell;
  ok(c("=1+1") === "'=1+1", "★ = 로 시작 → 접두", c("=1+1"));
  ok(c("+82 10") === "'+82 10" && c("@SUM(A1)") === "'@SUM(A1)" && c("-1+2") === "'-1+2", "+ @ 연산 섞인 - → 접두");
  ok(c("\tx").startsWith("'"), "탭으로 시작 → 접두");
  ok(c("\rx").startsWith("\"'"), "CR 로 시작 → 접두(+따옴표)", JSON.stringify(c("\rx")));
  ok(c(-3) === "-3" && c("-5") === "-5" && c("+1") === "+1" && c("-1.5") === "-1.5", "음수·부호 숫자는 그대로");
  ok(c("홍길동") === "홍길동" && c("a,b") === "\"a,b\"" && c("10:00-11:00") === "10:00-11:00", "보통 값은 그대로");

  const csv = X.toCsv(HD.mem, [["000123", "=1+1", "k1", "@노래"], ["000124", "-홍길동", "k1", "노래교실"]]);
  ok(csv.startsWith("﻿") && csv.includes("\r\n"), "BOM + CRLF");
  const t = cutCsv(X.csvUnguard(csv));
  ok(t[1][1] === "=1+1" && t[1][3] === "@노래" && t[2][1] === "-홍길동", "★ 이 앱이 다시 읽으면 접두가 벗겨진다", JSON.stringify(t));
  ok(t[1][0] === "000123", "회원번호 앞자리 0 그대로", t[1][0]);

  const rows = [["000101", "'abc", "k1", "'"], ["000102", "'", "k1", "-"], ["000103", "'=x", "k1", "=a"],
                ["000104", "x", "k1", "@b"], ["000105", "+c", "k1", "=d"]];
  const back = cutCsv(X.csvUnguard(X.toCsv(HD.mem, rows))).slice(1);
  ok(back[0][1] === "'abc" && back[0][3] === "'", "★ 'abc · 마지막 열의 ' 단독은 그대로", JSON.stringify(back[0]));
  ok(back[1][1] === "'" && back[1][3] === "-", "★ 가운데 ' 단독 그대로 · 마지막 열 \"-\" 왕복", JSON.stringify(back[1]));
  ok(back[2][1] === "'=x" && back[2][3] === "=a", "★ 원래 '= 로 시작한 값도 왕복(대칭)", JSON.stringify(back[2]));
  ok(back[3][3] === "@b" && back[4][1] === "+c" && back[4][3] === "=d", "★ 3·4·5행에서도 벗긴다(여러 줄)", JSON.stringify(back.slice(3)));
  const first = cutCsv(X.csvUnguard(X.toCsv(HD.mem, [["=9", "a", "k1", "x"], ["@8", "b", "k1", "x"], ["+7", "c", "k1", "x"]]))).slice(1).map((r) => r[0]);
  ok(first.join("|") === "=9|@8|+7", "★ 2·3행의 첫 칸에서도 벗긴다(m 플래그)", JSON.stringify(first));
  const cr = cutCsv(X.csvUnguard(X.toCsv(HD.att, [["\rx", 1, "k1", "n", "000123", "n", "출석"]]))).slice(1);
  ok(cr[0][0] === "\rx", "CR 로 시작한 값(따옴표 안)도 왕복", JSON.stringify(cr[0][0]));
  const other = "이름,메모\r\n홍길동,'=x\r\n";
  ok(X.csvUnguard(other) === other, "★ 이 앱이 만들지 않은 CSV 의 ' 는 벗기지 않는다");
  for (const h of ["cls", "mem", "att"]) ok(X.csvUnguard(X.toCsv(HD[h], [["=x"]])).includes("\r\n=x"), "머리글 " + h + " 인 CSV 는 벗긴다");
});

section("Node 용 miniXml — DOMParser 없이 OOXML 을 읽는다");
await guard(async () => {
  const d = X.miniXml('<?xml version="1.0"?><!-- c --><a x="1" y=\'q&quot;\'><b>&lt;&amp;&#44608;&#xC2DC;</b><![CDATA[<raw>]]><c/><b>2</b></a>');
  const a = d.getElementsByTagName("a")[0];
  ok(a.getAttribute("x") === "1" && a.getAttribute("y") === 'q"' && a.getAttribute("z") === null, "속성·엔티티·없는 속성 null");
  ok(a.getElementsByTagName("b").length === 2 && a.getElementsByTagName("b")[0].textContent === "<&김시", "자식 탐색·텍스트 엔티티·숫자 참조");
  ok(a.textContent === "<&김시<raw>2", "CDATA 포함 textContent", a.textContent);
  ok(d.getElementsByTagName("r:id").length === 0, "접두 이름은 그대로 비교한다");
  for (const bad of ["<a><b></a>", "<a>", "x", "<a></b>", ""]) {
    const r = await safe(() => X.miniXml(bad));
    ok(r && r.__err, "깨진 XML 은 던진다: " + JSON.stringify(bad), JSON.stringify(r));
  }
  const r = await safe(() => X.parseXml("<a><b></a>", "xl/x.xml"));
  ok(r.__err && /읽지 못했습니다\(xl\/x\.xml\)/.test(r.__err), "parseXml 은 index.html 과 같은 문구로 바꾼다", r.__err);
});

section("백업 시트 묶음(fsWorkbookSheets) — 직전 내용을 남기고 BACKUP_KEEP 장만 이어 싣는다");
await guard(async () => {
  const cur = X.fsCurrentSheets(baseClasses());
  const at = new Date(2026, 8, 2, 15, 30);
  let r = X.fsWorkbookSheets(cur, null, at);
  ok(r.backupName === null && r.sheets.length === 3, "첫 쓰기 — 백업 없음");
  const old = new Map([[SH.cls, [HD.cls, ["k1", "옛이름"]]], [SH.mem, [HD.mem]], [SH.att, [HD.att]]]);
  for (let i = 0; i < 15; i++) old.set(`${X.BACKUP_PREFIX}08-${String(i + 1).padStart(2, "0")} 10시00분`, [["x"]]);
  r = X.fsWorkbookSheets(cur, old, at);
  ok(r.backupName === "백업 09-02 15시30분" && r.sheets[3].name === r.backupName, "이번 백업이 현재본 바로 뒤", r.backupName);
  ok(r.sheets.length === 3 + X.BACKUP_KEEP, "백업은 BACKUP_KEEP 장까지", String(r.sheets.length));
  ok(JSON.stringify(r.sheets[3].rows).includes("옛이름"), "백업 시트에 직전 내용이 들어 있다");
  old.set("백업 09-02 15시30분", [["y"]]);
  r = X.fsWorkbookSheets(cur, old, at);
  ok(r.backupName === "백업 09-02 15시30분(2)" && r.sheets.slice(4).every((s) => old.has(s.name)), "같은 분 안의 재동기화 — 새 것이 (2), 옛 시트는 개명되지 않는다");
});

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail === 0 ? 0 : 1);
