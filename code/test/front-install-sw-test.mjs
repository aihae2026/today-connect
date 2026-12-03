/*
 * 설치·알림 서비스워커 회귀 검사 (2026-10-13)
 *
 * deploy/sw.js 를 node vm 에서 통째로 실행하고 self·clients·caches 를 흉내 내어,
 * 아래 두 결함이 돌아오지 않는지 본다.
 *
 *   I1  알림을 눌렀을 때 기관 주소를 잃었다.
 *       열린 창이 없으면 openWindow("/") 였고, 새 창은 sessionStorage 가 비어
 *       "기관 주소가 필요합니다" 로 떨어졌다. → SW 가 기관 주소를 기억해 그 주소로 연다.
 *       기억한 값·알림 data 가 바깥 주소("//evil.example" 등)이면 "/" 로 떨어져야 한다.
 *   I2  셸 캐시 제외 목록에 설치본 zip 한 개만 있었다. 주 경로인 포터블 zip·매뉴얼 txt 를
 *       화면 이동(navigate)으로 받으면 셸 캐시(NetworkFirst)에 들어갔다.
 *       → scripts/build-pages.mjs 의 PUBLIC·OPTIONAL 에 있는 download/* 전부가
 *         navigate 로 와도 셸 규칙에 걸리지 않고 NetworkOnly 로 가는지 본다.
 *
 * 실행: node test/front-install-sw-test.mjs
 */
import fs from "node:fs";
import vm from "node:vm";

const ORIGIN = "https://app.example.org";
const SW_SRC = fs.readFileSync(new URL("../deploy/sw.js", import.meta.url), "utf8");
const BUILD_SRC = fs.readFileSync(new URL("../scripts/build-pages.mjs", import.meta.url), "utf8");

let pass = 0, fail = 0;
const ok = (c, m, d = "") => { c ? (pass++, console.log("  ✓ " + m)) : (fail++, console.log("  ✗ " + m + (d ? "  → " + d : ""))); };
const section = (t) => console.log("\n▌" + t);

/* ── 서비스워커 한 벌을 띄운다 ────────────────────────────────────────── */
class Strategy { constructor(o = {}) { this.options = o; } }
class CacheFirst extends Strategy {} class CacheOnly extends Strategy {}
class NetworkFirst extends Strategy {} class NetworkOnly extends Strategy {}
class StaleWhileRevalidate extends Strategy {}

function boot({ windows = [] } = {}) {
  const handlers = {};
  const routes = [];
  const store = new Map();              // cacheName → Map(key → body string)
  const opened = [];
  const shown = [];
  const keyOf = (r) => new URL(typeof r === "string" ? r : r.url, ORIGIN).href;
  const caches = {
    async open(name) {
      if (!store.has(name)) store.set(name, new Map());
      const m = store.get(name);
      return {
        async put(req, res) { m.set(keyOf(req), await res.text()); },
        async match(req) { const k = keyOf(req); return m.has(k) ? new Response(m.get(k)) : undefined; },
        async delete(req) { return m.delete(keyOf(req)); },
      };
    },
    async keys() { return [...store.keys()]; },
    async delete(n) { return store.delete(n); },
  };
  const order = [];
  const mkWindow = (spec) => {
    const { url, frameType = "top-level" } = typeof spec === "string" ? { url: spec } : spec;
    const w = { url: ORIGIN + url, frameType, focused: false, navigatedTo: null,
      async focus() { w.focused = true; order.push("focus"); return w; },
      async navigate(u) { w.navigatedTo = u; order.push("navigate"); w.url = new URL(u, ORIGIN).href; return w; } };
    return w;
  };
  const wins = windows.map(mkWindow);
  const self = {
    location: new URL(ORIGIN + "/sw.js"),
    skipWaiting() {},
    addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
    registration: { async showNotification(title, opts) { shown.push({ title, opts }); } },
    clients: {
      async matchAll() { return wins; },
      async openWindow(u) { opened.push(u); return mkWindow(u); },
    },
  };
  const ctx = {
    importScripts() {}, self, caches, Response, Request, URL, console, Promise,
    workbox: {
      core: { clientsClaim() {} },
      routing: { registerRoute(match, strategy) { routes.push({ match, strategy }); }, setCatchHandler() {} },
      strategies: { CacheFirst, CacheOnly, NetworkFirst, NetworkOnly, StaleWhileRevalidate },
    },
  };
  vm.runInNewContext(SW_SRC, ctx);

  const fire = async (type, ev) => {
    const waits = [];
    ev.waitUntil = (p) => waits.push(p);
    for (const fn of handlers[type] || []) fn(ev);
    await Promise.all(waits);
  };
  return {
    routes, opened, shown, wins, store, order,
    navigate: (path, { mode = "navigate", origin = ORIGIN } = {}) => fire("fetch", { request: { mode, url: origin + path } }),
    message: (data, source = { type: "window" }) => fire("message", { data, source }),
    poison: async (kind, value) => { const c = await caches.open("tc-meta-v1"); await c.put("/__tc-meta/inst-" + kind, new Response(value)); },
    push: () => fire("push", { data: null }),
    click: (data) => fire("notificationclick", { notification: { data, close() {} } }),
    lastShownData: () => shown.length ? shown[shown.length - 1].opts.data : null,
  };
}

