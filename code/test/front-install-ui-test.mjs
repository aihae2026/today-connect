/*
 * 설치 안내·기관 주소 문구 회귀 검사 (2026-10-13)
 *
 * 정본(deploy/index.html)을 JSDOM 으로 통째로 띄워 본다(front-tenant-isolation-test.mjs 와 같은 방식).
 *
 *   I3  설치 유도 UI — 기관 주소에서만, 앱으로 열렸으면 숨김, 아이폰은 [홈 화면에 추가] 안내.
 *       루트(/)에서는 브라우저의 자동 설치 권유도 막고 띠도 띄우지 않는다(start_url 이 없어
 *       루트에서 설치하면 앱이 늘 "기관 주소가 필요합니다" 로 열린다).
 *   I4  /demo 화면에 /sample 가 보이지 않는다. 기관을 모를 때의 안내(NEED_SLUG_MSG)는 특정 기관을 예로 들지 않는다.
 *   I1  (화면 쪽) [이 기기로 알림 받기] 가 끝나면 SW 에 기관 주소를 알린다.
 *   I5  OAuth 복귀 직후 주소창에 ?code= 가 남지 않는다(설치하면 그 주소가 시작 주소가 되므로).
 *
 * 실행: node test/front-install-ui-test.mjs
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
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const tick = () => new Promise((r) => setTimeout(r, 0));

const BRIDGE = `<script>window.instTest = { needSlug(){ return NEED_SLUG_MSG; }, slug(){ return INST_SLUG; } };</script>`;
const IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

function open(url, { standalone = false, ua = null, local = {}, session = {} } = {}) {
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const dom = new JSDOM(html + BRIDGE, {
    url, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = (q) => ({ matches: standalone && /display-mode:\s*standalone/.test(q), addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {}; w.alert = () => {}; w.confirm = () => true;
      w.fetch = () => new Promise(() => {});
      if (ua) Object.defineProperty(w.navigator, "userAgent", { get: () => ua });
      for (const [k, v] of Object.entries(local)) w.localStorage.setItem(k, v);
      for (const [k, v] of Object.entries(session)) w.sessionStorage.setItem(k, v);
    },
  });
  return { w: dom.window, errors };
}
function fireBip(w) {
  const e = new w.Event("beforeinstallprompt", { cancelable: true });
  let prompted = 0, resolve;
  e.prompt = () => { prompted++; };
  e.userChoice = new Promise((r) => { resolve = r; });
  w.dispatchEvent(e);
  return { e, prompted: () => prompted, choose: (outcome) => resolve({ outcome }) };
}
const bar = (w) => w.document.getElementById("installHint");

/* ═══ I3 ═══════════════════════════════════════════════════════════════ */
section("I3-1. ★ 기관 주소(/sample)에서 크롬이 설치를 허락하면 [앱으로 설치] 띠가 뜬다");
{
  const { w, errors } = open("https://app.example.org/sample");
  ok(!bar(w), "설치 가능 신호(beforeinstallprompt) 전에는 띠가 없다");
  const bip = fireBip(w); await tick();
  ok(bip.e.defaultPrevented, "브라우저의 자동 설치 권유는 막고 우리 띠로 대신한다");
  const b = bar(w);
  ok(!!b, "#installHint 가 뜬다");
  ok(b && b.textContent.includes("/sample"), "띠에 지금 기관 주소(/sample)가 적힌다", b && b.textContent);
  const go = w.document.getElementById("installHintGo");
  ok(!!go && go.textContent.includes("앱으로 설치"), "[앱으로 설치] 버튼이 있다");
  go && go.click();
  ok(bip.prompted() === 1, "버튼을 누르면 브라우저 설치 창(prompt)을 연다");
  bip.choose("accepted"); await tick(); await tick();
  ok(!bar(w), "설치 창에 답하면 띠가 사라진다");
  ok(errors.length === 0, "스크립트 오류가 없다", errors.join(" | "));
}

section("I3-2. ★ 루트(/)에서는 띄우지 않는다 — 설치한 주소가 시작 주소라 루트 설치는 쓸모가 없다");
{
  const { w } = open("https://app.example.org/");
  const bip = fireBip(w); await tick();
  ok(bip.e.defaultPrevented, "루트에서도 브라우저 자동 설치 권유는 막는다");
  ok(!bar(w), "루트에서는 설치 띠가 없다");
}

