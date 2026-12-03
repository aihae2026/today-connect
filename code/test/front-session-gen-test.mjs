/*
 * 프론트 — 로그인 전환 뒤 늦게 도착한 응답이 다음 세션에 섞이지 않는가 (2026-10-29 지적 1-4 · SESSION_GEN)
 *
 * 왜 있나 — 관리자 로그인 직후 로더(loadFromCache → loadFromServer → loadPcMode)가 날아가는 동안
 * 로그아웃하거나 강사가 들어오면, 늦게 도착한 관리자 명단이 _installLoaded 로 CLASSES·CUR·SERVER.on·
 * SERVER_CLASS_IDS 를 덮었다. 기기를 넘겨받은 사람 화면에 앞사람 기관의 참여자 실명이 깔리고,
 * 강사의 CUR 이 남의 수업으로 바뀐다. 정본은 세대(SESSION_GEN)를 두어 이 응답을 버린다.
 *
 * 보는 것:
 *   1절  지연된 loadFromServer → leave → 응답 해제 → 상태 불변(명단·SERVER.on·SERVER_CLASS_IDS)
 *   2절  그 사이 강사가 코드로 들어옴 → 늦은 관리자 명단이 와도 CUR.id·출입증 토큰 유지
 *   3절  loadFromCache(IndexedDB 사본) 지연 → leave → 해제 → 사본이 깔리지 않고 서버 조회도 안 나간다
 *   4절  로그아웃 뒤(다음 사람 로그인 뒤) 이전 세션의 폴링 콜백이 돌아도 아무것도 부르지 않고 스스로 멈춘다
 *   5절  부팅 때 공개 목록 조회가 늦게 와도 로그인한 관리자의 CLASSES 를 덮지 않는다
 *   6절  leave() 는 이메일이 없어도 tc-sync 세대를 올리고(tcSyncInvalidate) 서버 명단 rows 를 비운다
 *
 * 변이 확인: TC_INDEX_FILE=<세대 검사를 지운 index.html> 로 돌리면 빨개져야 한다.
 * 실행: node test/front-session-gen-test.mjs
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
    if (p === "/api/sync-key") return { ok: true, issued: true, last4: "Z9Z9" };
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
    },
  });
  const w = dom.window;
  const release = (rx) => { for (const h of held.filter((x) => rx.test(x.p))) { held.splice(held.indexOf(h), 1); h.release(); } };
  return { dom, w, T: w.genTest, calls, held, release, errors, intervals, cleared };
}

/* ═════════════════════════════════════════════════════════════════════════ */
section("1. 지연된 loadFromServer → leave → 해제 → 상태 불변");
{
  const E = open({ hold: [/^\/api\/classes$/] });
  await tick();
  ok("정본이 오류 없이 뜨고 공개 목록을 받았다", E.errors.length === 0 && E.T.st().ids.includes("pub1"), E.errors.join(" | "));
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick();
  ok("관리자 수업 목록 요청이 날아가 대기 중이다", E.held.some((h) => h.p === "/api/classes"));
  await E.T.leave();
  const before = E.T.st();
  ok("로그아웃 직후 세션·토큰이 비었다", before.session === null && before.token === null && before.on === false);
  E.release(/^\/api\/classes$/);
  await tick(60);
  const after = E.T.st();
  ok("★ 늦게 온 관리자 목록이 CLASSES 에 깔리지 않았다", !after.ids.includes("adm1"), JSON.stringify(after.ids));
  ok("★ 늦게 온 관리자 명단(실명)이 메모리에 없다", !after.names.includes("가상 관리 명단"), JSON.stringify(after.names));
  ok("★ SERVER.on 이 다시 켜지지 않았다", after.on === false);
  ok("★ SERVER_CLASS_IDS 가 늦은 응답으로 바뀌지 않았다",
    JSON.stringify(after.serverIds) === JSON.stringify(before.serverIds), JSON.stringify(after.serverIds));
  ok("★ CUR 이 바뀌지 않았다", after.cur === before.cur, `${before.cur} → ${after.cur}`);
  ok("늦은 응답 뒤 PC 모드 조회가 나가지 않았다(로그아웃한 세션의 후속 호출 없음)",
    !E.calls.some((c) => c.p === "/api/admin/pc-mode"));
  ok("공개 화면 그대로다", E.w.document.getElementById("closed").hidden === false);
  E.dom.window.close();
}

