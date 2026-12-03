/*
 * 프론트 — 늦게 온 제공자 로그인 응답이 그 사이 바뀐 세션을 덮지 않는가 (2026-11-25 외부 검토 지적 1)
 *
 * 왜 있나 — 네이버 로그인(handleNaverReturn)은 돌아온 code 를 /api/auth/naver-login 으로 보내고, 응답이 오면
 * 곧장 completeProviderLogin() 을 불렀다. 그 함수가 스스로 SESSION_GEN 을 올리므로 api() 의 세대 검사로는 못 막는다.
 * 응답을 기다리는 사이 로그아웃하거나 강사 코드로 들어오면, 늦게 온 관리자 응답이 그 세션을 관리자 세션으로 덮었다.
 * 정본은 로그인을 시작할 때 세대를 잡고, 성공·실패(알림 포함)를 반영하기 전에 비교해 바뀌었으면 버린다.
 * Microsoft·Google 이 모이는 afterProviderLogin() 은 성공 경로는 이미 막혀 있었고, 실패 알림만 새던 것을 함께 막았다.
 *
 * 보는 것:
 *   0절  대조 — 방해가 없으면 네이버 로그인이 정상으로 관리자 세션을 연다(시험이 헛돌지 않는다는 증거)
 *   1절  응답 대기 중 로그아웃 → 늦은 응답이 토큰·화면을 바꾸지 않는다
 *   2절  응답 대기 중 강사 코드 입장 → 강사 출입증·강사 화면이 그대로다
 *   3절  응답 대기 중 로그아웃 → 늦은 **실패**도 알림을 띄우지 않는다(대조: 방해가 없으면 알림이 뜬다)
 *   4절  afterProviderLogin(Microsoft·Google 공통) — 대기 중 로그아웃 뒤 실패 알림을 띄우지 않는다(대조 포함)
 *
 * 변이 확인: TC_INDEX_FILE=<handleNaverReturn 의 세대 검사를 지운 index.html> 로 돌리면 1·2·3절이 빨개져야 한다.
 * 실행: node test/front-login-race-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const html = fs.readFileSync(process.env.TC_INDEX_FILE || path.join(here, "../deploy/index.html"), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const todayDay = DAYS[new Date(Date.now() + 9 * 3600 * 1000).getUTCDay()];

const BRIDGE = `
<script>
window.lrTest = {
  st(){ return { session: SESSION ? { kind: SESSION.kind } : null, token: SERVER.token, provider: SERVER.provider,
                 me: ME ? ME.email : null, screen: SCREENS.filter(id => { const el = document.getElementById(id); return el && !el.hidden; }).join(","),
                 tab: (document.querySelector('#tabs .tab.on')||{}).dataset?.t || null }; },
  leave(){ return leave(); },
  openTeacherGate(id){ const c = CLASSES.find(x => x.id === id); CUR = c; openGate("tch", null, c); },
  submitCode(v){ document.getElementById("gateInput").value = v; submitGate(); },
  afterLogin(label, tok){ return afterProviderLogin(label, tok, false); },
};
</script>`;

/* naver: 네이버 콜백으로 돌아온 주소로 연다. naverFail: 응답 본문을 읽다 실패(→ 실패 알림 경로). meFail: /api/me 실패. */
function open({ naver = true, naverFail = false, meFail = false, hold = [] } = {}) {
  const errors = [], calls = [], held = [], alerts = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const respond = (p, method) => {
    if (p === "/api/public/sample/classes") return { ok: true, institution: {}, classes: [
      { id: "pub1", name: "공개 수업", day: todayDay, time: "10:00-11:00", place: "1층", cap: 10, enr: 1 }] };
    if (p === "/api/auth/naver-login") return { ok: true, mode: "adm", email: "naver-adm@sample-test.or.kr", name: "가상 관리자",
      institution: { name: "가상기관", slug: "sample" }, accessToken: "tok-NAVER-ADMIN" };
    if (p === "/api/me") return { ok: true, mode: "adm", email: "ms-adm@sample-test.or.kr", name: "가상 관리자", institution: { name: "가상기관" } };
    if (p === "/api/classes" && method === "GET") return { ok: true, classes: [] };
    if (p === "/api/classes/pub1/roster") return { ok: true, class: { name: "공개 수업", day: todayDay, time: "10:00-11:00" },
      roster: [{ memberNo: "T001", name: "가상 강사반", history: [] }] };
    if (p === "/api/public/sample/instructor-codes/session") return { ok: true, token: "pass-tch", classId: "pub1", tch: "가상 강사" };
    if (p === "/api/terms") return { ok: true, available: false };
    if (p === "/api/admin/pc-mode") return { ok: true, mode: "server", pendingHandover: [] };
    return { ok: true };
  };
  const url = "https://app.example.org/sample" + (naver ? "?code=CODE1&state=STATE1" : "");
  const dom = new JSDOM(html + BRIDGE, {
    url, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} });
      w.scrollTo = () => {};
      w.alert = (m) => alerts.push(String(m));
      w.confirm = () => true;
      if (naver) w.sessionStorage.setItem("todaysconnection.naverState", "STATE1");
      w.fetch = (u, opts = {}) => {
        const p = new URL(String(u), "https://app.example.org").pathname;
        const method = opts.method || "GET";
        calls.push({ p, method });
        const body = respond(p, method);
        const broken = (p === "/api/auth/naver-login" && naverFail) || (p === "/api/me" && meFail);
        const res = () => ({ ok: true, status: 200, json: async () => { if (broken) throw new Error("가상 응답 오류"); return body; } });
        if (hold.some((rx) => rx.test(p))) return new Promise((r) => held.push({ p, release: () => r(res()) }));
        return Promise.resolve(res());
      };
    },
  });
  const w = dom.window;
  const release = (rx) => { for (const h of held.filter((x) => rx.test(x.p))) { held.splice(held.indexOf(h), 1); h.release(); } };
  return { dom, w, T: w.lrTest, calls, held, release, errors, alerts };
}
const NAVER = /^\/api\/auth\/naver-login$/;
const ME_RX = /^\/api\/me$/;