section("I3-3. 이미 앱(홈 화면·설치본)으로 열렸으면 숨긴다");
{
  const { w } = open("https://app.example.org/demo", { standalone: true });
  fireBip(w); await tick();
  ok(!bar(w), "display-mode: standalone 이면 띠가 없다");
}
{
  const { w } = open("https://app.example.org/demo", { standalone: true, ua: IOS_UA });
  await tick();
  ok(!bar(w), "아이폰 홈 화면 앱으로 열렸으면 [홈 화면에 추가] 안내도 없다");
}

section("I3-4. ★ 아이폰·아이패드 사파리 — 공유 → [홈 화면에 추가] 안내, 지금 기관 주소를 적는다");
{
  const { w } = open("https://app.example.org/demo", { ua: IOS_UA });
  await tick();   /* 안내는 DOMContentLoaded 뒤에 붙는다 */
  const b = bar(w);
  ok(!!b && b.textContent.includes("홈 화면에 추가"), "[홈 화면에 추가] 안내가 뜬다", b && b.textContent);
  const msg = w.document.getElementById("installHintMsg")?.textContent || "";
  ok(!!b && !b.textContent.includes("/sample"), "/demo 화면에 /sample 를 적지 않는다");
  ok(msg.length > 0 && msg.length <= 24, "좁은 아이폰 화면에서 한 줄 안팎으로 끝나는 짧은 문구다(24자 이하)", `${msg.length}자: ${msg}`);
  ok(!w.document.getElementById("installHintGo"), "아이폰에는 누를 수 없는 [앱으로 설치] 버튼을 두지 않는다");
}
{
  const { w } = open("https://app.example.org/", { ua: IOS_UA });
  await tick();
  ok(!bar(w), "아이폰도 루트에서는 띄우지 않는다");
}

section("I3-4b. 앱 안 브라우저(카카오톡·네이버·인스타·페이스북) — 사파리/크롬으로 열라고 안내");
const ANDROID_KAKAO = "Mozilla/5.0 (Linux; Android 14; SM-S918N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36 KAKAOTALK 10.8.0";
for (const [ua, label, want] of [
  [IOS_UA + " KAKAOTALK 10.8.0", "아이폰 카카오톡", "사파리"],
  [IOS_UA.replace("Safari/604.1", "NAVER(inapp; search; 2000; 12.6.1)"), "아이폰 네이버앱", "사파리"],
  [IOS_UA + " Instagram 300.0", "아이폰 인스타그램", "사파리"],
  [IOS_UA + " [FBAN/FBIOS;FBAV/400.0]", "아이폰 페이스북", "사파리"],
  [ANDROID_KAKAO, "안드로이드 카카오톡", "크롬"],
]) {
  const { w } = open("https://app.example.org/sample", { ua });
  await tick();
  const t = w.document.getElementById("installHintMsg")?.textContent || "";
  ok(t.includes(want) && !t.includes("홈 화면에 추가"), `${label} → ${want}에서 열라는 안내`, t);
}

section("I3-4c. 예약어 주소(/api 등)에서는 띄우지 않는다");
{
  const { w } = open("https://app.example.org/api", { ua: IOS_UA });
  await tick();
  fireBip(w); await tick();
  ok(!bar(w), "/api 에서는 띠가 없다");
}

