/*
 * 엑셀 저장·가져오기 결함 회귀 테스트 — 2026-10-13 패치팀(excel-patcher)
 *
 * 지키는 것 (X1 의 실브라우저 분기는 front-excel-download-browser-test.mjs 가 본다):
 *  X2 [전체 내려받기] 가 서버 최신 내용을 **먼저** 받고 그 내용으로 파일을 만든다
 *  X3 CSV 수식 주입 — = + - @ 로 시작하는 글자 값에 작은따옴표 접두, 숫자는 그대로, 되읽기에서 벗긴다
 *  X4 압축 해제 불가 브라우저에서 올리기 전에 안내 · 30MB 상한
 *  X5 [출결] 날짜에 연도가 들어간다 · 옛 파일(연도 없음)도 읽힌다 · "—" 칸이 bad/삭제로 번지지 않는다
 *  + 만든 xlsx 를 다시 읽어 한글·앞자리 0·연도 날짜가 왕복되는지
 *
 * 실행: node test/front-excel-patch-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import { readFileSync } from "node:fs";
import { loadAppDom } from "../backend-base/tools/lib/load-app.mjs";
/* ★ 2026-10-14 web-adapt — 엑셀 구현이 /tc-xlsx.js 로 옮겨졌다. jsdom 로더는 <script src> 를 받지 않으므로 창에 직접 싣는다. */
const XLSX_SRC = readFileSync(new URL("../deploy/tc-xlsx.js", import.meta.url), "utf8");

/* 모듈 시그니처 — index.html 호출부와 같은 모양(전역 CLASSES + XL_OPTS). */
const CUR = () => w.eval("CLASSES"), OPTS = () => w.eval("XL_OPTS");
const dom = loadAppDom({
  url: "https://example.test/",
  beforeParse(w) {
    w.DecompressionStream = globalThis.DecompressionStream;
    w.Response = globalThis.Response;
    w.Blob = globalThis.Blob;
    IMPL.win(w); w.eval(XLSX_SRC);
    /* Blob 을 Node 것으로 바꿨으므로 FileReader 도 그 Blob 을 읽게 맞춘다(jsdom 것은 jsdom Blob 만 받는다). */
    w.FileReader = class { readAsArrayBuffer(b) { b.arrayBuffer().then((buf) => { this.result = buf; this.onload && this.onload(); },
                                                                   () => this.onerror && this.onerror()); } };
  },
});
const w = dom.window;
const G = (expr) => w.eval(expr);
const $ = (id) => w.document.getElementById(id);
const HD = G("HD"), SH = G("SH");
const setClasses = (list) => { w.__test = list; w.eval("CLASSES = window.__test"); };

let pass = 0, fail = 0;
const section = (t) => console.log("\n▌" + t);
const ok = (c, m, detail = "") => {
  if (c) { pass++; console.log("  ✓ " + m); }
  else { fail++; console.log("  ✗ " + m + (detail ? "  → " + detail : "")); }
};
/* 한 구역이 터져도 다음 구역은 돈다 — 고치기 전 코드에서 결함마다 따로 실패를 보려고(변이 확인). */
const guard = async (fn) => { try { await fn(); } catch (e) { fail++; console.log("  ✗ 구역이 예외로 멈춤 — " + (e && e.message || e)); } };
const safe = async (fn) => { try { return await fn(); } catch (e) { return { __err: String(e && e.message || e) }; } };

/* 연말연시를 걸친 6주 창 — 월-일만으로는 해를 구분할 수 없는 자리 */
const ISO = ["2025-12-08", "2025-12-15", "2025-12-22", "2025-12-29", "2026-01-05", "2026-01-12"];
const LAB = ["12/8(월)", "12/15(월)", "12/22(월)", "12/29(월)", "1/5(월)", "1/12(월)"];
const baseClasses = () => [
  { id: "k1", name: "노래교실", day: "월", time: "10:00-11:00", place: "3층 강당", tch: "박OO", mgr: "김OO", cap: 15,
    cur: 5, dates: LAB.slice(), _iso: ISO.slice(),
    rows: [{ name: "김민수", memberNo: "000123", tail: "", hist: ["", "", "", "출석", "", ""] },
           { name: "이영희", memberNo: "000124", tail: "", hist: ["", "", "", "", "", ""] }] },
];

