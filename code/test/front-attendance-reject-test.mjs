/*
 * 프론트 — 서버 수정(2026-10-29)에 따른 화면 대응
 *
 * 보는 것:
 *   1절  출결 회차 거절 — 칸 저장이 403 PAST_ROUND · 400 ROUND_MISMATCH 를 받으면 그 칸을 되돌리고 서버 문구를 알린다.
 *        재로그인 안내로 새지 않고, 세션은 그대로다.
 *   2절  일괄 제출(submitAttendance)이 PAST_ROUND(memberNos) 를 받으면 그 사람 칸만 서버 값으로 되돌린다.
 *   3절  폴더·일괄 반영(fsApplyPlan)이 회차 거절을 받으면 그 회차만 빼고 나머지를 보낸다 · 문구를 알린다.
 *   4절  looksExpired 가 회차 거절·출입증 코드를 로그인 만료로 오판하지 않는다.
 *   5절  강사 출입증 401(문구「코드를 다시 입력해 주세요」/ code CLASS_PASS_*) → 코드 입력 창으로 돌아간다.
 *        기존「출석부 이용 시간이 지났습니다」도 같다. 다시 코드를 넣으면 같은 수업으로 들어간다.
 *   6절  공개 화면 [신청 접수] → 관리자 로그인 → 접수 폼(t4) 흐름이 살아 있다(v56 회귀).
 *
 * 실행: node test/front-attendance-reject-test.mjs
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
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

const DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const todayDay = DAYS[new Date(Date.now() + 9 * 3600 * 1000).getUTCDay()];

const PAST_ROUND = { status: 403, body: { ok: false, code: "PAST_ROUND", error: "지난 회차 기록은 관리자만 고칠 수 있습니다.", memberNos: ["T001"] } };
const ROUND_MISMATCH = { status: 400, body: { ok: false, code: "ROUND_MISMATCH", error: "회차 번호(3)가 날짜(2026-10-29)의 회차(4)와 맞지 않습니다. 화면을 새로 고친 뒤 다시 저장해 주십시오." } };

const BRIDGE = `
<script>
window.rt = {
  st(){ return { session: SESSION ? SESSION.kind : null, token: SERVER.token, on: SERVER.on, cur: CUR ? CUR.id : null,
                 gateOn: document.getElementById("gate").classList.contains("on"),
                 gateErr: document.getElementById("gateErr").textContent, gatePreset: gatePresetClassId,
                 reason: document.getElementById("gateReason")?.textContent || "" }; },
  /* 창 안에서 실제로 보이는가 — #gateReason 부터 #gate 까지 hidden·display:none 이 하나도 없어야 한다. */
  reasonVisible(){
    let el = document.getElementById("gateReason");
    if(!el || !document.getElementById("gate").classList.contains("on")) return false;
    for(; el && el.id !== "gate"; el = el.parentElement){
      if(el.hidden || getComputedStyle(el).display === "none") return false;
    }
    return true;
  },
  setExplain(on){ document.body.classList.toggle("ui-help-on", !!on); },
  col(){ return (todaySheetCol(CUR) || { j: CUR.cur }).j; },
  hist(i){ return CUR.rows[i].hist[this.col()]; },
  setHist(i, v){ CUR.rows[i].hist[this.col()] = v; },
  setHistAll(i, v){ const iso = sessionDateOf(CUR, this.col()); CUR.rows[i].histAll[iso] = v; },
  saveCell(i, status){ const j = this.col(); const prev = CUR.rows[i].hist[j]; CUR.rows[i].hist[j] = status; return saveAttendanceToServer(CUR, i, j, prev); },
  submit(){ return submitAttendance(); },
  openTeacherGate(id){ const c = CLASSES.find(x => x.id === id); CUR = c; openGate("tch", null, c); },
  submitCode(v){ document.getElementById("gateInput").value = v; submitGate(); },
  loginAdmin(){ completeProviderLogin("Google", { ok:true, mode:"adm", email:"adm@sample-test.or.kr", name:"가상 관리자", institution:{ name:"가상기관" } }, false, "tok-adm"); },
  applyPlan(plan){ return fsApplyPlan(plan, false); },
  looksExpired(s, m, c){ return looksExpired(s, m, c); },
  tab(){ return document.querySelector("#page > section.on")?.id || null; },
  apCls(){ return document.getElementById("apCls")?.value || ""; },
};
</script>`;

function open() {
  const errors = [], alerts = [], calls = [];
  const state = { attendance: null };   /* null 이면 성공. {status, body} 면 그 응답 */
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const respond = (p, method, body) => {
    if (p === "/api/public/sample/classes") return { ok: true, institution: {}, classes: [
      { id: "pub1", name: "공개 수업", day: todayDay, time: "10:00-11:00", place: "1층", cap: 10, enr: 2 }] };
    if (p === "/api/public/sample/instructor-codes/session") return { ok: true, token: "pass-tch", classId: "pub1", tch: "가상 강사" };
    if (p === "/api/classes/pub1/roster") return { ok: true, class: { name: "공개 수업", day: todayDay, time: "10:00-11:00" },
      roster: [{ memberNo: "T001", name: "가상 가온", history: [] }, { memberNo: "T002", name: "가상 나래", history: [] }] };
    if (p === "/api/classes" && method === "GET") return { ok: true, classes: [
      { id: "pub1", name: "공개 수업", day: todayDay, time: "10:00-11:00", cap: 10, enr: 2 }] };
    if (p === "/api/terms") return { ok: true, available: false };
    if (p === "/api/admin/pc-mode") return { ok: true, mode: "server", pendingHandover: [] };
    if (p === "/api/interventions") return { ok: true, items: [] };
    if (p === "/api/attendance" && method === "PUT") {
      if (state.attendance) return state.attendance;
      const versions = {}; for (const r of body.rows || []) versions[r.memberNo] = "2026-10-29T01:00:00Z";
      return { ok: true, saved: (body.rows || []).length, skipped: [], versions };
    }
    return { ok: true };
  };
  const dom = new JSDOM(html + BRIDGE, {
    url: "https://app.example.org/sample", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {} });
      w.scrollTo = () => {};
      w.alert = (m) => alerts.push(String(m));
      w.confirm = () => true;
      w.fetch = async (url, opts = {}) => {
        const p = new URL(String(url), "https://app.example.org").pathname;
        const method = opts.method || "GET";
        const body = opts.body ? JSON.parse(opts.body) : {};
        calls.push({ p, method, body });
        let r = respond(p, method, body), status = 200;
        if (r && typeof r.status === "number" && r.body) { status = r.status; r = r.body; }
        return { ok: status < 400, status, json: async () => r };
      };
    },
  });
  return { dom, w: dom.window, T: dom.window.rt, errors, alerts, calls, state };
}
async function teacherIn(E) {
  await tick();
  E.T.openTeacherGate("pub1");
  E.T.submitCode("123456");
  await tick(60);
}

/* ═════════════════════════════════════════════════════════════════════════ */
section("1. 칸 저장의 회차 거절 — 칸을 되돌리고 서버 문구를 알린다");
{
  const E = open();
  await teacherIn(E);
  ok("정본이 오류 없이 뜨고 강사로 들어왔다", E.errors.length === 0 && E.T.st().session === "tch" && E.T.st().cur === "pub1", E.errors.join(" | "));
  await E.T.saveCell(0, "출석");
  ok("평소 저장은 성공하고 칸이 남는다", E.T.hist(0) === "출석" && E.alerts.length === 0, JSON.stringify(E.alerts));

  E.state.attendance = PAST_ROUND;
  E.alerts.length = 0;
  await E.T.saveCell(0, "결석");
  ok("★ 403 PAST_ROUND — 칸이 이전 값(출석)으로 되돌아갔다", E.T.hist(0) === "출석", E.T.hist(0));
  ok("★ 403 PAST_ROUND — 서버 문구가 그대로(앞머리 없이) 알림으로 나왔다",
    E.alerts.length === 1 && E.alerts[0].startsWith("지난 회차 기록은 관리자만 고칠 수 있습니다."), JSON.stringify(E.alerts));
  ok("★ 재로그인 안내로 새지 않았다", !E.alerts.some((a) => a.includes("로그인이 만료")));
  ok("세션은 그대로다", E.T.st().session === "tch" && E.T.st().token === "pass-tch");

  E.state.attendance = ROUND_MISMATCH;
  E.alerts.length = 0;
  await E.T.saveCell(1, "결석");
  ok("★ 400 ROUND_MISMATCH — 칸이 이전 값(미체크)으로 되돌아갔다", (E.T.hist(1) || "") === "", E.T.hist(1));
  ok("★ 400 ROUND_MISMATCH — 서버 문구가 그대로 알림으로 나왔다",
    E.alerts.length === 1 && E.alerts[0].startsWith("회차 번호(3)가 날짜"), JSON.stringify(E.alerts));
  ok("세션은 그대로다", E.T.st().session === "tch");
  E.dom.window.close();
}

section("2. 일괄 제출의 PAST_ROUND — memberNos 칸만 서버 값으로 되돌린다");
{
  const E = open();
  await teacherIn(E);
  E.T.setHist(0, "결석"); E.T.setHistAll(0, "출석");   /* 서버는 출석, 화면은 결석 */
  E.T.setHist(1, "출석"); E.T.setHistAll(1, "");
  E.state.attendance = PAST_ROUND;   /* memberNos: ["T001"] */
  await E.T.submit();
  await tick();
  ok("★ 거절된 T001 칸이 서버 값(출석)으로 되돌아갔다", E.T.hist(0) === "출석", E.T.hist(0));
  ok("★ 거절 목록에 없는 T002 칸은 그대로다", E.T.hist(1) === "출석", E.T.hist(1));
  ok("★ 서버 문구가 알림으로 나왔다", E.alerts.some((a) => a.includes("지난 회차 기록은 관리자만 고칠 수 있습니다.")), JSON.stringify(E.alerts));
  ok("제출 실패라 강사 화면에 남는다(첫 화면으로 넘기지 않는다)", E.T.st().session === "tch");
  E.dom.window.close();
}

section("3. 폴더·일괄 반영의 회차 거절 — 그 회차만 빼고 계속, 문구를 알린다");
{
  const E = open();
  await tick();
  E.T.loginAdmin();
  await tick(80);
  ok("관리자 세션이 열렸다", E.T.st().session === "staff" && E.T.st().on === true);
  let n = 0;
  /* 첫 회차는 거절, 둘째 회차는 성공 */
  E.state.attendance = null;
  const origFetch = E.w.fetch;
  E.w.fetch = async (url, opts = {}) => {
    const p = new URL(String(url), "https://app.example.org").pathname;
    if (p === "/api/attendance" && (opts.method || "GET") === "PUT" && n++ === 0) {
      E.calls.push({ p, method: "PUT", body: JSON.parse(opts.body) });
      return { ok: false, status: 403, json: async () => PAST_ROUND.body };
    }
    return origFetch(url, opts);
  };
  const plan = { clsUpd: [], clsNew: [], clsDel: [], memAdd: [], memRen: [], memDel: [], bad: [],
    att: [{ classId: "pub1", round: 1, memberNo: "T001", to: "결석" }, { classId: "pub1", round: 2, memberNo: "T001", to: "출석" }] };
  E.alerts.length = 0;
  let threw = null;
  try { await E.T.applyPlan(plan); } catch (e) { threw = e; }
  ok("★ 회차 거절로 반영 전체가 멈추지 않았다", threw === null, threw && threw.message);
  ok("★ 나머지 회차는 보냈다(PUT 2건)", E.calls.filter((c) => c.p === "/api/attendance").length === 2);
  ok("★ 거절 문구가 plan.bad 에 남았다", plan.bad.some((b) => b.includes("지난 회차 기록은 관리자만 고칠 수 있습니다.")), JSON.stringify(plan.bad));
  ok("★ 거절 문구를 알림으로 알렸다", E.alerts.some((a) => a.includes("지난 회차 기록은 관리자만 고칠 수 있습니다.")), JSON.stringify(E.alerts));
  E.dom.window.close();
}

section("4. looksExpired 가 회차 거절·출입증 코드를 로그인 만료로 오판하지 않는다");
{
  const E = open();
  await tick();
  ok("진짜 만료(401 · 만료 문구)는 만료다", E.T.looksExpired(401, "인증 토큰이 만료되었습니다") === true);
  ok("★ PAST_ROUND 는 문구에 '만료' 가 섞여도 만료가 아니다", E.T.looksExpired(401, "만료된 회차", "PAST_ROUND") === false);
  ok("★ ROUND_MISMATCH 는 만료가 아니다", E.T.looksExpired(400, ROUND_MISMATCH.body.error, "ROUND_MISMATCH") === false);
  ok("★ 출입증 코드(CLASS_PASS_CODE_EXPIRED)는 재로그인 경로가 아니다",
    E.T.looksExpired(401, "출석부 코드가 만료되었습니다. 코드를 다시 입력해 주세요.", "CLASS_PASS_CODE_EXPIRED") === false);
  ok("★ code 가 버려진 출입증 문구도 재로그인 경로가 아니다",
    E.T.looksExpired(401, "출석부 코드가 만료되었습니다. 코드를 다시 입력해 주세요.") === false);
  E.dom.window.close();
}

section("5. 강사 출입증 401 → 코드 입력 창으로 돌아간다");
for (const [label, resp, via] of [
  ["기존「출석부 이용 시간이 지났습니다」(code 없음 · 칸 저장)", { status: 401, body: { ok: false, error: "출석부 이용 시간이 지났습니다. 코드를 다시 입력해 주세요." } }, "cell"],
  ["CLASS_PASS_REVOKED(「새 코드를 입력해 주세요」 · 칸 저장)", { status: 401, body: { ok: false, code: "CLASS_PASS_REVOKED", error: "출석부 코드가 바뀌었거나 폐기되었습니다. 새 코드를 입력해 주세요." } }, "cell"],
  ["code 가 버려진 CLASS_PASS_STALE 문구(일괄 제출)", { status: 401, body: { ok: false, error: "출석부가 갱신되었습니다. 코드를 다시 입력해 주세요." } }, "submit"],
]) {
  const E = open();
  await teacherIn(E);
  E.state.attendance = resp;
  E.alerts.length = 0;
  if (via === "cell") await E.T.saveCell(0, "출석"); else await E.T.submit();
  await tick(80);
  const s = E.T.st();
  ok(`★ ${label} — 강사 세션이 닫히고 출입증 토큰을 버렸다`, s.session === null && s.token === null, JSON.stringify(s));
  ok(`★ ${label} — 같은 수업의 코드 입력 창이 열렸다`, s.gateOn && s.gatePreset === "pub1", JSON.stringify(s));
  ok(`★ ${label} — 창 안의 이유 칸에 서버 문구가 있다`, s.reason === resp.body.error, s.reason);
  E.T.setExplain(false);
  ok(`★ ${label} — 설명 OFF 에서도 이유가 창 안에 보인다`, E.T.reasonVisible());
  E.T.setExplain(true);
  ok(`★ ${label} — 설명 ON 에서도 이유가 창 안에 보인다`, E.T.reasonVisible());
  E.T.setExplain(false);
  /* 이유는 창 안에 남으므로 알림창(저장 실패·재로그인 안내 포함)을 따로 띄우지 않는다. */
  ok(`${label} — 알림창을 띄우지 않았다(저장 실패·재로그인 안내 없음)`, E.alerts.length === 0, JSON.stringify(E.alerts));
  E.state.attendance = null;
  E.T.submitCode("654321");
  await tick(80);
  const s2 = E.T.st();
  ok(`${label} — 코드를 다시 넣으면 같은 수업으로 들어간다`, s2.session === "tch" && s2.cur === "pub1" && s2.token === "pass-tch", JSON.stringify(s2));
  E.T.openTeacherGate("pub1");
  ok(`${label} — 다음에 코드 창을 새로 열면 이전 이유는 지워진다`, E.T.st().reason === "" && !E.T.reasonVisible());
  E.dom.window.close();
}

section("6. [신청 접수] → 관리자 로그인 → 접수 폼(t4)");
{
  const E = open();
  await tick();
  const btn = E.w.document.querySelector('[data-apply="pub1"]');
  ok("공개 화면에 신청 접수 버튼이 있다", !!btn);
  btn.click();
  ok("관리자 로그인 화면으로 넘어갔다", E.w.document.getElementById("staffGatePage").hidden === false);
  E.T.loginAdmin();
  await tick(80);
  ok("★ 관리자로 들어와도 접수 폼(t4)이 열린다", E.T.tab() === "t4", E.T.tab());
  ok("★ 접수 폼의 수업이 누른 수업으로 골라져 있다", E.T.apCls() === "pub1", E.T.apCls());
  /* 접수 의도가 없으면 관리자 기본 화면(t6) 그대로다 — 순서를 바꾼 것이 관리자 기본 진입을 깨지 않는다. */
  await E.w.leave();
  E.T.loginAdmin();
  await tick(80);
  ok("접수 의도가 없으면 관리자는 관리 화면(t6)으로 간다", E.T.tab() === "t6", E.T.tab());
  E.dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-attendance-reject: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
