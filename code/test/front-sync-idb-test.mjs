/*
 * 프론트 — 로컬 캐시(tc-sync.js)가 **실제 IndexedDB 에서** 동작하는가 (2026-10-13 S1 신규)
 *
 * 왜 있나 — 예전 tc-sync.js 는 CDN 의 idb-keyval 을 주입한 직후 저장소를 만들어 언제나 null 이었고,
 * 모든 읽기·쓰기가 catch 에 삼켜져 **처음부터 한 번도 동작하지 않았다.** JSDOM 에는 IndexedDB 가
 * 없어 기존 검사로는 잡을 수 없었다. 그래서 진짜 크로미움을 띄워 진짜 IndexedDB 로 본다.
 *
 * 보는 것:
 *   1절  서버 응답이 사본으로 남고, 키가 `이메일(소문자)::기관::이름` 이다
 *   2절  서버가 실패하면 사본으로 계속한다
 *   3절  새로고침(페이지 다시 열기) 뒤에도 사본이 남아 있다 — 실제로 디스크에 썼다
 *   4절  다른 사용자는 남의 사본을 못 읽는다 · 로그인 전(이메일 없음)에는 쓰지도 읽지도 않는다
 *   5절  tcSyncClear(이메일) 은 그 사람 것만 전부(모든 기관) 지운다 · 대소문자 무시
 *   6절  청소 도중 날아가던 조회가 청소 뒤에 사본을 되살리지 않는다
 *   7절  CDN 에 아무 요청도 하지 않는다
 *
 * 크로미움이 없으면(npx playwright install chromium 전) 이 파일은 경고를 찍고 건너뛴다.
 * TC_REQUIRE_BROWSER=1 이면 건너뛰지 않고 실패한다.
 * 변이 확인: TC_SYNC_FILE=<다른 tc-sync.js 경로> 로 옛 판을 넣어 돌리면 빨개져야 한다.
 *
 * 실행: node test/front-sync-idb-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SYNC_FILE = process.env.TC_SYNC_FILE || path.join(here, "../deploy/tc-sync.js");
const syncJs = fs.readFileSync(SYNC_FILE, "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

let chromium;
try { ({ chromium } = await import("playwright")); } catch (e) { chromium = null; }
let browser = null;
try { if (chromium) browser = await chromium.launch(); } catch (e) { browser = null; }
if (!browser) {
  const msg = "크로미움을 띄우지 못해 IndexedDB 실브라우저 검사를 건너뜁니다 (npx playwright install chromium)";
  if (process.env.TC_REQUIRE_BROWSER === "1") { console.error("✗ " + msg); process.exit(1); }
  console.warn("⚠ " + msg);
  process.exit(0);
}

/* 정본 index.html 처럼 `let ME` 를 최상위 let 으로 두고(= window.ME 가 아니다) tc-sync.js 를 싣는다. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>t</title>
<script>let ME = null; window.setMe = (e) => { ME = e ? { email: e } : null; };</script>
${IMPL.rust ? '<script src="/wasm/tc-web.js"></script>' : ""}<script src="/tc-sync.js"></script>`;

const server = http.createServer((req, res) => {
  if (IMPL.rust && req.url.startsWith("/wasm/tc-web.js")) { res.writeHead(200, { "Content-Type": "text/javascript" }); res.end(IMPL.src); return; }
  if (req.url.startsWith("/tc-sync.js")) { res.writeHead(200, { "Content-Type": "text/javascript" }); res.end(syncJs); return; }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(PAGE);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const ctx = await browser.newContext();
const external = [];
ctx.on("request", (r) => { if (!r.url().startsWith(ORIGIN)) external.push(r.url()); });
/* 바깥 요청은 막는다 — 검사가 네트워크 상태에 따라 달라지지 않게(막혀도 '요청했다' 는 기록된다). */
await ctx.route((u) => !String(u).startsWith(ORIGIN), (route) => route.abort());

async function openPage() {
  const page = await ctx.newPage();
  await page.goto(ORIGIN + "/");
  await page.waitForTimeout(300);   /* 옛 판이 주입하던 CDN 스크립트가 있다면 그 시간을 준다 */
  return page;
}
/* 저장소를 tc-sync.js 를 거치지 않고 **직접** 읽는다 — 이 파일이 자기 말만 믿지 않게. */
const rawKeys = (page) => page.evaluate(() => new Promise((res) => {
  const q = indexedDB.open("todaysconnection");
  q.onsuccess = () => {
    const db = q.result;
    if (!db.objectStoreNames.contains("sync")) { db.close(); res([]); return; }
    const r = db.transaction("sync", "readonly").objectStore("sync").getAllKeys();
    r.onsuccess = () => { db.close(); res(r.result); };
    r.onerror = () => { db.close(); res(["<읽기 실패>"]); };
  };
  q.onerror = () => res(["<열기 실패>"]);
}));