// ── X5 + 왕복 ───────────────────────────────────────────────────────────────
section("X5. [출결] 날짜에 연도가 들어가고, 다시 읽어도 같은 열을 가리킨다");
setClasses(baseClasses());
await guard(async () => {
  const sheets = w.fsCurrentSheets(CUR(), OPTS());
  const att = sheets.find((s) => s.name === SH.att).rows;
  ok(att[1][0] === "2025-12-08(월)", "★ 첫 회차 날짜가 연도 포함 \"2025-12-08(월)\"", JSON.stringify(att[1]));
  ok(att.slice(1).every((r) => /^\d{4}-\d{2}-\d{2}\(.\)$/.test(r[0])), "모든 출결 줄의 날짜에 연도가 있다");

  const back = await w.xlsxParse(await w.xlsxBlob(sheets).arrayBuffer());
  const mem = w.sheetObjs(back.get(SH.mem), HD.mem);
  const at = w.sheetObjs(back.get(SH.att), HD.att);
  ok(mem[0]["회원번호"] === "000123", "왕복 — 회원번호 앞자리 0 이 산다", mem[0]["회원번호"]);
  ok(mem[1]["이름"] === "이영희" && w.sheetObjs(back.get(SH.cls), HD.cls)[0]["장소"] === "3층 강당", "왕복 — 한글이 깨지지 않는다");
  ok(at[4]["날짜"] === "2026-01-05(월)", "왕복 — 연도 날짜 문자열 그대로", at[4]["날짜"]);

  /* 아무것도 안 고친 파일은 변경안이 0 이어야 한다 */
  let plan = w.fsPlanFromWorkbook(back, CUR(), OPTS());
  ok(G("fsPlanTotal")(plan) === 0 && plan.bad.length === 0, "안 고친 파일 — 변경 0 · 읽지 못한 줄 0", JSON.stringify(plan.bad));

  /* 2026-01-05 칸을 결석으로 고친다 → 5번째 열 */
  const rows = back.get(SH.att).map((r) => r.slice());
  const i = rows.findIndex((r) => r[0] === "2026-01-05(월)" && r[4] === "000124");
  rows[i][6] = "결석";
  plan = w.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), CUR(), OPTS());
  ok(plan.att.length === 1 && plan.att[0].round === 5, "★ 연도 날짜로 정확한 열(5번째)을 찾는다", JSON.stringify(plan.att));

  /* 다른 해의 같은 월-일 — 연도가 있으면 붙지 않고 사람에게 보인다 */
  rows[i][0] = "2025-01-05(일)";
  plan = w.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), CUR(), OPTS());
  ok(plan.att.length === 0 && plan.bad.some((b) => /2025-01-05/.test(b)), "다른 해 같은 월-일은 열에 붙이지 않는다", JSON.stringify(plan.bad));

  /* 옛 파일(연도 없음 "1/5(월)")도 계속 읽힌다 */
  rows[i][0] = "1/5(월)";
  plan = w.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), CUR(), OPTS());
  ok(plan.att.length === 1 && plan.att[0].round === 5, "옛 파일(\"1/5(월)\")도 월-일로 같은 열을 찾는다", JSON.stringify(plan.att));
});

section("X5. 날짜 없는 \"—\" 칸이 bad·삭제로 번지지 않는다");
await guard(async () => {
  const cls = baseClasses();
  cls[0].dates[0] = "—"; cls[0]._iso[0] = "";
  cls[0].rows[0].hist[0] = "출석";            /* 데모 데이터처럼 날짜 없는 칸에 값이 남은 경우 */
  setClasses(cls);
  const sheets = w.fsCurrentSheets(CUR(), OPTS());
  const att = sheets.find((s) => s.name === SH.att).rows;
  ok(att.some((r) => r[0] === "—"), "날짜 없는 칸은 \"—\" 로 나간다");
  const back = await w.xlsxParse(await w.xlsxBlob(sheets).arrayBuffer());
  let plan = w.fsPlanFromWorkbook(back, CUR(), OPTS());
  ok(plan.bad.length === 0, "★ 내보낸 그대로의 \"—\" 줄은 읽지 못한 줄로 잡히지 않는다", JSON.stringify(plan.bad));
  ok(G("fsPlanTotal")(plan) === 0 && plan.clsDel.length === 0, "변경·삭제 후보도 없다");

  const rows = back.get(SH.att).map((r) => r.slice());
  const i = rows.findIndex((r) => r[0] === "—" && r[4] === "000124");
  rows[i][6] = "결석";                          /* 사람이 날짜 없는 칸에 상태를 적었다 */
  plan = w.fsPlanFromWorkbook(new Map([...back, [SH.att, rows]]), CUR(), OPTS());
  ok(plan.att.length === 0 && plan.bad.some((b) => /날짜가 없는 칸/.test(b)), "새로 적은 상태는 저장하지 않고 이유를 알린다", JSON.stringify(plan.bad));
  ok(plan.memDel.length === 0 && plan.clsDel.length === 0, "삭제로 해석하지 않는다");
});