section("2. 그 사이 강사가 코드로 들어옴 → 늦은 관리자 명단이 와도 CUR.id 유지");
{
  const E = open({ hold: [/^\/api\/classes$/] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick();
  await E.T.leave();
  E.T.openTeacherGate("pub1");
  E.T.submitCode("123456");
  await tick(60);
  const mid = E.T.st();
  ok("강사가 공개 수업으로 들어왔다", mid.session && mid.session.kind === "tch" && mid.cur === "pub1", JSON.stringify(mid));
  ok("강사 출입증으로 갈아탔다", mid.token === "pass-tch" && mid.on === true);
  E.release(/^\/api\/classes$/);
  await tick(60);
  const after = E.T.st();
  ok("★ 늦게 온 관리자 목록이 와도 강사의 CUR.id 가 그대로다", after.cur === "pub1", after.cur);
  ok("★ 강사 세션의 CLASSES 에 관리자 수업이 섞이지 않았다", !after.ids.includes("adm1"), JSON.stringify(after.ids));
  ok("★ 관리자 실명이 강사 화면 메모리에 없다", !after.names.includes("가상 관리 명단"), JSON.stringify(after.names));
  ok("★ 출입증 토큰이 그대로다", after.token === "pass-tch", after.token);
  ok("강사 명단은 그대로 있다", after.names.includes("가상 강사반"));
  ok("강사 화면 그대로다", after.session && after.session.kind === "tch");
  E.dom.window.close();
}

section("3. loadFromCache 지연 → leave → 해제 → 사본이 깔리지 않는다");
{
  const cache = { release: null, rosterCalls: 0 };
  const E = open({
    tcStubs: () => ({
      tcSyncGet: (name) => {
        if (String(name).endsWith("::classes")) {
          return new Promise((r) => { cache.release = () => r({ classes: [{ id: "cache1", name: "사본 수업", day: todayDay, time: "09:00-10:00" }] }); });
        }
        cache.rosterCalls++;
        return Promise.resolve({ roster: [{ memberNo: "C001", name: "가상 사본 명단", history: [] }] });
      },
    }),
  });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick();
  ok("사본 읽기가 대기 중이다", typeof cache.release === "function");
  await E.T.leave();
  const before = E.T.st();
  const callsBefore = E.calls.length;
  cache.release();
  await tick(60);
  const after = E.T.st();
  ok("★ 늦게 온 사본 목록이 CLASSES 에 깔리지 않았다", !after.ids.includes("cache1"), JSON.stringify(after.ids));
  ok("★ 사본 실명이 메모리에 없다", !after.names.includes("가상 사본 명단"));
  ok("★ CUR·SERVER_CLASS_IDS 가 바뀌지 않았다",
    after.cur === before.cur && JSON.stringify(after.serverIds) === JSON.stringify(before.serverIds));
  ok("★ 로그아웃한 세션의 뒤이은 서버 조회(/api/classes)가 나가지 않았다",
    !E.calls.slice(callsBefore).some((c) => c.p === "/api/classes"), JSON.stringify(E.calls.slice(callsBefore)));
  E.dom.window.close();
}

section("4. 로그아웃 뒤 이전 세션의 폴링 콜백");
{
  const E = open();
  await tick();
  E.T.loginAdmin("a@sample-test.or.kr");
  await tick(60);
  const pollA = E.intervals.filter((x) => x.ms === 5 * 60 * 1000).at(-1);
  ok("관리자 A 의 5분 폴링 타이머가 섰다", !!pollA);
  await E.T.leave();
  ok("leave() 가 A 타이머를 지웠다", E.cleared.includes(pollA.id));
  E.T.loginAdmin("b@sample-test.or.kr");
  await tick(60);
  const pollB = E.intervals.filter((x) => x.ms === 5 * 60 * 1000).at(-1);
  ok("관리자 B 의 폴링 타이머가 새로 섰다", !!pollB && pollB.id !== pollA.id && E.T.st().on === true);
  const callsBefore = E.calls.length;
  /* 이미 큐에 올라 있던 A 의 콜백이 B 로그인 뒤에 한 번 돈다고 친다. */
  pollA.fn();
  await tick(60);
  const extra = E.calls.slice(callsBefore);
  ok("★ 이전 세션(A)의 폴링 콜백은 아무 요청도 내지 않는다", extra.length === 0, JSON.stringify(extra));
  ok("★ 이전 세션의 콜백은 B 의 타이머를 건드리지 않는다", E.w._tcPollTimer === pollB.id);
  /* B 의 콜백은 정상 동작한다 — 세대 검사가 폴링 자체를 죽인 것이 아니다. */
  pollB.fn();
  await tick(60);
  ok("현재 세션(B)의 폴링 콜백은 목록을 다시 받는다", E.calls.slice(callsBefore).some((c) => c.p === "/api/classes"));
  await E.T.leave();
  const callsAfterLeave = E.calls.length;
  pollB.fn();
  await tick(60);
  ok("★ 로그아웃 뒤 B 의 콜백도 아무 요청을 내지 않는다", E.calls.length === callsAfterLeave);
  E.dom.window.close();
}

section("5. 부팅 때 공개 목록이 늦게 와도 로그인한 관리자의 CLASSES 를 덮지 않는다");
{
  const E = open({ hold: [/^\/api\/public\/sample\/classes$/] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick(60);
  ok("관리자 목록이 들어왔다", E.T.st().ids.includes("adm1") && E.T.st().on === true);
  E.release(/^\/api\/public\/sample\/classes$/);
  await tick(60);
  const after = E.T.st();
  ok("★ 늦은 공개 목록이 관리자 CLASSES 를 덮지 않았다", after.ids.includes("adm1") && !after.ids.includes("pub1"), JSON.stringify(after.ids));
  ok("★ 관리자 명단(rows)이 그대로다", after.names.includes("가상 관리 명단"));
  ok("★ CUR 이 관리자 수업 그대로다", after.cur === "adm1", after.cur);
  E.dom.window.close();
}

section("6. leave() — 이메일 없이도 tc-sync 세대를 올리고, 서버 명단 rows 를 비운다");
{
  const inv = { n: 0 }, clr = [];
  const E = open({ tcStubs: () => ({ tcSyncInvalidate: () => ++inv.n, tcSyncClear: async (e) => { clr.push(e); return 0; } }) });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick(60);
  ok("로그인 상태에서 관리자 명단이 메모리에 있다", E.T.st().names.includes("가상 관리 명단"));
  const g0 = E.T.st().gen;
  await E.T.leave();
  ok("★ leave() 가 세대를 올렸다", E.T.st().gen > g0);
  ok("★ leave() 가 서버에서 받은 명단 rows 를 비웠다", E.T.st().names.length === 0, JSON.stringify(E.T.st().names));
  ok("이메일이 있으면 청소(tcSyncClear)도 부른다", clr.length === 1);
  /* 이메일 없는 세션(강사 출입증) — tcSyncClear 는 못 부르지만 세대는 올라가야 한다. */
  const n0 = inv.n;
  E.T.openTeacherGate(E.T.st().ids[0]);   /* 로그아웃 뒤에도 공개 카드에 남은 수업 정보로 코드 창을 연다 */
  E.T.submitCode("123456");
  await tick(60);
  ok("강사로 들어왔다(이메일 없음)", E.T.st().session && E.T.st().session.kind === "tch");
  const clrBefore = clr.length;
  await E.T.leave();
  ok("★ 이메일 없는 로그아웃에서도 tcSyncInvalidate 가 불렸다", inv.n > n0);
  ok("이메일이 없으니 청소는 부르지 않았다", clr.length === clrBefore);
  E.dom.window.close();
}

section("7. 관리자 전용 로더(강사 코드·발송 규칙·발송 자격·IP 고정·동기화 키·기관 관리자·푸시·사람 카드) — 늦은 응답을 버린다");
{
  const ADMIN_ONLY = /^\/api\/(instructor-codes|sms\/policy|sms\/templates|sms\/config|admin\/ip-lock|sync-key|institution\/admins|institution\/members|push\/config|interventions)$/;
  const E = open({ hold: [ADMIN_ONLY] });
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick(60);
  E.T.startAdminLoaders();
  await tick();
  const pending = E.held.slice();   /* 관리자 세션에서 날아간 요청들 */
  ok("관리자 전용 조회가 날아가 대기 중이다(강사 코드 포함)", pending.some((h) => h.p === "/api/instructor-codes") && pending.length >= 9,
    pending.map((h) => h.p).join(","));
  await E.T.leave();
  E.T.openTeacherGate(E.T.st().ids[0]);
  E.T.submitCode("123456");
  await tick(60);
  ok("그 사이 강사가 들어왔다", E.T.st().session && E.T.st().session.kind === "tch");
  for (const h of pending) { E.held.splice(E.held.indexOf(h), 1); h.release(); }
  await tick(80);
  const m = E.T.adminMem();
  ok("★ 늦게 온 강사 코드 전체가 CODE_ROWS 에 들어가지 않았다", m.codes === 0, String(m.codes));
  ok("★ 강사 코드가 DOM 어디에도 없다", !m.body.includes("987654"));
  ok("★ 발송 규칙·템플릿·장치 상태가 들어가지 않았다", m.policyDelay !== 99 && m.tpls === 0 && m.auto === null);
  ok("★ 발송 자격·IP 고정·동기화 키·푸시 설정이 들어가지 않았다",
    m.smsCfg === null && m.ipLock === null && m.syncKey === null && m.pushCfg === null,
    JSON.stringify({ s: m.smsCfg, i: m.ipLock, k: m.syncKey, p: m.pushCfg }));
  ok("★ 기관 관리자·추가 계정 이메일이 DOM 에 없다", !m.body.includes("secret-admin@") && !m.body.includes("secret-member@"));
  ok("★ 사람 카드 개입 이력이 들어가지 않았다", m.personIv === false);
  ok("강사 화면 그대로다", E.T.st().session && E.T.st().session.kind === "tch" && E.T.st().cur === "pub1");
  E.dom.window.close();
}

section("8. leave() 는 이미 받아 둔 관리자 전용 메모리·DOM 도 비운다");
{
  const E = open();
  await tick();
  E.T.loginAdmin("adm@sample-test.or.kr");
  await tick(60);
  E.T.startAdminLoaders();
  await tick(80);
  const a = E.T.adminMem();
  ok("로그인 중에는 관리자 전용 상태가 채워져 있다",
    a.codes === 1 && a.smsCfg && a.ipLock && a.syncKey && a.policyDelay === 99 && a.tpls === 1 && a.body.includes("secret-admin@"),
    JSON.stringify({ c: a.codes, d: a.policyDelay, t: a.tpls }));
  await E.T.leave();
  const b = E.T.adminMem();
  ok("★ CODE_ROWS 를 비웠고 코드 표 DOM 에도 강사 코드가 없다", b.codes === 0 && !b.body.includes("987654"));
  ok("★ 발송 규칙·템플릿·장치 상태를 기본값으로 되돌렸다", b.policyDelay !== 99 && b.tpls === 0 && b.auto === null);
  ok("★ 발송 자격·IP 고정·동기화 키·푸시 설정을 비웠다", b.smsCfg === null && b.ipLock === null && b.syncKey === null && b.pushCfg === null);
  ok("★ 기관 관리자 명단 DOM 을 비웠다", !b.body.includes("secret-admin@") && !b.body.includes("secret-member@"));
  ok("★ 사람 카드 개입 이력을 비웠다", b.personIv === false);
  E.dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-session-gen: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
