/*
 * 프론트 — 로그아웃(leave)이 로컬 캐시 청소를 **기다린 뒤** 첫 화면으로 넘기는가 (2026-10-13 S1-b)
 *
 * 왜 있나 — 예전 leave() 는 tcSyncClear() 를 던져 두고 곧바로 첫 화면을 띄웠다. 기기를 넘겨받은
 * 사람이 청소가 끝나기 전에 다시 로그인할 수 있었고, 청소가 실패해도 화면은 "끝났다" 로 보였다.
 *
 * 보는 것:
 *   1절  청소가 끝나기 전에는 첫 화면(closed)으로 넘기지 않는다 · 끝나면 넘긴다
 *   2절  이메일은 ME 를 비우기 **전에** 붙잡아 넘긴다
 *   3절  청소가 끝나지 않아도 짧은 시간(LEAVE_CLEAR_WAIT_MS) 뒤에는 넘긴다 — 화면이 멈추지 않는다
 *   4절  청소가 실패해도(던져도) 넘긴다 · 메모리(SERVER.token·ME)는 기다리지 않고 바로 비운다
 *
 * 실행: node test/front-sync-leave-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const html = fs.readFileSync(path.join(here, "../deploy/index.html"), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BRIDGE = `
<script>
window.leaveTest = {
  screens: [],
  login(email){
    ME = { email, name: "담당자" };
    SESSION = { kind: "staff", name: "담당자", role: "adm", email };
    SERVER.on = true; SERVER.token = "tok";
  },
  leave(){ return leave(); },
  state(){ return { session: SESSION, me: ME, token: SERVER.token }; },
  waitMs(){ return typeof LEAVE_CLEAR_WAIT_MS === "number" ? LEAVE_CLEAR_WAIT_MS : null; },
};
(function(){
  const orig = showScreen;
  window.showScreen = function(id){ window.leaveTest.screens.push(id); return orig.apply(this, arguments); };
})();
</script>`;

function open(clearImpl) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const calls = [];
  const dom = new JSDOM(html + BRIDGE, {
    url: "https://app.example.org/sample", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.alert = () => {};
      w.confirm = () => true;
      w.fetch = () => new Promise(() => {});
      /* tc-sync.js 는 JSDOM 에서 실리지 않는다 — 청소 함수만 대신 둔다(IndexedDB 동작은
         front-sync-idb-test.mjs 가 진짜 브라우저로 본다). */
      w.tcSyncClear = (email) => { calls.push(email); return clearImpl(); };
    },
  });
  return { dom, w: dom.window, T: dom.window.leaveTest, calls, errors };
}

section("1. 청소가 끝나기 전에는 첫 화면으로 넘기지 않는다");
{
  let release;
  const { dom, T, calls, errors } = open(() => new Promise((r) => { release = () => r(3); }));
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  T.login("Adm@SAMPLE-Test.or.kr");
  T.screens.length = 0;
  const p = T.leave();
  await sleep(30);
  ok("★ 청소를 기다리는 동안에는 closed 로 넘기지 않았다", !T.screens.includes("closed"), JSON.stringify(T.screens));
  ok("leave() 가 기다릴 수 있는 약속을 돌려준다", p && typeof p.then === "function");
  ok("★ 이메일을 ME 를 비우기 전에 붙잡아 넘겼다", calls.length === 1 && calls[0] === "Adm@SAMPLE-Test.or.kr", JSON.stringify(calls));
  const st = T.state();
  ok("★ 메모리는 기다리지 않고 바로 비웠다(SESSION·ME·토큰)", st.session === null && st.me === null && st.token === null, JSON.stringify(st));
  release();
  await p;
  ok("★ 청소가 끝나자 closed 로 넘겼다", T.screens.includes("closed"), JSON.stringify(T.screens));
  dom.window.close();
}

section("2. 청소가 끝나지 않아도 잠깐 뒤에는 넘긴다");
{
  const { dom, T } = open(() => new Promise(() => {}));
  const wait = T.waitMs();
  ok("기다리는 상한이 정해져 있다(0 초과 · 5초 이하)", wait > 0 && wait <= 5000, String(wait));
  T.login("adm@sample-test.or.kr");
  T.screens.length = 0;
  const t0 = Date.now();
  await T.leave();
  const took = Date.now() - t0;
  ok("★ 끝나지 않는 청소에도 closed 로 넘겼다", T.screens.includes("closed"), JSON.stringify(T.screens));
  ok("상한만큼만 기다렸다", took >= wait - 50 && took < wait + 1000, `${took}ms`);
  dom.window.close();
}

section("3. 청소가 실패해도 넘긴다");
{
  const { dom, T } = open(() => Promise.reject(new Error("IDB 막힘")));
  T.login("adm@sample-test.or.kr");
  T.screens.length = 0;
  await T.leave();
  ok("★ 실패해도 closed 로 넘겼다(화면이 멈추지 않는다)", T.screens.includes("closed"), JSON.stringify(T.screens));
  dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-sync-leave: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