section("I3-6. ★ 양보 — 강사 출석부·로그인 창·내려받기 막대가 보이는 동안 띠를 숨긴다");
{
  const { w } = open("https://app.example.org/sample");
  fireBip(w); await tick();
  const b = bar(w);
  ok(!!b && !b.hidden, "평소에는 띠가 보인다");
  const z = Number((/#installHint\{[^}]*z-index:(\d+)/.exec(w.document.getElementById("tcInstallHintCss")?.textContent || "") || [])[1]);
  ok(z > 0 && z < 50, "z-index 가 로그인 창(50)보다 낮다", String(z));
  ok(w.document.documentElement.classList.contains("tc-install-pad"), "띠가 보이는 동안 body 아래 여백을 늘린다(하단 고정 요소와 겹치지 않게)");

  w.document.body.classList.add("ui-teacher"); await tick(); await tick();
  ok(b.hidden, "강사 출석부(body.ui-teacher)에서는 숨는다 — [출석 완료] 를 가리지 않는다");
  ok(!w.document.documentElement.classList.contains("tc-install-pad"), "숨어 있는 동안에는 여백도 거둔다");
  w.document.body.classList.remove("ui-teacher"); await tick(); await tick();
  ok(!b.hidden, "강사 화면을 벗어나면 다시 보인다");

  w.document.getElementById("gate").classList.add("on"); await tick(); await tick();
  ok(b.hidden, "로그인 창(#gate.on)이 열린 동안 숨는다");
  w.document.getElementById("gate").classList.remove("on"); await tick(); await tick();
  ok(!b.hidden, "로그인 창이 닫히면 다시 보인다");

  const dl = w.document.createElement("div"); dl.id = "dlOffer"; dl.style.display = "none";
  w.document.body.appendChild(dl); await tick(); await tick();
  ok(!b.hidden, "#dlOffer 가 숨어 있으면 띠는 그대로다");
  dl.style.display = "flex"; await tick(); await tick();
  ok(b.hidden, "#dlOffer 가 보이면 띠가 양보한다");
  dl.remove(); await tick(); await tick();
  ok(!b.hidden, "#dlOffer 가 사라지면 다시 보인다");
}
{
  const { w } = open("https://app.example.org/sample");
  w.document.body.classList.add("ui-teacher");
  fireBip(w); await tick();
  ok(!bar(w) || bar(w).hidden, "강사 화면에서 설치 신호가 와도 띠를 보이지 않는다");
}

section("I3-5. [닫기] 를 누르면 이 기기에서는 다시 띄우지 않고, 설치를 마쳐도 사라진다");
{
  const { w } = open("https://app.example.org/sample");
  fireBip(w); await tick();
  ok(!!bar(w), "(전제) 띠가 떠 있다");
  w.document.getElementById("installHintClose")?.click();
  ok(!bar(w), "[닫기] 로 사라진다");
  const key = "todaysconnection.installHint.v1";
  ok(w.localStorage.getItem(key) === "dismissed", "닫은 것을 이 기기에 기억한다");
  const again = open("https://app.example.org/sample", { local: { [key]: "dismissed" } });
  fireBip(again.w); await tick();
  ok(!bar(again.w), "다시 열어도 띠가 뜨지 않는다");
}
{
  const { w } = open("https://app.example.org/sample");
  fireBip(w); await tick();
  ok(!!bar(w), "(전제) 띠가 떠 있다");
  w.dispatchEvent(new w.Event("appinstalled"));
  ok(!bar(w), "appinstalled 를 받으면 띠가 사라진다");
}

/* ═══ I4 ═══════════════════════════════════════════════════════════════ */
section("I4. ★ /demo 화면에 /sample 가 보이지 않는다");
{
  const { w } = open("https://app.example.org/demo");
  const codes = [...w.document.querySelectorAll("[data-inst-path]")];
  ok(codes.length >= 1 && codes.every((c) => c.textContent === "/demo"), "PC 프로그램 카드의 기관 주소가 /demo 로 적힌다",
     codes.map((c) => c.textContent).join(","));
  const card = w.document.getElementById("agentDl")?.closest("div")?.parentElement;
  ok(card && !/\/sample\b/.test(card.textContent), "PC 프로그램 내려받기 카드에 /sample 가 없다");
}
{
  const { w } = open("https://app.example.org/sample");
  const codes = [...w.document.querySelectorAll("[data-inst-path]")];
  ok(codes.length >= 1 && codes.every((c) => c.textContent === "/sample"), "/sample 화면에서는 /sample 로 적힌다");
}
{
  const { w } = open("https://app.example.org/");
  const msg = w.instTest.needSlug();
  ok(!/\/(sample|demo)\b/.test(msg), "NEED_SLUG_MSG 가 특정 기관 주소(/sample·/demo)를 예로 들지 않는다", msg);
  ok(/기관 주소가 필요합니다/.test(msg), "NEED_SLUG_MSG 의 첫 문장은 그대로다");
  const codes = [...w.document.querySelectorAll("[data-inst-path]")];
  ok(codes.every((c) => !/\/(sample|demo)/.test(c.textContent)), "기관을 모르는 화면에서는 중립 표현으로 남는다", codes.map((c) => c.textContent).join(","));
}

/* ═══ 예약어 대조 ═══════════════════════════════════════════════════════ */
section("예약어 목록이 화면·SW·서버에서 같다");
{
  const sw = fs.readFileSync(path.join(here, "../deploy/sw.js"), "utf8");
  const ctl = fs.readFileSync(path.join(here, "../backend-base/worker/src/control.js"), "utf8");
  const arr = (src, re) => { const m = re.exec(src); return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]).sort().join(",") : null; };
  const lists = {
    "index SLUG_RESERVED": arr(html, /const SLUG_RESERVED = \[([^\]]*)\]/),
    "index head tcInstallHint": arr(html, /var RESERVED = \[([^\]]*)\]/),
    "sw INST_RESERVED": arr(sw, /const INST_RESERVED = \[([^\]]*)\]/),
    "worker RESERVED_SLUGS": arr(ctl, /const RESERVED_SLUGS = new Set\(\[([^\]]*)\]/),
  };
  const vals = Object.values(lists);
  ok(vals.every((v) => v && v === vals[0]), "네 목록이 같다", JSON.stringify(lists));
}

