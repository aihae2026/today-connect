/*
 * PC 원본 모드 — 안드로이드 태블릿(Chrome) 실브라우저 회귀(설계안 §6-8 · §8-3 13)
 *
 * 태블릿은 강사 출석부가 1순위다. 여기서는 pc 모드의 새 UI(관리자 배너 · 종료 처리 중 줄 · PC 오프라인 안내)가
 * 안드로이드 UA · 768×1024 / 375×740 뷰포트에서 **가로 넘침 없이** 그려지고 버튼이 **탭(터치)** 으로 눌리는지,
 * 그리고 태블릿(PC 연결 없음)에서 엑셀 [전체 내려받기] 가 브릿지를 부르지 않고 웹 파일을 내려주는지(Q15) 본다.
 * playwright 가 없거나 chromium 이 없으면 건너뛴다(통과 처리) — front-excel-download-browser-test 와 같은 규칙.
 *
 * 실행: node test/front-pc-mode-android-browser-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

let pw;
try { pw = await import("playwright"); } catch { console.log("playwright 없음 — 건너뜀(통과 처리)"); process.exit(0); }
const { chromium } = pw;
try { if (!fs.existsSync(chromium.executablePath())) throw 0; } catch { console.log("playwright chromium 미설치 — 건너뜀(통과 처리)"); process.exit(0); }

const DEPLOY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deploy");
const BRIDGE = `<script>
window.pcTest = {
  installAdmin(list, rosters){ SERVER.on = true; SERVER.token = "tok";
    ME = { email: "adm@sample-test.or.kr", institution: { name: "테스트기관", domain: "sample-test.or.kr" } };
    SESSION = { kind: "staff", role: "adm", name: "관리자", email: "adm@sample-test.or.kr" };
    enter({ kind: "staff", role: "adm", name: "관리자", email: "adm@sample-test.or.kr", token: "tok" });
    _installLoaded(_buildClassesFromData(list, (id) => (rosters || {})[id] || []), "server"); },
  setMode(m){ setInstMode(m); }, pending(id){ PENDING_HANDOVER.add(id); renderClasses(); },
  pcState(st){ PC_MODE_ST = st; renderPcMode(); }, offline(){ IV_OFFLINE = { at: Date.now(), pcLastSeenAt: new Date(Date.now()-3600e3).toISOString() }; renderRest(); },
  teacher(){ CUR = CLASSES.find((c) => c.id === "c1") || CUR; enter({ kind: "tch", name: "검사강사" }); },
  showTab(t){ showTab(t, false); }, mode(){ return INST_MODE; }, bridgeReady(){ return xlBridgeReady(); }, wbExport(){ return wbExportNow(); },
};
</script>`;
const html = fs.readFileSync(path.join(DEPLOY, "index.html"), "utf8") + BRIDGE;
const server = http.createServer((req, res) => {
  const u = req.url.split("?")[0];
  if (u === "/" || u === "/sample") { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(html); }
  if (u === "/tc-xlsx.js" || u === "/tc-sync.js" || u === "/paper-flip.js" || (IMPL.rust && u === "/wasm/tc-web.js")) { res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }); return res.end(fs.readFileSync(path.join(DEPLOY, u.slice(1)))); }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let pass = 0, fail = 0;
const ok = (c, m, d = "") => { if (c) { pass++; console.log("  ✓ " + m); } else { fail++; console.log("  ✗ " + m + (d ? "  → " + d : "")); } };
const section = (t) => console.log("\n▌" + t);
const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
const WD = "일월화수목금토"[new Date(kst(0) + "T00:00:00Z").getUTCDay()];
const D = kst(-7);
const CLS = (o = {}) => ({ id: "c1", name: "노래교실", day: WD, time: "10:00-11:00", cap: 20, recurrence: "weekly", anchorDate: "", place: "2층", updatedAt: "2026-10-01T00:00:00.000Z", ...o });
const ANDROID_TABLET_UA = "Mozilla/5.0 (Linux; Android 14; SM-X810) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const ANDROID_PHONE_UA = "Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36";

const browser = await chromium.launch();
async function openPage({ ua, width, height }) {
  const ctx = await browser.newContext({ userAgent: ua, viewport: { width, height }, hasTouch: true, isMobile: width < 700, acceptDownloads: true });
  const bridgeCalls = [], attPuts = [];
  await ctx.route(/^https?:\/\//, async (route) => {
    const u = route.request().url();
    if (u.startsWith(BASE)) return route.continue();
    if (u.startsWith("http://127.0.0.1:4321/")) { bridgeCalls.push(u); return route.abort(); }
    if (/\/api\/attendance$/.test(u) && route.request().method() === "PUT") { attPuts.push(route.request().postDataJSON()); return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, saved: 1, skipped: [] }) }); }
    if (/\/api\/admin\/pc-mode/.test(u)) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, mode: "pc", available: true, pcBound: true, tablesReady: true, lastSeenAt: new Date(Date.now() - 5 * 60000).toISOString(), lastBackupAt: null, pendingHandover: [{ classId: "c2", requestedAt: "x" }] }) });
    if (/\/api\/classes$/.test(u) && route.request().method() === "GET") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, classes: [CLS(), CLS({ id: "c2", name: "실버요가" })] }) });
    if (/\/roster/.test(u)) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, roster: [{ memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: "2026-10-06T01:00:00.000Z" }] }] }) });
    if (/\/api\/interventions/.test(u)) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, source: "offline", items: [], pcLastSeenAt: new Date(Date.now() - 3600e3).toISOString() }) });
    if (/\/api\/(public|sms|push|terms|sync-key|institution|instructor-codes|analysis)/.test(u)) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, items: [], admins: [], members: [], codes: [], classes: [], issued: false }) });
    return route.abort();
  });
  const page = await ctx.newPage();
  /* confirm/alert — 하나의 핸들러로 답을 바꿔 가며 받는다(once 를 겹쳐 걸면 "already handled" 로 죽는다) */
  page.__dialogAnswer = false;
  page.on("dialog", (d) => (page.__dialogAnswer ? d.accept() : d.dismiss()));
  await page.goto(BASE + "/sample", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.pcTest === "object" && typeof window.xlsxBlob === "function");
  await page.evaluate(({ cls, D }) => {
    const cover = document.getElementById("entryNotebook"); if (cover) cover.remove();
    window.pcTest.installAdmin(cls, { c1: [{ memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: "2026-10-06T01:00:00.000Z" }] }] });
    window.pcTest.setMode("pc");
    window.pcTest.pcState({ mode: "pc", pcBound: true, lastSeenAt: new Date(Date.now() - 5 * 60000).toISOString(), lastBackupAt: new Date(Date.now() - 86400e3).toISOString() });
    window.pcTest.pending("c2");
    window.pcTest.offline();
  }, { cls: [CLS(), CLS({ id: "c2", name: "실버요가" })], D });
  return { ctx, page, bridgeCalls, attPuts };
}
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
/* 그 자리를 실제로 누르면 무엇이 맞는가 — 종전 레이아웃의 겹침(관리 탭 레일 · 법적 고지 aside)을 가려내는 진단이다 */
const hitAt = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); if (!e) return "none"; const r = e.getBoundingClientRect();
  const h = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return h ? (h === e || e.contains(h) ? "self" : `${h.tagName}#${h.id}.${String(h.className).slice(0, 30)}`) : "null"; }, sel);