/* ═══ I1 ═══════════════════════════════════════════════════════════════ */
section("I1-1. 아무것도 모르면 예전처럼 \"/\" 로 연다");
{
  const sw = boot();
  await sw.push();
  await sw.click(sw.lastShownData());
  ok(sw.opened.length === 1 && sw.opened[0] === "/", "기억한 기관이 없으면 openWindow(\"/\")", JSON.stringify(sw.opened));
}

section("I1-2. ★ 기관 주소로 들어온 적이 있으면 알림은 그 기관 주소로 열린다");
{
  const sw = boot();
  await sw.navigate("/sample");
  await sw.push();
  ok(sw.lastShownData()?.path === "/sample", "알림 data.path 에 \"/sample\" 가 실린다", JSON.stringify(sw.lastShownData()));
  await sw.click(sw.lastShownData());
  ok(sw.opened[0] === "/sample", "★ 열린 창이 없을 때 openWindow(\"/sample\") — \"/\" 가 아니다", JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.navigate("/demo");
  await sw.click({ at: 1 });   // 이전 판 SW 가 띄운 알림처럼 data.path 가 없어도
  ok(sw.opened[0] === "/demo", "data.path 가 없는 알림도 기억한 기관(/demo)으로 연다", JSON.stringify(sw.opened));
}

section("I1-3. 알림 받기를 누른 기관(push)이 마지막으로 연 기관(last)보다 앞선다");
{
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: "demo", push: true });
  await sw.navigate("/sample");
  await sw.push();
  await sw.click(sw.lastShownData());
  ok(sw.opened[0] === "/demo", "push=/demo, last=/sample → /demo 로 연다", JSON.stringify(sw.opened));
}