section("0. 대조 — 방해가 없으면 네이버 로그인이 관리자 세션을 연다");
{
  const E = open({ hold: [NAVER] });
  await tick();
  ok("네이버 확인 요청이 대기 중", E.held.some((h) => h.p === "/api/auth/naver-login"));
  E.release(NAVER); await tick(80);
  const s = E.T.st();
  ok("관리자 세션이 열린다", s.session && s.session.kind === "staff", JSON.stringify(s));
  ok("관리자 토큰이 들어간다", s.token === "tok-NAVER-ADMIN", String(s.token));
  ok("제공자는 네이버", s.provider === "네이버", String(s.provider));
  ok("관리자 화면(page)", s.screen === "page", s.screen);
  ok("로그인 실패 알림 없음", !E.alerts.some((a) => /로그인|연결하지 못했|세션/.test(a)), E.alerts.join(" | "));
  E.dom.window.close();
}

section("1. 응답 대기 중 로그아웃 → 늦은 관리자 응답 도착");
{
  const E = open({ hold: [NAVER] });
  await tick();
  ok("네이버 확인 요청이 대기 중", E.held.some((h) => h.p === "/api/auth/naver-login"));
  await E.T.leave(); await tick();
  const mid = E.T.st();
  E.release(NAVER); await tick(80);
  const s = E.T.st();
  ok("세션이 열리지 않는다(로그아웃 상태 유지)", s.session === null, JSON.stringify(s.session));
  ok("관리자 토큰이 들어가지 않는다", s.token !== "tok-NAVER-ADMIN" && s.token === mid.token, `${mid.token} → ${s.token}`);
  ok("ME 가 늦은 응답으로 채워지지 않는다", s.me === null, String(s.me));
  ok("화면이 그대로다", s.screen === mid.screen, `${mid.screen} → ${s.screen}`);
  ok("알림 없음", E.alerts.length === 0, E.alerts.join(" | "));
  E.dom.window.close();
}

