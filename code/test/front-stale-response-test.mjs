/*
 * 프론트 — 로그아웃 뒤 늦게 온 응답이 이전 권한을 되살리지 않는가 (2026-11-12 2차 지적 1-2)
 *
 * 왜 있나 — 1차(1-4)는 명단 로더마다 세대(SESSION_GEN) 검사를 붙였다. 2차 검토에서 빠진 경로가 나왔고,
 * 재현해 보니 셋 다 실제로 새었다:
 *   · 토큰 갱신(refreshProviderToken) — 관리자 갱신 대기 중 로그아웃 → 강사 입장 → 갱신 응답이 강사 출입증을 관리자 토큰으로 덮음
 *   · 동기화 키 발급 — 로그아웃 뒤 응답이 SYNC_KEY_ST 를 되살리고 키 평문을 DOM 에 남김
 *   · 강사 코드 발급 — 로그아웃 뒤 응답이 CODE_ROWS(모든 수업의 강사 코드)를 되살림
 * 정본은 api()·apiGet() 한 곳에서 요청 세대를 고정해 바뀌었으면 STALE 오류로 던지고, 갱신도 세대가 바뀌면 버린다.
 *
 * 보는 것:
 *   0절  대조 — 로그아웃하지 않으면 같은 응답이 정상 반영된다(시험이 헛돌지 않는다는 증거)
 *   1~3절  위 세 경로 — 늦은 응답이 상태·화면을 바꾸지 않는다
 *   4절  STALE 은 다음 사람 화면의 알림·오류칸에 뜨지 않는다
 *
 * 변이 확인: TC_INDEX_FILE=<api()·refreshProviderToken 세대 검사를 지운 index.html> 로 돌리면 빨개져야 한다.
 * MSAL: 시험 환경에는 SDK 가 없어 가짜 PublicClientApplication 을 심고, client ID 가 비어도(공개 예시 설정) 만들게 한다.
 * 실행: node test/front-stale-response-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const html = fs.readFileSync(process.env.TC_INDEX_FILE || path.join(here, "../deploy/index.html"), "utf8").replace("if(!p.clientId) return null;", "");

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
window.genTest = {
  st(){ return {
    session: SESSION ? { kind: SESSION.kind } : null,
    on: SERVER.on, token: SERVER.token,
    cur: CUR ? CUR.id : null,
    ids: CLASSES.map(c => c.id),
    names: CLASSES.flatMap(c => (c.rows || []).map(r => r.name)),
    serverIds: [...SERVER_CLASS_IDS],
    gen: SESSION_GEN,
  }; },
  loginAdmin(email){
    completeProviderLogin("Google", { ok:true, mode:"adm", email, name:"가상 관리자", institution:{ name:"가상기관" } }, false, "tok-" + email);
  },
  leave(){ return leave(); },
  mem(){ return { token: SERVER.token, syncKey: SYNC_KEY_ST, codes: CODE_ROWS.length, plain: (document.getElementById('syncKeyPlain')||{}).textContent || '', body: document.body.innerHTML }; },
  fakeMsal(){ msalInitDone = true; SERVER.provider = 'Microsoft'; return !!msalApp; },
  refresh(){ return refreshProviderToken(); },
  clickId(id){ const b = document.getElementById(id); b.disabled = false; b.dispatchEvent(new MouseEvent('click', { bubbles: true })); },
  clickIssue(cid){ const b = document.createElement('button'); b.dataset.codeIssue = cid; document.body.appendChild(b); b.dispatchEvent(new MouseEvent('click', { bubbles: true })); },
  adminMem(){ return {
    codes: CODE_ROWS.length, smsCfg: SMS_CFG, policyDelay: POLICY.delay_min, auto: AUTO_ST, tpls: TPLS.length,
    ipLock: IP_LOCK_ST, syncKey: SYNC_KEY_ST, pushCfg: PUSH_CFG, personIv: PERSON_IV.has("A001"),
    body: document.body.innerHTML,
  }; },
  startAdminLoaders(){
    loadCodes(); loadPolicy(); loadSmsConfig(); loadIpLock(); loadSyncKey();
    renderInstAdmins(); renderInstMembers(); loadPushSub(); togglePersonCard("A001");
  },
  openTeacherGate(id){ const c = CLASSES.find(x => x.id === id); CUR = c; openGate("tch", null, c); },
  submitCode(v){ document.getElementById("gateInput").value = v; submitGate(); },
};
</script>`;

/* hold: 경로 정규식 목록 — 맞는 요청은 release() 할 때까지 응답을 잡아 둔다. */
function open({ hold = [], tcStubs = null } = {}) {
  const errors = [], calls = [], held = [], intervals = [], cleared = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const respond = (p, method) => {
    if (p === "/api/public/sample/classes") return { ok: true, institution: {}, classes: [
      { id: "pub1", name: "공개 수업", day: todayDay, time: "10:00-11:00", place: "1층", cap: 10, enr: 1 }] };
    if (p === "/api/classes" && method === "GET") return { ok: true, classes: [
      { id: "adm1", name: "관리자 수업", day: todayDay, time: "13:00-14:00", place: "2층", cap: 10, enr: 1 }] };
    if (p === "/api/classes/adm1/roster") return { ok: true, roster: [{ memberNo: "A001", name: "가상 관리 명단", history: [] }] };
    if (p === "/api/classes/pub1/roster") return { ok: true, class: { name: "공개 수업", day: todayDay, time: "10:00-11:00" },
      roster: [{ memberNo: "T001", name: "가상 강사반", history: [] }] };
    if (p === "/api/public/sample/instructor-codes/session") return { ok: true, token: "pass-tch", classId: "pub1", tch: "가상 강사" };
    if (p === "/api/terms") return { ok: true, available: false };
    if (p === "/api/admin/pc-mode") return { ok: true, mode: "server", pendingHandover: [] };
    if (p === "/api/interventions") return { ok: true, items: [{ classId: "adm1", memberNo: "A001", sessionDate: "2026-10-01", action: "유선연락" }] };
    /* 관리자 전용 화면 — 비밀처럼 보이는 표식값으로 남았는지 찾는다 */
    if (p === "/api/instructor-codes") return { ok: true, codes: [{ classId: "adm1", className: "관리자 수업", day: todayDay, time: "13:00", code: "987654", exp: "2099-12-31" }] };
    if (p === "/api/sms/policy") return { ok: true, policy: { delay_min: 99 }, auto: { alive: true } };
    if (p === "/api/sms/templates") return { ok: true, templates: [{ id: 1, name: "비밀템플릿", body: "본문", sort: 0 }] };
    if (p === "/api/sms/config") return { ok: true, configured: true, fromTail: "9999" };
    if (p === "/api/admin/ip-lock") return { ok: true, available: true, enabled: true, allow: ["203.0.113.9"] };
    if (p === "/api/sync-key") return method === "POST" ? { ok: true, issued: true, key: "tcsync_SECRET_OLDADMIN", createdAt: "x" } : { ok: true, issued: true, last4: "Z9Z9" };
    if (p === "/api/institution/admins") return { ok: true, admins: [{ email: "secret-admin@sample-test.or.kr", granted_by: "first-login" }] };
    if (p === "/api/institution/members") return { ok: true, members: [{ email: "secret-member@sample-test.or.kr", role: "staff", invited_by: "a" }] };
    if (p === "/api/push/config") return { ok: true, publicKey: "pk", ready: true, total: 3, mine: [] };
    return { ok: true };
  };
  const dom = new JSDOM(html + BRIDGE, {
    url: "https://app.example.org/sample", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} });
      w.scrollTo = () => {};
      w.alert = () => {};
      w.confirm = () => true;
      const realSet = w.setInterval.bind(w), realClear = w.clearInterval.bind(w);
      w.setInterval = (fn, ms, ...a) => { const id = realSet(fn, ms, ...a); intervals.push({ id, fn, ms }); return id; };
      w.clearInterval = (id) => { cleared.push(id); return realClear(id); };
      w.fetch = (url, opts = {}) => {
        const p = new URL(String(url), "https://app.example.org").pathname;
        const method = opts.method || "GET";
        calls.push({ p, method });
        const body = respond(p, method);
        const res = () => ({ ok: true, status: 200, json: async () => body });
        if (hold.some((rx) => rx.test(p))) return new Promise((r) => held.push({ p, release: () => r(res()) }));
        return Promise.resolve(res());
      };
      if (tcStubs) Object.assign(w, tcStubs(w));
      let res = null;
      w.msal = { PublicClientApplication: class { getAllAccounts(){ return [{}]; } acquireTokenSilent(){ return new Promise(r => { res = r; }); } initialize(){ return Promise.resolve(); } handleRedirectPromise(){ return Promise.resolve(null); } } };
      w.__msalResolve = (t) => res && res({ idToken: t });
    },
  });
  const w = dom.window;
  const release = (rx) => { for (const h of held.filter((x) => rx.test(x.p))) { held.splice(held.indexOf(h), 1); h.release(); } };
  return { dom, w, T: w.genTest, calls, held, release, errors, intervals, cleared };
}