section("I1-4. ★ 바깥 주소로 튀지 않는다 (open redirect 방지)");
for (const bad of ["//evil.example", "https://evil.example/sample", "/sample/../../x", "/SAMPLE", "/api", "/favicon", "/a", "/sample?x=1", "javascript:alert(1)"]) {
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: bad.replace(/^\//, ""), push: true });
  await sw.click({ path: bad });
  ok(sw.opened[0] === "/", `data.path=${JSON.stringify(bad)} 와 같은 slug 메시지는 무시되고 "/" 로 연다`, JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.navigate("/download/todaysconnection-local-first-portable.zip");
  await sw.navigate("/redirect.html");
  await sw.click(null);
  ok(sw.opened[0] === "/", "파일 주소 이동은 기관으로 기억하지 않는다", JSON.stringify(sw.opened));
}

section("I1-5. 열린 창이 있을 때 — 같은 기관이면 앞으로, 기관 없는 창이면 옮기고, 남의 기관이면 새 창");
{
  const sw = boot({ windows: ["/sample"] });
  await sw.navigate("/sample");
  await sw.click(null);
  ok(sw.wins[0].focused && !sw.wins[0].navigatedTo && sw.opened.length === 0,
     "같은 기관(/sample) 창은 새로 고치지 않고 앞으로만 가져온다");
}
{
  const sw = boot({ windows: ["/"] });
  await sw.message({ type: "tc-inst", slug: "sample", push: true });
  await sw.click(null);
  ok(sw.wins[0].navigatedTo === "/sample" && sw.wins[0].focused && sw.opened.length === 0,
     "기관이 정해지지 않은 창(/)은 /sample 로 옮기고 앞으로 가져온다", JSON.stringify(sw.wins[0]));
}
{
  const sw = boot({ windows: ["/demo"] });
  await sw.message({ type: "tc-inst", slug: "sample", push: true });
  await sw.click(null);
  ok(!sw.wins[0].navigatedTo && sw.opened[0] === "/sample",
     "다른 기관(/demo) 창은 건드리지 않고 /sample 를 새 창으로 연다", JSON.stringify({ w: sw.wins[0].navigatedTo, o: sw.opened }));
}
{
  const sw = boot({ windows: ["/demo"] });
  await sw.click(null);
  ok(sw.wins[0].focused && sw.opened.length === 0, "기관을 모르면 열린 창을 그대로 앞으로 가져온다(예전 동작)");
}

section("I1-5b. 창 판정 — 첫 경로 칸·소문자 기준, 최상위 창만, focus 먼저");
{
  const sw = boot({ windows: ["/sample/x", "/SAMPLE"] });
  await sw.navigate("/sample");
  await sw.click(null);
  ok(sw.wins[0].focused && !sw.wins[0].navigatedTo && sw.opened.length === 0, "/sample/x 창도 /sample 기관 창으로 보고 앞으로만 가져온다");
}
{
  const sw = boot({ windows: ["/SAMPLE"] });
  await sw.navigate("/sample");
  await sw.click(null);
  ok(sw.wins[0].focused && !sw.wins[0].navigatedTo && sw.opened.length === 0, "/SAMPLE 창도 같은 기관 창으로 본다");
}
{
  const sw = boot({ windows: [{ url: "/sample", frameType: "nested" }] });
  await sw.navigate("/sample");
  await sw.click(null);
  ok(!sw.wins[0].focused && sw.opened[0] === "/sample", "iframe(nested) 문서는 후보가 아니다 — 새 창으로 연다", JSON.stringify(sw.opened));
}
{
  const sw = boot({ windows: ["/"] });
  await sw.navigate("/sample");
  await sw.click(null);
  ok(sw.order.join(",") === "focus,navigate", "기관 없는 창은 focus 먼저, 그다음 navigate", sw.order.join(","));
}

section("I1-7. 경로 판정 경계값");
for (const [slug, label] of [["a".repeat(33), "33자"], ["-sample", "하이픈 시작"]]) {
  const sw = boot();
  await sw.message({ type: "tc-inst", slug, push: true });
  await sw.navigate("/" + slug);
  await sw.click({ path: "/" + slug });
  ok(sw.opened[0] === "/", `${label} 슬러그는 받지 않는다`, JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: "a".repeat(32), push: true });
  await sw.click(null);
  ok(sw.opened[0] === "/" + "a".repeat(32), "32자 슬러그는 받는다(경계 안쪽)");
}
{
  const sw = boot();
  await sw.navigate("/sample/");
  await sw.click(null);
  ok(sw.opened[0] === "/sample", "/sample/ 로 들어온 것은 /sample 로 정규화해 기억한다", JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.navigate("/sample", { origin: "https://evil.example" });
  await sw.navigate("/demo", { mode: "cors" });
  await sw.click(null);
  ok(sw.opened[0] === "/", "다른 origin 요청·navigate 가 아닌 요청은 기억하지 않는다", JSON.stringify(sw.opened));
}

section("I1-8. 고르는 순서 — data.path → push → last");
{
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: "demo", push: true });
  await sw.navigate("/sample");
  await sw.click({ path: "/abc" });
  ok(sw.opened[0] === "/abc", "알림 data.path 가 push·last 보다 앞선다", JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: "demo", push: false });
  await sw.navigate("/sample");
  await sw.click(null);
  ok(sw.opened[0] === "/sample", "push:false 메시지는 last 만 바꾸고 push 는 비워 둔다(그 뒤 last=/sample 가 이긴다)", JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.poison("push", "//evil.example");
  await sw.poison("last", "https://evil.example/sample");
  await sw.push();
  await sw.click(sw.lastShownData());
  ok(sw.opened[0] === "/" && sw.lastShownData().path === "/", "캐시에 오염된 값이 들어 있어도 꺼낼 때 다시 검사해 \"/\" 로 연다", JSON.stringify(sw.opened));
}