// ── X3 ─────────────────────────────────────────────────────────────────────
section("X3. CSV 수식 주입 방어 + 되읽기 왕복");
await guard(async () => {
  const c = w.csvCell;
  ok(c("=1+1") === "'=1+1", "★ = 로 시작 → 접두", c("=1+1"));
  ok(c("+82 10") === "'+82 10" && c("@SUM(A1)") === "'@SUM(A1)" && c("-1+2") === "'-1+2", "+ @ 연산 섞인 - → 접두");
  ok(c("\tx").startsWith("'"), "탭으로 시작 → 접두");
  ok(c("\rx").startsWith("\"'"), "CR 로 시작 → 접두(+따옴표)", JSON.stringify(c("\rx")));
  ok(c(-3) === "-3" && c("-5") === "-5" && c("+1") === "+1" && c("-1.5") === "-1.5", "음수·부호 숫자는 그대로");
  ok(c("홍길동") === "홍길동" && c("a,b") === "\"a,b\"" && c("10:00-11:00") === "10:00-11:00", "보통 값은 그대로");

  const csv = w.toCsv(HD.mem, [["000123", "=1+1", "k1", "@노래"], ["000124", "-홍길동", "k1", "노래교실"]]);
  const got = await new Promise((res) => w.readTableFile(new w.Blob([csv]), (t) => res(t), (e) => res("ERR " + e)));
  const t = w.splitTable(got);
  const r1 = t.cut(t.lines[1]), r2 = t.cut(t.lines[2]);
  ok(r1[1] === "=1+1" && r1[3] === "@노래" && r2[1] === "-홍길동", "★ 이 앱이 다시 읽으면 접두가 벗겨진다", JSON.stringify([r1, r2]));
  ok(r1[0] === "000123", "회원번호 앞자리 0 그대로", r1[0]);

  /* 검수 #6 — 정상 ' 는 지키고, 여러 줄 모두에서 벗긴다(m 플래그) */
  const rd = (csvText) => new Promise((res) => w.readTableFile(new w.Blob([csvText]), (t) => res(t), (e) => res("ERR " + e)));
  const rows = [["000101", "'abc", "k1", "'"], ["000102", "'", "k1", "-"], ["000103", "'=x", "k1", "=a"],
                ["000104", "x", "k1", "@b"], ["000105", "+c", "k1", "=d"]];
  const t2 = w.splitTable(await rd(w.toCsv(HD.mem, rows)));
  const back = t2.lines.slice(1).map((l) => t2.cut(l));
  ok(back[0][1] === "'abc" && back[0][3] === "'", "★ 'abc · 마지막 열의 ' 단독은 그대로", JSON.stringify(back[0]));
  ok(back[1][1] === "'" && back[1][3] === "-", "★ 가운데 ' 단독 그대로 · 마지막 열 \"-\" 왕복", JSON.stringify(back[1]));
  ok(back[2][1] === "'=x" && back[2][3] === "=a", "★ 원래 '= 로 시작한 값도 왕복(대칭)", JSON.stringify(back[2]));
  ok(back[3][3] === "@b" && back[4][1] === "+c" && back[4][3] === "=d", "★ 3·4·5행에서도 벗긴다(여러 줄)", JSON.stringify(back.slice(3)));

  /* 줄 첫 칸(쉼표 앞이 없는 자리)의 접두도 2행 이후까지 벗긴다 — 줄마다 ^ 가 맞아야 한다(m 플래그) */
  const t4 = w.splitTable(await rd(w.toCsv(HD.mem, [["=9", "a", "k1", "x"], ["@8", "b", "k1", "x"], ["+7", "c", "k1", "x"]])));
  const first = t4.lines.slice(1).map((l) => t4.cut(l)[0]);
  ok(first.join("|") === "=9|@8|+7", "★ 2·3행의 첫 칸에서도 벗긴다(m 플래그)", JSON.stringify(first));

  /* 남의 CSV(머리글이 HD 와 다름)는 손대지 않는다 */
  const other = "이름,메모\r\n홍길동,'=x\r\n";
  ok((await rd(other)).includes("'=x"), "★ 이 앱이 만들지 않은 CSV 의 ' 는 벗기지 않는다");

  /* CP949(EUC-KR) 로 저장된 같은 표 — 인코딩 대체 경로에서도 벗긴다 */
  const hex = "c8b8bff8b9f8c8a32cc0ccb8a72cbcf6bef749442cbcf6bef7b8ed0d0a3030303132332c273d312b312c6b312cb3ebb7a1b1b3bdc70d0a";
  const cp = new Uint8Array(hex.match(/../g).map((h) => parseInt(h, 16)));
  let warn = "";
  const txt = await new Promise((res) => w.readTableFile(new w.Blob([cp]), (t, wn) => { warn = wn; res(t); }, (e) => res("ERR " + e)));
  const t3 = w.splitTable(txt);
  const r3 = t3.cut(t3.lines[1]);
  ok(/CP949/.test(warn) && r3[1] === "=1+1" && r3[3] === "노래교실", "★ CP949 경로에서도 접두를 벗기고 한글이 읽힌다", JSON.stringify([warn.slice(0, 20), r3]));
});