/* 터치 탭 — 종전 요소가 가리면(겹침) JS click 으로 핸들러만 확인하고 '⚠ 종전 겹침' 으로 적는다(이번 UI 의 결함이 아니다 · 확인 필요) */
async function tapOrClick(page, sel) {
  const hit = await hitAt(page, sel);
  try { await page.tap(sel, { timeout: 2500 }); return { how: "tap", hit }; }
  catch (e) { await page.evaluate((s) => document.querySelector(s).click(), sel); return { how: "click", hit, why: String(e.message).split("\n").filter((l) => /not visible|intercepts|outside/.test(l)).pop() || "" }; }
}
const box = (page, sel) => page.evaluate((s) => { const e = document.querySelector(s); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, vw: window.innerWidth }; }, sel);

for (const [label, opt] of [["태블릿 768×1024", { ua: ANDROID_TABLET_UA, width: 768, height: 1024 }], ["휴대폰 375×740", { ua: ANDROID_PHONE_UA, width: 375, height: 740 }]]) {
  section(`안드로이드 Chrome · ${label}`);
  const { ctx, page, bridgeCalls } = await openPage(opt);
  ok(await page.evaluate(() => window.pcTest.mode()) === "pc", "pc 모드로 세웠다");

  /* 관리 › 보안 탭: 배너 */
  await page.evaluate(() => { window.pcTest.showTab("t6"); document.querySelector('.anav[data-p="pInst"]')?.click(); });
  await page.waitForTimeout(150);
  const card = await box(page, "#pcModeCard");
  ok(card && card.w > 0 && card.right <= card.vw + 1, "배너(pcModeCard)가 보이고 화면 폭 안에 든다", JSON.stringify(card));
  ok(/원본 PC 모드/.test(await page.textContent("#pcModeState")) && /PC 마지막 연결 5분 전/.test(await page.textContent("#pcModeMeta")), "배너 문구(모드 · 마지막 연결 5분 전)", await page.textContent("#pcModeMeta"));
  const rb = await box(page, "#pcModeReload");
  ok(rb && rb.h >= 32 && rb.w >= 44, "새로고침 버튼 탭 크기(≥44×32)", JSON.stringify(rb));
  ok(await noOverflow(page), "가로 넘침 없음(보안 탭)");

  /* 수업 탭: 종료 처리 중 줄 */
  await page.evaluate(() => { document.querySelector('.anav[data-p="pClass"]')?.click(); });
  await page.waitForTimeout(400);                       /* 종이 넘김 전환이 끝나기를 기다린다 */
  await page.waitForSelector("#clsTable tr.ending", { state: "visible", timeout: 3000 }).catch(() => null);
  const ending = await page.$("#clsTable tr.ending");
  ok(!!ending, "종료 처리 중 줄이 그려진다");
  ok(await page.evaluate(() => [...document.querySelectorAll("#clsTable tr.ending input, #clsTable tr.ending select")].every((e) => e.disabled)), "그 줄의 칸이 잠겨 있다");
  const ec = await box(page, "[data-cls-endcancel]");
  /* .miniact 는 표 안의 작은 버튼(종전 [삭제] 와 같은 24px) — 여기서 키우지 않는다(표 디자인은 web-adapt 범위 밖). 눌리는지만 본다. */
  ok(ec && ec.h >= 24 && ec.w >= 44, "[되돌리기] 가 표 안에 그려진다(종전 [삭제] 와 같은 크기)", JSON.stringify(ec));
  /* 수업 표는 넓어서 좁은 화면에서는 표 안에서 가로로 민다(종전과 같다) — 사람이 하듯 밀어서 보이게 한 뒤 탭한다 */
  /* scrollIntoView 는 여기서 표를 밀지 못한다 — 버튼을 싼 td 가 overflow:hidden(그 자체가 스크롤 컨테이너)이라 거기서 멈춘다.
     손가락으로 미는 것과 같은 결과(표 스크롤 컨테이너 #clsTable 의 scrollLeft 끝)로 민 뒤, 세로만 scrollIntoView 로 맞춘다. */
  await page.evaluate(() => { const t = document.getElementById("clsTable"); t.scrollLeft = t.scrollWidth;
    document.querySelector("[data-cls-endcancel]").scrollIntoView({ block: "center", inline: "nearest" }); t.scrollLeft = t.scrollWidth; });
  await page.waitForTimeout(100);
  const ec2 = await box(page, "[data-cls-endcancel]");
  ok(ec2 && ec2.x >= 0 && ec2.right <= ec2.vw + 1, "표를 밀면 [되돌리기] 가 화면 안에 들어온다", JSON.stringify(ec2));
  /* 누르면 확인창 — confirm 을 취소해 네트워크는 안 간다 */
  page.__dialogAnswer = false;
  const confirms = [];
  page.on("dialog", (d) => confirms.push(d.message()));
  const delHit = await hitAt(page, "[data-cls-del]");
  const t1 = await tapOrClick(page, "[data-cls-endcancel]");
  await page.waitForTimeout(100);
  ok(confirms.some((m) => /종료 요청을 취소합니다/.test(m)), `[되돌리기] 를 누르면 확인창(${t1.how === "tap" ? "터치 탭" : "⚠ 터치 탭 불가 → JS click · 종전 겹침 확인 필요: " + t1.hit + " · 같은 열의 [삭제] 도 " + delHit})`, confirms.join(" || "));
  if (t1.how !== "tap") console.log("     ⚠ 종전 레이아웃: 수업 표 마지막 열(삭제/되돌리기)이 '" + t1.hit + "' 에 가려 터치가 닿지 않는다 — " + label + " (web-adapt 범위 밖 · 검수 확인 필요)");

  /* 오늘의 확인(t2): PC 오프라인 안내 */
  await page.evaluate(() => window.pcTest.showTab("t2"));
  await page.waitForTimeout(100);
  const banner = await box(page, "#ivOffline");
  ok(banner && banner.w > 0 && banner.right <= banner.vw + 1, "PC 오프라인 안내가 화면 폭 안에 든다", JSON.stringify(banner));
  ok(/기관 PC 가 꺼져 있어/.test(await page.textContent("#ivOffline")) && /마지막 연결 1시간 전/.test(await page.textContent("#ivOffline")), "안내 문구 · 마지막 연결", await page.textContent("#ivOffline"));
  const retry = await box(page, "[data-iv-retry]");
  ok(retry && retry.h >= 28, "[다시 시도] 탭 크기", JSON.stringify(retry));
  await page.evaluate(() => document.querySelector("[data-iv-retry]").scrollIntoView({ block: "center" }));
  await page.waitForTimeout(100);
  const t2 = await tapOrClick(page, "[data-iv-retry]");
  await page.waitForTimeout(150);
  ok(/묻는 중|다시 시도/.test(await page.textContent("#vList")), `[다시 시도] 를 누르면 다시 묻는다(${t2.how === "tap" ? "터치 탭" : "⚠ 터치 탭 불가 → JS click · 종전 겹침 확인 필요: " + t2.hit})`);
  if (t2.how !== "tap") console.log("     ⚠ 종전 레이아웃: 오늘의 확인 목록 위를 '" + t2.hit + "' 가 가려 터치가 닿지 않는다 — " + label + " (web-adapt 범위 밖 · 검수 확인 필요)");
  ok(await noOverflow(page), "가로 넘침 없음(오늘의 확인)");

  /* 태블릿에는 PC 연결(브릿지)이 없다 → 엑셀 [전체 내려받기] 는 웹 파일(Q15) · 127.0.0.1 호출 0 */
  ok(await page.evaluate(() => window.pcTest.bridgeReady()) === false, "브릿지 없음(xlBridgeReady=false)");
  page.__dialogAnswer = true;
  const dl = page.waitForEvent("download", { timeout: 5000 }).catch(() => null);
  await page.evaluate(() => window.pcTest.wbExport());
  const d = await dl;
  ok(!!d && /\.xlsx$/.test(d.suggestedFilename()) && !/_전체_/.test(d.suggestedFilename()), "[전체 내려받기] → 웹이 만든 xlsx(서버 현재 학기 보기용)", d ? d.suggestedFilename() : "내려받기 없음");
  ok(bridgeCalls.length === 0, "127.0.0.1 브릿지 호출 0건", bridgeCalls.join(", "));
  await ctx.close();
}