const CLASSES = { ok: true, classes: [{ id: "c1", name: "노래교실" }] };
const ROSTER = { ok: true, roster: [{ memberNo: "M001", name: "가나다" }] };

/* ═════════════════════════════════════════════════════════════════════════ */
section("1. 서버 응답이 사본으로 남고, 키가 이메일::기관::이름 이다");
const p1 = await openPage();
{
  ok("tc-sync.js 공개 함수가 있다", await p1.evaluate(() => typeof tcSyncFetch === "function" && typeof tcSyncClear === "function"));
  await p1.evaluate(() => setMe("Adm@YH-Test.or.kr"));
  const r = await p1.evaluate((d) => tcSyncFetch("yh::classes", async () => d), CLASSES);
  ok("첫 조회는 changed:true", r.changed === true, JSON.stringify(r));
  const got = await p1.evaluate(() => tcSyncGet("yh::classes"));
  ok("★ tcSyncGet 이 방금 받은 것을 돌려준다", JSON.stringify(got) === JSON.stringify(CLASSES), JSON.stringify(got));
  const keys = await rawKeys(p1);
  ok("★ IndexedDB 에 실제로 써졌다 (키: adm@sample-test.or.kr::yh::classes)", keys.includes("adm@sample-test.or.kr::yh::classes"), JSON.stringify(keys));
  ok("__anon__ 슬롯에 쓰지 않았다", !keys.some((k) => String(k).startsWith("__anon__")), JSON.stringify(keys));
  const again = await p1.evaluate((d) => tcSyncFetch("yh::classes", async () => d), CLASSES);
  ok("같은 응답이면 changed:false (해시 비교가 산다)", again.changed === false, JSON.stringify(again));
}

section("2. 서버가 실패하면 사본으로 계속한다");
{
  const r = await p1.evaluate(() => tcSyncFetch("yh::classes", async () => { throw new Error("오프라인"); })
    .then((x) => ({ fromCache: x.fromCache, data: x.data }), (e) => ({ threw: String(e.message) })));
  ok("★ 던지지 않고 사본을 돌려준다 (fromCache:true)", r.fromCache === true && r.data && r.data.classes[0].id === "c1", JSON.stringify(r));
  const none = await p1.evaluate(() => tcSyncFetch("yh::nothing", async () => { throw new Error("오프라인"); })
    .then(() => "no-throw", (e) => "threw"));
  ok("사본도 없으면 그대로 던진다", none === "threw");
}

section("3. 페이지를 새로 열어도 사본이 남아 있다");
{
  await p1.close();
  const p3 = await openPage();
  await p3.evaluate(() => setMe("adm@sample-test.or.kr"));
  const got = await p3.evaluate(() => tcSyncGet("yh::classes"));
  ok("★ 새 페이지에서 사본을 읽는다", got && got.classes && got.classes[0].name === "노래교실", JSON.stringify(got));
  await p3.close();
}

section("4. 사용자 분리 · 로그인 전에는 저장하지 않는다");
const p4 = await openPage();
{
  await p4.evaluate(() => setMe("other@sample-test.or.kr"));
  ok("★ 다른 사용자는 남의 사본을 못 읽는다", (await p4.evaluate(() => tcSyncGet("yh::classes"))) === null);
  await p4.evaluate((d) => tcSyncFetch("yh::roster::c1", async () => d), ROSTER);
  await p4.evaluate((d) => tcSyncFetch("demo::classes", async () => d), CLASSES);
  await p4.evaluate(() => setMe(null));
  const before = (await rawKeys(p4)).length;
  const r = await p4.evaluate((d) => tcSyncFetch("yh::classes", async () => d), ROSTER);
  ok("로그인 전에도 조회 자체는 대신해 준다", r.data && r.data.roster && r.fromCache === false);
  ok("★ 로그인 전 응답은 기기에 남기지 않는다", (await rawKeys(p4)).length === before, JSON.stringify(await rawKeys(p4)));
  ok("★ 로그인 전에는 읽기도 null", (await p4.evaluate(() => tcSyncGet("yh::classes"))) === null);
}

section("5. tcSyncClear(이메일) — 그 사람 것만, 모든 기관, 대소문자 무시");
{
  const n = await p4.evaluate(() => tcSyncClear("OTHER@sample-test.or.kr"));
  const keys = await rawKeys(p4);
  ok("★ 지운 개수를 돌려준다(yh 명단 + demo 수업 = 2)", n === 2, String(n));
  ok("★ other 의 사본이 기관 가리지 않고 전부 사라졌다", !keys.some((k) => String(k).startsWith("other@")), JSON.stringify(keys));
  ok("★ adm 의 사본은 남는다", keys.includes("adm@sample-test.or.kr::yh::classes"), JSON.stringify(keys));
  ok("이메일을 모르면(로그인 전·인자 없음) 아무것도 지우지 않는다", (await p4.evaluate(() => tcSyncClear())) === 0);
}

