/*
 * 프론트 — 저장을 기다리는 변경안·진행 중인 저장·동시 로그인이 다음 세션(다른 기관)으로 새지 않는가 (2026-11-25 적대 검증 A~E)
 *
 * 왜 있나 — Google 로그인은 팝업이라 새로고침이 없다. sample 관리자가 명단 미리보기·엑셀 변경안을 띄운 채 로그아웃하고
 * demo 관리자가 로그인하면, 남은 [이 명단을 저장]·[이대로 반영](수업 삭제 포함)이 **demo 토큰으로** 앞 기관 자료를 저장했다.
 *
 * 보는 것:
 *   A   네이버 확인 대기 중 강사 코드 제출 → 네이버가 먼저 도착해도 마지막에 시작한 강사 로그인만 유효(대조: 네이버만이면 관리자)
 *   B   명단 미리보기 → 로그아웃 → demo 로그인 → 미리보기·저장 버튼이 없고 저장 요청 0
 *   B'  (심층 방어) 로그아웃 없이 demo 로 다시 로그인 → 남은 미리보기 [저장] 이 요청을 보내지 않는다
 *   C   폴더 반영(fsApplyNow) — PC 확인 대기 중 로그아웃 → demo 로그인 → 확인 해제 → 쓰기 0
 *   D   엑셀 변경안 → 로그아웃 → demo 로그인 → wbApplyNow 쓰기 0 / D' 로그아웃 없는 재로그인도 0
 *   D2  수업 삭제 포함 엑셀 변경안 상자가 로그아웃 뒤 숨고, demo 에서 삭제 요청이 나가지 않는다
 *   E   applyRoster·wbApplyNow 의 저장 뒤 다시 읽기 대기 중 로그아웃 → 앞 기관 결과를 그리지 않는다(대조 포함)
 *
 * 변이 확인: TC_INDEX_FILE=<leave() 정리·planStale·LOGIN_SEQ·job.changed() 중 하나를 지운 index.html> 로 돌리면 빨개져야 한다.
 * 실행: node test/front-plan-leave-test.mjs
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
const CLS = ["c1", "c2", "c3"].map((id, i) => ({ id, name: "수업" + (i + 1), day: todayDay, time: "1" + i + ":00-1" + (i + 1) + ":00", place: "1층", cap: 10, enr: 0 }));

const BRIDGE = `<script>
window.PL = {
  st(){ return { session: SESSION ? SESSION.kind : null, token: SERVER.token, me: ME && ME.email,
     preview: (document.getElementById("rosterPreview")||{}).innerHTML || "", paste: (document.getElementById("rosterPaste")||{}).value || "",
     pending: !!ROSTER_PENDING, fsPlan: !!FS_PLAN, wbPlan: !!WB_PLAN,
     wbBox: !document.getElementById("wbPlan").hidden, wbMsg: (document.getElementById("wbMsg")||{}).textContent || "" }; },
  login(slug){ completeProviderLogin("Google", { ok:true, mode:"adm", email:"adm@"+slug+".test", name:"가상 관리자 "+slug,
      institution:{ name:"가상기관 "+slug, slug, domain: slug+".test" } }, false, "tok-"+slug); },
  leave(){ return leave(); },
  previewRoster(){ document.getElementById("rosterPaste").value = "수업명\\t회원번호\\t이름\\n수업1\\t9101\\t가상 앞기관 참여자\\n수업2\\t9201\\t가상 앞기관 참여자2";
    document.getElementById("rosterParse").click(); },
  clickApply(){ const b = document.getElementById("rosterApply"); if(!b) return false; b.click(); return true; },
  plan(pin){ const p = { clsUpd:[], clsNew:[], clsDel:[], memRen:[], memDel:[], att:[], bad:[], sheets:{},
      memAdd:["c1","c2"].map(id => ({ classId:id, memberNo:"7"+id.slice(1)+"01", name:"가상 앞기관 엑셀 참여자 "+id })) };
    if(pin) p._job = pinSaveJob(); return p; },
  setFs(pin, verify){ FS_PLAN = this.plan(pin); fsHandle = { pc:true, verify }; },
  fsApplyNow(){ return fsApplyNow(); },
  setWb(pin){ WB_PLAN = this.plan(pin); },
  setWbDel(pin){ WB_PLAN = this.plan(pin); WB_PLAN.memAdd = []; WB_PLAN.clsDel = [{ id:"c3", name:"앞기관수업3" }];
    fsRenderPlan(WB_PLAN, { box:"wbPlan", applyId:"wbPlanApply", cancelId:"wbPlanCancel", delId:"wbPlanDel", title:"t", missTitle:"m", applyLabel:"이대로 반영", source:"s" });
    const d = document.getElementById("wbPlanDel"); if(d) d.checked = true; },
  wbApplyNow(){ return wbApplyNow(); },
  openTeacherGate(id){ const c = CLASSES.find(x => x.id === id); CUR = c; openGate("tch", null, c); },
  submitCode(v){ document.getElementById("gateInput").value = v; submitGate(); },
};
</script>`;

function open({ url = "https://app.example.org/sample", hold = [], naverState } = {}) {
  const calls = [], held = [], alerts = [], errors = [];
  const vc = new VirtualConsole(); vc.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const respond = (p, method) => {
    if (p === "/api/public/sample/classes") return { ok: true, institution: {}, classes: CLS };
    if (p === "/api/classes" && method === "GET") return { ok: true, classes: CLS };
    if (p === "/api/auth/naver-login") return { ok: true, mode: "adm", email: "naver-adm@sample.test", name: "가상 관리자", institution: { name: "가상기관", slug: "sample" }, accessToken: "tok-NAVER-ADMIN" };
    if (p === "/api/classes/c1/roster" && method === "GET") return { ok: true, class: { name: "수업1", day: todayDay, time: "10:00-11:00" }, roster: [{ memberNo: "T1", name: "가상", history: [] }] };
    if (/\/roster$/.test(p) && method === "PUT") return { ok: true, linked: [], assigned: [], skipped: [] };
    if (/\/roster$/.test(p)) return { ok: true, roster: [] };
    if (p === "/api/public/sample/instructor-codes/session") return { ok: true, token: "pass-tch", classId: "c1", tch: "가상 강사" };
    if (p === "/api/terms") return { ok: true, available: false };
    if (p === "/api/admin/pc-mode") return { ok: true, mode: "server", pendingHandover: [] };
    return { ok: true };
  };
  const dom = new JSDOM(html + BRIDGE, { url, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} });
      w.scrollTo = () => {}; w.alert = (m) => alerts.push(String(m)); w.confirm = () => true;
      if (naverState) w.sessionStorage.setItem("todaysconnection.naverState", naverState);
      w.fetch = (u, opts = {}) => {
        const p = new URL(String(u), "https://app.example.org").pathname; const method = opts.method || "GET";
        const auth = (opts.headers && opts.headers.Authorization) || "";
        calls.push({ p, method, auth, body: opts.body || "" });
        const body = respond(p, method);
        const res = () => ({ ok: true, status: 200, json: async () => body });
        if (hold.some((rx) => rx.test(p))) return new Promise((r) => held.push({ p, release: () => r(res()) }));
        return Promise.resolve(res());
      };
    } });
  const release = (rx) => { for (const h of held.filter((x) => rx.test(x.p))) { held.splice(held.indexOf(h), 1); h.release(); } };
  const writes = () => calls.filter((c) => c.method !== "GET" && c.method !== "HEAD" && c.p.startsWith("/api/")
    && !/instructor-codes|naver-login/.test(c.p));
  return { dom, w: dom.window, X: dom.window.PL, calls, held, release, alerts, errors, writes };
}
const fmt = (ws) => ws.map((c) => `${c.method} ${c.p} @${c.auth.replace("Bearer ", "")}`).join(" ; ") || "(없음)";
const relogin = async (E, viaLeave = true) => { if (viaLeave) { await E.X.leave(); await tick(); } E.X.login("demo"); await tick(80); };

section("A. 네이버 확인 대기 중 강사 코드 제출 → 마지막에 시작한 강사 로그인만 유효");
{
  const C = open({ url: "https://app.example.org/sample?code=C&state=S1", naverState: "S1", hold: [/naver-login$/] });
  await tick(40); C.release(/naver-login/); await tick(80);
  ok("대조: 네이버만 있으면 관리자 세션이 열린다", C.X.st().session === "staff" && C.X.st().token === "tok-NAVER-ADMIN", JSON.stringify(C.X.st().token));
  C.dom.window.close();

  const E = open({ url: "https://app.example.org/sample?code=C&state=S1", naverState: "S1", hold: [/naver-login$/, /instructor-codes\/session$/] });
  await tick(40);
  E.X.openTeacherGate("c1"); E.X.submitCode("123456"); await tick(20);
  ok("두 확인이 함께 대기 중", E.held.length === 2, E.held.map((h) => h.p).join(","));
  E.release(/naver-login/); await tick(80);
  const mid = E.X.st();
  ok("먼저 온 네이버 응답이 관리자 세션을 열지 않는다", mid.session === null && mid.token !== "tok-NAVER-ADMIN", JSON.stringify({ s: mid.session, t: mid.token }));
  E.release(/instructor-codes/); await tick(120);
  const s = E.X.st();
  ok("강사 세션이 열린다(강사 출입증)", s.session === "tch" && s.token === "pass-tch", JSON.stringify({ s: s.session, t: s.token }));
  ok("ME 가 관리자로 채워지지 않는다", s.me !== "naver-adm@sample.test", String(s.me));
  ok("네이버 실패 알림 없음", !E.alerts.some((a) => a.includes("네이버")), E.alerts.join(" | "));
  E.dom.window.close();
}

section("B. 명단 미리보기 → 로그아웃 → demo 로그인 → [이 명단을 저장]");
{
  const E = open();
  await tick(); E.X.login("sample"); await tick(80);
  E.X.previewRoster(); await tick();
  ok("대조: 미리보기에 저장 버튼이 생긴다", E.X.st().pending && /rosterApply/.test(E.X.st().preview));
  await E.X.leave(); await tick();
  const s = E.X.st();
  ok("로그아웃이 미리보기·변경안·붙여 넣은 명단을 비운다", !s.pending && !/rosterApply/.test(s.preview) && s.paste === "", JSON.stringify({ p: s.pending, paste: s.paste.slice(0, 20) }));
  E.X.login("demo"); await tick(80);
  E.calls.length = 0;
  E.X.clickApply(); await tick(120);
  ok("demo 토큰으로 앞 기관 명단이 저장되지 않는다", E.writes().length === 0, fmt(E.writes()));
  E.dom.window.close();
}

section("B'. (심층 방어) 로그아웃 없이 demo 로 다시 로그인 → 남은 미리보기 [저장]");
{
  const E = open();
  await tick(); E.X.login("sample"); await tick(80);
  E.X.previewRoster(); await tick();
  await relogin(E, false);
  E.calls.length = 0;
  const clicked = E.X.clickApply(); await tick(120);
  ok("버튼은 남아 있다(정리가 빠진 상황)", clicked);
  ok("변경안의 세대·기관이 달라 저장 요청이 나가지 않는다", E.writes().length === 0, fmt(E.writes()));
  ok("이전 로그인 변경안이라는 안내", /이전 로그인/.test(E.X.st().preview), E.X.st().preview.slice(0, 80));
  E.dom.window.close();
}

section("C. 폴더 반영 — PC 확인 대기 중 로그아웃 → demo 로그인 → 확인 해제");
{
  const C = open();
  await tick(); C.X.login("sample"); await tick(80);
  C.X.setFs(true, () => Promise.resolve()); C.calls.length = 0;
  await C.X.fsApplyNow(); await tick(80);
  ok("대조: 방해가 없으면 앞 기관 토큰으로 반영된다", C.writes().length === 2 && C.writes().every((c) => c.auth === "Bearer tok-sample"), fmt(C.writes()));
  C.dom.window.close();

  const E = open();
  await tick(); E.X.login("sample"); await tick(80);
  let rel; const vp = new Promise((r) => (rel = r));
  E.X.setFs(true, () => vp);
  const p = E.X.fsApplyNow(); await tick();
  await relogin(E);
  E.calls.length = 0;
  rel(); await p.catch(() => {}); await tick(120);
  ok("확인 해제 뒤 어떤 쓰기도 나가지 않는다(demo 토큰·이 기기)", E.writes().length === 0, fmt(E.writes()));
  E.dom.window.close();
}

section("D. 엑셀 변경안 → 로그아웃 → demo 로그인 → [이대로 반영]");
{
  const E = open();
  await tick(); E.X.login("sample"); await tick(80);
  E.X.setWb(true);
  await E.X.leave(); await tick();
  ok("로그아웃이 WB_PLAN 을 비운다", !E.X.st().wbPlan);
  E.X.login("demo"); await tick(80); E.calls.length = 0;
  await E.X.wbApplyNow(); await tick(80);
  ok("demo 토큰으로 앞 기관 엑셀 명단이 저장되지 않는다", E.writes().length === 0, fmt(E.writes()));
  E.dom.window.close();

  const F = open();
  await tick(); F.X.login("sample"); await tick(80);
  F.X.setWb(true);
  await relogin(F, false); F.calls.length = 0;
  await F.X.wbApplyNow(); await tick(80);
  ok("D'. 로그아웃 없는 재로그인에도 변경안의 세대·기관으로 막는다", F.writes().length === 0, fmt(F.writes()));
  F.dom.window.close();
}

section("D2. 수업 삭제가 든 엑셀 변경안 → 로그아웃 → demo 로그인 → [이대로 반영](삭제 체크)");
{
  const E = open();
  await tick(); E.X.login("sample"); await tick(80);
  E.X.setWbDel(true);
  ok("대조: 변경안 상자가 보인다", E.X.st().wbBox);
  await relogin(E);
  ok("demo 로그인 뒤 변경안 상자가 숨어 있다", !E.X.st().wbBox);
  E.calls.length = 0;
  const b = E.w.document.getElementById("wbPlanApply"); if (b) b.click();
  await tick(120);
  ok("수업 삭제 요청이 나가지 않는다", E.writes().length === 0, fmt(E.writes()));
  E.dom.window.close();
}

section("E. 저장 뒤 다시 읽기 대기 중 로그아웃 → 앞 기관 결과를 그리지 않는다");
{
  const holdC = [];
  const C = open({ hold: holdC });
  await tick(); C.X.login("sample"); await tick(80);
  C.w.eval('window.__p = applyRoster({groups: new Map([["c1",{cls:{id:"c1",name:"앞기관수업1",day:""},members:[{memberNo:"",name:"가상 앞기관 실명"}]}]])})');
  await C.w.__p; await tick(40);
  ok("대조: 방해가 없으면 결과가 그려진다", /서버에 저장했습니다/.test(C.X.st().preview));
  C.dom.window.close();

  const hold = [];
  const E = open({ hold });
  await tick(); E.X.login("sample"); await tick(80);
  hold.push(/^\/api\/classes$/);
  E.w.eval('window.__p = applyRoster({groups: new Map([["c1",{cls:{id:"c1",name:"앞기관수업1",day:""},members:[{memberNo:"",name:"가상 앞기관 실명"}]}]])})');
  await tick(40);
  ok("다시 읽기가 대기 중", E.held.some((h) => h.p === "/api/classes"));
  await E.X.leave(); await tick();
  E.release(/^\/api\/classes$/); await E.w.__p; await tick(60);
  const s = E.X.st();
  ok("applyRoster: 로그아웃 뒤 화면에 앞 기관 결과가 없다", !/서버에 저장했습니다|앞기관수업1/.test(s.preview), s.preview.slice(0, 80));

  const hold2 = [];
  const W = open({ hold: hold2 });
  await tick(); W.X.login("sample"); await tick(80);
  W.X.setWb(true); hold2.push(/^\/api\/classes$/);
  const wp = W.X.wbApplyNow(); await tick(60);
  ok("wbApplyNow: 다시 읽기가 대기 중", W.held.some((h) => h.p === "/api/classes"));
  await W.X.leave(); await tick();
  W.release(/^\/api\/classes$/); await wp; await tick(60);
  ok("wbApplyNow: 로그아웃 뒤 반영 결과 문구가 없다", !/반영했습니다/.test(W.X.st().wbMsg), W.X.st().wbMsg.slice(0, 80));
  E.dom.window.close(); W.dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-plan-leave-test (${IMPL.name}): ${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