section("2. 응답 대기 중 강사 코드 입장 → 늦은 관리자 응답 도착");
{
  const E = open({ hold: [NAVER] });
  await tick();
  E.T.openTeacherGate("pub1"); E.T.submitCode("123456"); await tick(80);
  const mid = E.T.st();
  ok("강사 세션이 먼저 열렸다", mid.session && mid.session.kind === "tch" && mid.token === "pass-tch", JSON.stringify(mid));
  E.release(NAVER); await tick(80);
  const s = E.T.st();
  ok("강사 세션이 그대로다", s.session && s.session.kind === "tch", JSON.stringify(s.session));
  ok("강사 출입증이 관리자 토큰으로 바뀌지 않는다", s.token === "pass-tch", String(s.token));
  ok("화면·탭이 그대로다", s.screen === mid.screen && s.tab === mid.tab, `${mid.screen}/${mid.tab} → ${s.screen}/${s.tab}`);
  ok("ME 가 관리자로 채워지지 않는다", s.me !== "naver-adm@sample-test.or.kr", String(s.me));
  E.dom.window.close();
}

section("3. 늦은 실패 — 대기 중 로그아웃이면 알림을 띄우지 않는다");
{
  const C = open({ hold: [NAVER], naverFail: true });
  await tick();
  C.release(NAVER); await tick(60);
  ok("대조: 방해가 없으면 실패 알림이 뜬다", C.alerts.some((a) => a.includes("네이버 로그인 확인에 실패")), C.alerts.join(" | "));
  C.dom.window.close();

  const E = open({ hold: [NAVER], naverFail: true });
  await tick();
  await E.T.leave(); await tick();
  E.release(NAVER); await tick(60);
  ok("로그아웃 뒤 늦은 실패 알림이 뜨지 않는다", !E.alerts.some((a) => a.includes("네이버")), E.alerts.join(" | "));
  E.dom.window.close();
}

section("4. afterProviderLogin(Microsoft·Google) — 늦은 실패 알림");
{
  const C = open({ naver: false, hold: [ME_RX], meFail: true });
  await tick();
  const pc = C.T.afterLogin("Google", "ID-TOKEN"); await tick();
  C.release(ME_RX); await pc; await tick(20);
  ok("대조: 방해가 없으면 실패 알림이 뜬다", C.alerts.some((a) => a.includes("서버 확인에 실패")), C.alerts.join(" | "));
  C.dom.window.close();

  const E = open({ naver: false, hold: [ME_RX], meFail: true });
  await tick();
  const p = E.T.afterLogin("Google", "ID-TOKEN"); await tick();
  E.T.openTeacherGate("pub1"); E.T.submitCode("123456"); await tick(80);
  E.release(ME_RX); await p; await tick(20);
  ok("강사 입장 뒤 늦은 실패 알림이 뜨지 않는다", !E.alerts.some((a) => a.includes("서버 확인에 실패")), E.alerts.join(" | "));
  ok("강사 출입증 유지", E.T.st().token === "pass-tch", String(E.T.st().token));
  E.dom.window.close();

  const S = open({ naver: false, hold: [ME_RX] });
  await tick();
  const ps = S.T.afterLogin("Google", "ID-TOKEN"); await tick();
  await S.T.leave(); await tick();
  S.release(ME_RX); await ps; await tick(40);
  ok("로그아웃 뒤 늦은 성공도 세션을 열지 않는다(기존 검사 유지)", S.T.st().session === null && S.T.st().token !== "ID-TOKEN", JSON.stringify(S.T.st()));
  S.dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-login-race-test (${IMPL.name}): ${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