// ── X4 ─────────────────────────────────────────────────────────────────────
section("X4. 압축 해제 불가 브라우저 · 파일 크기 상한");
await guard(async () => {
  const realDS = w.DecompressionStream;
  ok(typeof w.xlCanInflate === "function" && w.xlCanInflate() === true, "지원 브라우저에서는 true");

  /* Chrome 80~102 흉내 — 생성자는 있지만 deflate-raw 를 모른다 */
  w.DecompressionStream = function (fmt) { if (fmt === "deflate-raw") throw new TypeError("Unsupported format"); };
  ok(safe(() => w.xlCanInflate()) && w.xlCanInflate() === false, "★ deflate-raw 를 모르는 판은 false");
  const zr = await safe(() => w.zipText({ method: 8, raw: new Uint8Array([3, 0]) }));
  ok(zr && zr.__err && /Safari|Chrome/.test(zr.__err) && !/Unsupported format/.test(zr.__err), "zipText 가 어느 브라우저를 쓰라고 말한다", zr && zr.__err);

  let clicked = 0;
  const inp = $("wbFile"); const realClick = inp.click; inp.click = () => { clicked++; };
  await safe(() => w.wbPickFile());
  ok(clicked === 0 && /Chrome|Safari/.test($("wbErr").textContent), "★ 올리기 전에(파일 창을 열기 전에) 안내하고 멈춘다", $("wbErr").textContent);
  w.DecompressionStream = undefined;
  ok(w.xlCanInflate() === false, "DecompressionStream 자체가 없어도 false");
  w.DecompressionStream = realDS;
  await safe(() => w.wbPickFile());
  ok(clicked === 1, "지원 브라우저에서는 파일 창을 연다");
  inp.click = realClick;

  let read = 0;
  const big = { name: "큰파일.xlsx", size: 31 * 1024 * 1024, arrayBuffer: async () => { read++; return new ArrayBuffer(0); } };
  await safe(() => w.wbImportFile(big));
  ok(read === 0 && /너무 큽니다/.test($("wbErr").textContent), "★ 30MB 를 넘으면 읽지 않고 알린다", $("wbErr").textContent);
  ok(G("WB_MAX_BYTES") === 30 * 1024 * 1024, "상한은 30MB");
});

section("X4. [파일 올리기] 버튼이 지원 검사(wbPickFile)를 거친다 — 클릭 배선");
await guard(async () => {
  let called = 0, clicked = 0;
  const real = w.wbPickFile;
  w.wbPickFile = () => { called++; };
  $("wbPick").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  w.wbPickFile = real;
  ok(called === 1, "★ #wbPick 클릭 → wbPickFile()", String(called));
  const inp = $("wbFile"); const rc = inp.click; inp.click = () => { clicked++; };
  w.DecompressionStream = undefined;
  $("wbPick").dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  w.DecompressionStream = globalThis.DecompressionStream;
  inp.click = rc;
  ok(clicked === 0, "미지원 브라우저에서 #wbPick 클릭은 파일 창을 열지 않는다");
});