/* ═══ I1 화면 쪽 ═══════════════════════════════════════════════════════ */
section("I1(화면). [이 기기로 알림 받기] 성공 뒤 SW 에 기관 주소를 알린다");
{
  const m = /async function pushSubscribe\([\s\S]*?\n}\n/.exec(html);
  ok(!!m && /postMessage\(\{\s*type:\s*"tc-inst",\s*slug:\s*INST_SLUG,\s*push:\s*true\s*\}\)/.test(m[0]),
     "pushSubscribe 가 { type:\"tc-inst\", slug: INST_SLUG, push:true } 를 SW 에 보낸다");
  const l = /async function loadPushSub\([\s\S]*?\n}\n/.exec(html);
  ok(!!l && /if\(PUSH_SUB && INST_SLUG[^)]*\)\s*reg\.active\.postMessage\(\{\s*type:"tc-inst",\s*slug:\s*INST_SLUG,\s*push:\s*true\s*\}\)/.test(l[0]),
     "loadPushSub — 이미 구독한 기기도 SW 에 기관 주소를 알린다");
  const u = /async function pushUnsubscribe\([\s\S]*?\n}\n/.exec(html);
  ok(!!u && /postMessage\(\{\s*type:"tc-inst-forget",\s*push:\s*true\s*\}\)/.test(u[0]),
     "pushUnsubscribe — SW 의 알림 기관 기억을 지운다");
}

/* ═══ I5 ═══════════════════════════════════════════════════════════════ */
section("I5. OAuth 복귀 직후 주소창에 ?code= 가 남지 않는다 (설치하면 그 주소가 시작 주소다)");
{
  /* 네이버 — 콜백은 origin(/) 으로 오고, INST_SLUG 가 sessionStorage 의 기관으로 /sample?code=… 를 만든 뒤
     handleNaverReturn() 이 쿼리를 걷어 /sample 로 정리해야 한다. */
  const { w } = open("https://app.example.org/?code=abc&state=zzz", {
    session: { "todaysconnection.instSlug": "sample", "todaysconnection.naverState": "zzz" } });
  ok(w.instTest.slug() === "sample", "복귀 주소에서 기관(sample)을 되찾는다");
  ok(w.location.pathname === "/sample" && w.location.search === "", "주소가 /sample 로 정리된다(쿼리 없음)", w.location.href);
}
{
  /* Microsoft — msal-browser 5.x 기본 responseMode 는 fragment 이고, 처리 뒤 clearHash 로 지운다
     (확인: @azure/msal-browser 5.19.0 dist/config/Configuration.mjs · RedirectClient.getRedirectResponse).
     그래서 우리 설정이 responseMode 를 query 로 바꾸지 않는 한 ?code= 가 남을 자리가 없다. */
  const cfg = /new msal\.PublicClientApplication\(\{[\s\S]*?\}\);/.exec(html);
  ok(!!cfg && !/responseMode|serverResponseType/.test(cfg[0]), "MSAL 설정이 기본 응답 방식(fragment)을 바꾸지 않는다");
  ok(!!cfg && !/navigateToLoginRequestUrl\s*:\s*false/.test(cfg[0]),
     "MSAL 이 로그인을 시작한 기관 주소(/sample)로 되돌아가는 기본 동작(navigateToLoginRequestUrl)을 끄지 않는다");
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