section("0. 대조 — 로그아웃하지 않으면 정상 반영");
{
  const E = open({ hold: [/^\/api\/sync-key$/, /^\/api\/instructor-codes$/] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr"); await tick(80);
  E.release(/^\/api\/instructor-codes$/); await tick(40);
  ok("가짜 MSAL 준비", E.T.fakeMsal());
  const p = E.T.refresh(); E.w.__msalResolve("NEW-ADMIN-IDTOKEN"); await p; await tick(20);
  ok("갱신 응답이 같은 세션이면 토큰이 바뀐다", E.T.mem().token === "NEW-ADMIN-IDTOKEN", E.T.mem().token);
  E.T.clickId("syncKeyIssue"); await tick(); E.release(/^\/api\/sync-key$/); await tick(60);
  ok("같은 세션의 동기화 키 발급 응답은 반영된다", !!E.T.mem().syncKey && E.T.mem().plain.includes("tcsync_SECRET_OLDADMIN"), E.T.mem().plain);
  E.dom.window.close();
}

section("1. 토큰 갱신 — 갱신 대기 중 로그아웃 → 강사 로그인 → 갱신 응답 도착");
{
  const E = open();
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr"); await tick(80);
  ok("가짜 MSAL 준비", E.T.fakeMsal());
  const p = E.T.refresh();
  await E.T.leave();
  E.T.openTeacherGate("pub1"); E.T.submitCode("123456"); await tick(80);
  const mid = E.T.mem().token;
  E.w.__msalResolve("OLD-ADMIN-IDTOKEN"); await p; await tick(20);
  const after = E.T.mem().token;
  ok("강사 출입증으로 바뀐 뒤 늦은 갱신이 관리자 토큰을 되살리지 않는다", after !== "OLD-ADMIN-IDTOKEN", `강사 토큰 ${mid} → 응답 뒤 ${after}`);
  E.dom.window.close();
}
section("2. 동기화 키 발급 — 발급 대기 중 로그아웃 → 응답 도착");
{
  const E = open({ hold: [/^\/api\/sync-key$/] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr"); await tick(80);
  E.T.clickId("syncKeyIssue"); await tick();
  ok("발급 요청이 대기 중", E.held.some(h => h.p === "/api/sync-key"));
  await E.T.leave();
  E.release(/^\/api\/sync-key$/); await tick(60);
  const m = E.T.mem();
  ok("늦은 발급 응답이 SYNC_KEY_ST 를 되살리지 않는다", !m.syncKey, JSON.stringify(m.syncKey));
  ok("늦은 발급 응답의 키 평문이 화면(DOM)에 남지 않는다", !m.body.includes("tcsync_SECRET_OLDADMIN"), m.plain);
  E.dom.window.close();
}
section("3. 강사 코드 발급 — 대기 중 로그아웃 → 응답 도착");
{
  const E = open({ hold: [/^\/api\/instructor-codes$/] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr"); await tick(80);
  E.release(/^\/api\/instructor-codes$/); await tick(40);
  E.T.clickIssue("adm1"); await tick();
  ok("코드 발급 요청이 대기 중", E.held.some(h => h.p === "/api/instructor-codes"));
  await E.T.leave();
  ok("로그아웃 직후 CODE_ROWS 비었다", E.T.mem().codes === 0);
  E.release(/^\/api\/instructor-codes$/); await tick(60);
  const m = E.T.mem();
  ok("늦은 응답이 CODE_ROWS(강사 코드)를 되살리지 않는다", m.codes === 0, String(m.codes));
  ok("늦은 응답의 코드(987654)가 화면에 남지 않는다", !m.body.includes("987654"));
  E.dom.window.close();
}
section("4. STALE 은 다음 사람에게 알리지 않는다");
{
  const E = open({ hold: [/^\/api\/sync-key$/] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr"); await tick(80);
  E.T.clickId("syncKeyIssue"); await tick();
  await E.T.leave();
  E.release(/^\/api\/sync-key$/); await tick(80);
  const b = E.T.mem().body;
  const shown = b.indexOf("이전 로그인에서 보낸 요청"); const ctx = shown >= 0 ? b.slice(Math.max(0, shown - 300), shown + 80) : "";
  ok("STALE 문구가 화면 어디에도 없다", !/>[^<]*이전 로그인에서 보낸 요청/.test(b.replace(/<script[\s\S]*?<\/script>/g, "")), ctx);
  ok("동기화 키 오류칸이 비어 있다", (E.w.document.getElementById("syncKeyErr") || {}).textContent === "");
  ok("오류 없이 끝났다", E.errors.length === 0, E.errors.join(" | "));
  E.dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-stale-response: ${pass} 통과 · ${fail} 실패`);
if (fail) process.exit(1);