// ── X2 ─────────────────────────────────────────────────────────────────────
section("X2. [전체 내려받기] 는 서버 최신 내용을 먼저 받는다");
await guard(async () => {
  setClasses(baseClasses());
  const SERVER = G("SERVER");
  const saved = { on: SERVER.on, token: SERVER.token };
  SERVER.on = true; SERVER.token = "test-token";
  const realLoad = w.loadFromServer, realDl = w.downloadBlob;
  let loads = 0, lockedDuring = null, got = null;
  w.loadFromServer = async () => {
    loads++;
    lockedDuring = $("wbExport").disabled;
    const fresh = baseClasses();
    fresh[0].rows.push({ name: "박새로", memberNo: "000125", tail: "", hist: ["", "", "", "", "", "결석"] });
    w.__test = fresh; w.eval("CLASSES = window.__test");
    return true;
  };
  w.downloadBlob = (blob, name) => { got = { blob, name }; return "download"; };
  await safe(() => w.wbExportNow());
  ok(loads === 1, "★ 내려받기 전에 loadFromServer 를 부른다", String(loads));
  ok(lockedDuring === true, "받는 동안 [전체 내려받기] 버튼이 잠긴다(두 번 눌림 방지)");
  let names = [];
  if (got) {
    const back = await w.xlsxParse(await got.blob.arrayBuffer());
    names = w.sheetObjs(back.get(SH.mem), HD.mem).map((m) => m["이름"]);
  }
  ok(names.includes("박새로"), "★ 파일에 서버에서 방금 받은 참여자가 들어 있다", JSON.stringify(names));
  ok(/내려받았습니다/.test($("wbMsg").textContent), "완료 문구", $("wbMsg").textContent);

  /* 서버를 못 받으면 막지 않되 동의창에 적는다 */
  let asked = "";
  const realConfirm = w.confirm;
  w.confirm = (m) => { asked = m; return true; };
  w.loadFromServer = async () => false;
  await safe(() => w.wbExportNow());
  ok(/최신 내용을 받지 못해/.test(asked), "갱신 실패 시 동의창에 화면 내용 기준임을 적는다", asked.slice(0, 60));

  /* 검수 #5 — loadFromServer 가 **throw** 해도 잠금이 풀리고 stale 로 고지한다 */
  asked = "";
  w.loadFromServer = async () => { throw new Error("network down"); };
  await safe(() => w.wbExportNow());
  ok($("wbExport").disabled === false && $("wbPick").disabled === false, "★ throw 뒤에도 버튼 잠금이 풀린다");
  ok(/최신 내용을 받지 못해/.test(asked), "★ throw 도 stale 로 동의창에 적는다", asked.slice(0, 60));
  ok(/화면 내용으로/.test($("wbMsg").textContent), "완료 문구에도 stale 고지", $("wbMsg").textContent);

  /* 검수 #3 — 공유 시트로 갈 기기에서는 동의창에 "메신저로 보내지 마십시오" 를 넣는다(전체·확인 내려받기 둘 다) */
  const realWill = w.dlWillShare;
  w.loadFromServer = async () => true;
  w.dlWillShare = () => true; asked = "";
  await safe(() => w.wbExportNow());
  ok(/메신저로 보내지 마십시오/.test(asked), "★ [전체 내려받기] 동의창 — 공유 기기면 메신저 주의", asked.slice(-80));
  w.dlWillShare = () => false; asked = "";
  await safe(() => w.wbExportNow());
  ok(asked && !/메신저/.test(asked), "공유 안 쓰는 기기에는 넣지 않는다");
  w.dlWillShare = () => true; asked = "";
  const realRows = w.vExportRows;
  w.vExportRows = () => ({ total: 1, sheets: [{ name: "확인목록", rows: [["이름"], ["김민수"]] }] });
  await safe(() => w.vExportNow());
  ok(/메신저로 보내지 마십시오/.test(asked), "★ [오늘의 확인 내려받기] 동의창에도 메신저 주의", asked.slice(-80));
  w.vExportRows = realRows; w.dlWillShare = realWill;
  w.confirm = realConfirm;

  w.loadFromServer = realLoad; w.downloadBlob = realDl;
  SERVER.on = saved.on; SERVER.token = saved.token;
});

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail === 0 ? 0 : 1);