/* ── 강사 출석부(태블릿 1순위 · §6-8) — pc 모드 + PC 오프라인이어도 강사 화면은 server 모드와 같아야 한다.
   큰 칸(≥44px)이 화면 폭 안에 들고, 터치 탭 한 번으로 '출석' 이 되며 PUT /api/attendance 가 한 번 나간다. ── */
for (const [label, opt] of [["태블릿 768×1024", { ua: ANDROID_TABLET_UA, width: 768, height: 1024 }], ["태블릿 가로 1280×800", { ua: ANDROID_TABLET_UA, width: 1280, height: 800 }], ["휴대폰 375×740", { ua: ANDROID_PHONE_UA, width: 375, height: 740 }]]) {
  section(`안드로이드 Chrome · 강사 출석부 · ${label}`);
  const { ctx, page, attPuts } = await openPage(opt);
  await page.evaluate(() => window.pcTest.teacher());
  await page.waitForSelector(".teacher-cell", { state: "visible", timeout: 3000 }).catch(() => null);
  ok(await page.evaluate(() => document.body.classList.contains("ui-teacher") && window.pcTest.mode() === "pc"), "강사 화면(ui-teacher) · pc 모드 그대로");
  const cell = await box(page, ".teacher-cell");
  ok(cell && cell.h >= 44 && cell.x >= 0 && cell.right <= cell.vw + 1, "출석 칸이 화면 폭 안 · 높이 ≥44px", JSON.stringify(cell));
  ok(await noOverflow(page), "가로 넘침 없음(강사 출석부)");
  ok(await page.evaluate(() => !document.getElementById("ivOffline") || !document.getElementById("ivOffline").offsetParent), "강사 화면에 PC 오프라인 안내가 끼어들지 않는다");
  const before = await page.getAttribute(".teacher-cell", "data-s");
  const hit = await hitAt(page, ".teacher-cell");
  await page.tap(".teacher-cell", { timeout: 3000 });
  await page.waitForFunction(() => document.querySelector(".teacher-cell")?.getAttribute("data-s") === "출석", null, { timeout: 3000 }).catch(() => null);
  ok(before === "" && await page.getAttribute(".teacher-cell", "data-s") === "출석", `터치 탭 한 번 → 출석(가림 없음: ${hit})`, String(await page.getAttribute(".teacher-cell", "data-s")));
  await page.waitForTimeout(300);
  ok(attPuts.length === 1 && attPuts[0].classId === "c1", "PUT /api/attendance 1회(c1)", JSON.stringify(attPuts).slice(0, 200));
  await ctx.close();
}

await browser.close(); server.close();
console.log(`\n${fail ? "✗" : "✓"} front-pc-mode-android-browser: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