section("5b. 청소 접두가 이메일 경계에서 끊긴다 (a@x 를 지워도 a@x.y 는 남는다)");
{
  await p4.evaluate(() => setMe("a@x"));
  await p4.evaluate((d) => tcSyncFetch("yh::classes", async () => d), CLASSES);
  await p4.evaluate(() => setMe("a@x.y"));
  await p4.evaluate((d) => tcSyncFetch("yh::classes", async () => d), CLASSES);
  await p4.evaluate(() => setMe("a@x:"));
  await p4.evaluate((d) => tcSyncFetch("yh::classes", async () => d), CLASSES);
  const n = await p4.evaluate(() => tcSyncClear("a@x"));
  const keys = await rawKeys(p4);
  ok("★ a@x 의 것만 1건 지웠다", n === 1 && !keys.includes("a@x::yh::classes"), `${n} ${JSON.stringify(keys)}`);
  ok("★ a@x.y 의 사본은 남는다", keys.includes("a@x.y::yh::classes"), JSON.stringify(keys));
  ok("★ ':' 가 든 이메일은 아예 캐시하지 않는다(접두 충돌 차단)", !keys.some((k) => String(k).startsWith("a@x:")), JSON.stringify(keys));
  await p4.evaluate(() => Promise.all(["a@x.y", "a@x:"].map((e) => tcSyncClear(e))));
}

section("6. 청소 도중 날아가던 조회가 사본을 되살리지 않는다");
{
  await p4.evaluate(() => setMe("adm@sample-test.or.kr"));
  const keys = await p4.evaluate(async (d) => {
    let release;
    const slow = tcSyncFetch("yh::roster::c9", () => new Promise((r) => { release = () => r(d); }));
    await new Promise((r) => setTimeout(r, 50));
    await tcSyncClear("adm@sample-test.or.kr");      /* 로그아웃 */
    release();
    await slow;
    return null;
  }, ROSTER).then(() => rawKeys(p4));
  ok("★ 청소 뒤 끝난 조회가 adm 사본을 다시 쓰지 않았다", !keys.some((k) => String(k).startsWith("adm@")), JSON.stringify(keys));
}

/* ★ 2026-10-29 지적 1-4 — leave() 가 이메일을 몰라 tcSyncClear 를 부르지 않는 경로에서도 세대는 올라가야 한다.
   그 경로의 leave() 는 tcSyncInvalidate() 를 부른다. 같은 사람(이메일 그대로)이 다시 들어온 상황에서도 늦은 조회가 쓰면 안 된다. */
section("6b. 세대만 올려도(tcSyncInvalidate) 날아가던 조회가 사본을 쓰지 않는다");
{
  ok("tcSyncInvalidate 가 있다", await p4.evaluate(() => typeof tcSyncInvalidate === "function"));
  await p4.evaluate(() => setMe("adm@sample-test.or.kr"));
  const keys = await p4.evaluate(async (d) => {
    let release;
    const slow = tcSyncFetch("yh::roster::c10", () => new Promise((r) => { release = () => r(d); }));
    await new Promise((r) => setTimeout(r, 50));
    tcSyncInvalidate();                           /* 이메일 없는 로그아웃 — 지우지 않고 세대만 */
    release();
    await slow;
    return null;
  }, ROSTER).then(() => rawKeys(p4));
  ok("★ 세대가 오른 뒤 끝난 조회가 사본을 쓰지 않았다(이메일은 그대로여도)",
    !keys.some((k) => String(k).endsWith("::yh::roster::c10")), JSON.stringify(keys));
  /* 세대가 오른 뒤 **새로 시작한** 조회는 정상적으로 쓴다 — 캐시가 죽은 것이 아니다. */
  await p4.evaluate((d) => tcSyncFetch("yh::roster::c11", async () => d), ROSTER);
  ok("세대가 오른 뒤 새로 시작한 조회는 사본을 쓴다",
    (await rawKeys(p4)).some((k) => String(k).endsWith("::yh::roster::c11")));
}
await p4.close();

section("7. CDN 에 아무 요청도 하지 않는다");
ok("★ 바깥 출처 요청 0건 (idb-keyval CDN 주입 없음)", external.length === 0, external.join(", "));

await ctx.close();
await browser.close();
server.close();
console.log(`\n${fail ? "✗" : "✓"} front-sync-idb: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