section("I1-9. 메시지 출처·알림 끄기");
{
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: "demo", push: true }, { type: "worker" });
  await sw.message({ type: "tc-inst", slug: "sample", push: true }, null);
  await sw.click(null);
  ok(sw.opened[0] === "/", "창(window)이 아닌 출처의 메시지는 무시한다", JSON.stringify(sw.opened));
}
{
  const sw = boot();
  await sw.message({ type: "tc-inst", slug: "demo", push: true });
  await sw.navigate("/sample");
  await sw.message({ type: "tc-inst-forget", push: true });
  await sw.click(null);
  ok(sw.opened[0] === "/sample", "[알림 끄기] 뒤에는 push 기억이 지워지고 last(/sample)로 연다", JSON.stringify(sw.opened));
}

section("I1-6. 기억 칸이 activate 청소에 지워지지 않는다");
{
  const m = /const\s+CURRENT_CACHES\s*=\s*\[([^\]]*)\]/.exec(SW_SRC);
  ok(!!m && /META_CACHE/.test(m[1]), "CURRENT_CACHES 에 META_CACHE 가 들어 있다", m && m[1]);
  ok(!/event\.data\s*\.\s*(json|text|arrayBuffer)\s*\(/.test(SW_SRC), "push 핸들러가 event.data 를 읽지 않는다(본문 없는 푸시 설계 유지)");
}

/* ═══ I2 ═══════════════════════════════════════════════════════════════ */
section("I2. ★ /download/ 아래 파일은 화면 이동으로 와도 셸 캐시에 들어가지 않는다");
const listOf = (name) => {
  const m = new RegExp(`const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`).exec(BUILD_SRC);
  if (!m) return [];
  const body = m[1].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
};
const built = [...listOf("PUBLIC"), ...listOf("OPTIONAL")];
const downloads = built.filter((f) => f.startsWith("download/"));
ok(downloads.length >= 3, `build-pages.mjs 에서 download/* 를 ${downloads.length}개 읽었다(설치본·포터블·매뉴얼)`, downloads.join(", "));
ok(downloads.includes("download/todaysconnection-local-first-portable.zip"), "포터블 zip 이 목록에 있다(주 경로)");
{
  const sw = boot();
  const shellRoute = (p, mode) => sw.routes.find((r) => r.match({ request: { mode }, url: new URL(ORIGIN + p) }));
  for (const f of downloads) {
    const r = shellRoute("/" + f, "navigate");
    ok(r && r.strategy instanceof NetworkOnly && !r.strategy.options.cacheName,
       `navigate /${f} → NetworkOnly (셸 캐시 아님)`, r ? r.strategy.constructor.name + " " + JSON.stringify(r.strategy.options) : "규칙 없음");
  }
  const future = shellRoute("/download/새-파일-2027.zip", "navigate");
  ok(future && future.strategy instanceof NetworkOnly, "앞으로 /download/ 에 올릴 새 파일도 이름을 적지 않아도 빠진다");
  for (const p of ["/sample", "/demo", "/", "/index.html"]) {
    const r = shellRoute(p, "navigate");
    ok(r && r.strategy instanceof NetworkFirst, `navigate ${p} 는 그대로 셸(NetworkFirst)`);
  }
  /* ★ 2026-10-14 검수 F4 — 셸의 한 짝인 두 스크립트는 index.html 과 같은 캐시·같은 전략이어야 한다(판이 어긋나면
     캐시 복구·엑셀이 조용히 죽는다). 셸 캐시 이름으로 들어가고 NetworkFirst 인지, API 처럼 NetworkOnly 가 아닌지 본다. */
  const shellName = /const\s+SHELL_CACHE\s*=\s*"([^"]+)"/.exec(SW_SRC)[1];
  for (const p of ["/tc-sync.js", "/tc-xlsx.js"]) {
    const r = sw.routes.find((x) => x.match({ request: { mode: "no-cors", destination: "script" }, url: new URL(ORIGIN + p) }));
    ok(r && r.strategy instanceof NetworkFirst && r.strategy.options.cacheName === shellName && r.strategy.options.networkTimeoutSeconds === 3,
       `script ${p} → NetworkFirst · 셸 캐시(${shellName}) · 3초 폴백`, r ? r.strategy.constructor.name + " " + JSON.stringify(r.strategy.options) : "규칙 없음");
  }
  const notShell = sw.routes.find((x) => x.match({ request: { mode: "no-cors", destination: "script" }, url: new URL(ORIGIN + "/api/classes") }));
  ok(notShell && notShell.strategy instanceof NetworkOnly, "/api/* 는 여전히 NetworkOnly(셸 규칙이 API 를 삼키지 않는다)");
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
