/*
 * 프론트 — 여러 번 나눠 보내는 저장 작업이 도중에 바뀐 세션·기관으로 새지 않는가 (2026-11-25 외부 검토 지적 2)
 *
 * 왜 있나 — 명단 일괄 저장(applyRoster)은 수업마다 PUT /api/classes/:id/roster 를 차례로 보낸다. api() 는 부를 때마다
 * 그때의 세대·토큰을 잡으므로, 첫 요청을 기다리는 사이 로그아웃 → 다른 기관 관리자로 로그인하면 첫 응답은 STALE 로
 * 버려지지만 catch 가 그것을 "실패 한 건" 으로 삼키고 **남은 수업을 새 기관의 토큰으로** 계속 보냈다.
 * 두 기관에 같은 수업ID 가 있으면 앞 기관의 명단이 뒤 기관에 저장된다. 폴더·엑셀 반영(fsApplyPlan)도 같은 모양이다.
 * 정본은 작업 시작 때 세대와 기관(instScope)을 고정하고(pinSaveJob), 매 요청 직전에 바뀌었으면 멈춘다.
 *
 * 보는 것:
 *   0절  대조 — 방해가 없으면 세 수업 모두 앞 기관 토큰으로 저장되고 결과가 그려진다
 *   1절  첫 요청 대기 중 로그아웃 → 다른 기관(같은 수업ID c2·c3 를 가진) 관리자 로그인 → 남은 수업이 나가지 않는다
 *   2절  첫 요청 대기 중 로그아웃만 → 남은 수업이 나가지 않는다, 결과·오류가 화면에 남지 않는다
 *   3절  세대는 그대로인데 기관만 바뀐 경우(방어선) → 남은 수업이 나가지 않는다
 *   4절  fsApplyPlan(폴더·엑셀 반영) — 같은 상황에서 남은 명단이 새 기관 토큰으로 나가지 않는다(대조 포함)
 *
 * 변이 확인: TC_INDEX_FILE=<applyRoster·fsApplyPlan 의 pinSaveJob 검사를 지운 index.html> 로 돌리면 빨개져야 한다.
 * 실행: node test/front-roster-save-race-test.mjs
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

const BRIDGE = `
<script>
window.rsTest = {
  login(slug){
    completeProviderLogin("Google", { ok:true, mode:"adm", email:"adm@" + slug + ".test", name:"가상 관리자 " + slug,
      institution:{ name:"가상기관 " + slug, slug, domain: slug + ".test" } }, false, "tok-" + slug);
  },
  leave(){ return leave(); },
  st(){ return { session: SESSION ? SESSION.kind : null, token: SERVER.token, gen: SESSION_GEN, inst: instScope(),
                 preview: (document.getElementById("rosterPreview")||{}).innerHTML || "" }; },
  apply(){
    const groups = new Map();
    for(const id of ["c1","c2","c3"]){
      groups.set(id, { cls:{ id, name:"수업" + id.slice(1), day:"" }, members:[{ memberNo:"9" + id.slice(1) + "01", name:"가상 앞기관 참여자 " + id }] });
    }
    return applyRoster({ groups });
  },
  fsApply(){
    const plan = { clsUpd:[], clsNew:[], clsDel:[], memRen:[], memDel:[], att:[], bad:[],
      memAdd:["c1","c2","c3"].map(id => ({ classId:id, memberNo:"8" + id.slice(1) + "01", name:"가상 폴더 참여자 " + id })) };
    return fsApplyPlan(plan, false).then(r => ({ ok:true, r }), e => ({ ok:false, stale: isStaleErr(e), msg: e.message }));
  },
  switchInstOnly(slug){ ME.institution = { name:"바뀐 기관", slug, domain: slug + ".test" }; },
};
</script>`;

function open({ hold = [] } = {}) {
  const errors = [], calls = [], held = [], alerts = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const respond = (p, method) => {
    if (p === "/api/public/sample/classes") return { ok: true, institution: {}, classes: CLS };
    if (p === "/api/classes" && method === "GET") return { ok: true, classes: CLS };
    const m = p.match(/^\/api\/classes\/([^/]+)\/roster$/);
    if (m && method === "PUT") return { ok: true, linked: [{ memberNo: "x" }], assigned: [], skipped: [] };
    if (m) return { ok: true, roster: [] };
    if (p === "/api/terms") return { ok: true, available: false };
    if (p === "/api/admin/pc-mode") return { ok: true, mode: "server", pendingHandover: [] };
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
      w.fetch = (u, opts = {}) => {
        const p = new URL(String(u), "https://app.example.org").pathname;
        const method = opts.method || "GET";
        const auth = (opts.headers && opts.headers.Authorization) || "";
        calls.push({ p, method, auth, body: opts.body || "" });
        const body = respond(p, method);
        const res = () => ({ ok: true, status: 200, json: async () => body });
        if (hold.some((rx) => rx.test(p) && method !== "GET")) return new Promise((r) => held.push({ p, release: () => r(res()) }));
        return Promise.resolve(res());
      };
    },
  });
  const w = dom.window;
  const release = (rx) => { for (const h of held.filter((x) => rx.test(x.p))) { held.splice(held.indexOf(h), 1); h.release(); } };
  const puts = () => calls.filter((c) => c.method === "PUT" && /\/roster$/.test(c.p));
  return { dom, w, T: w.rsTest, calls, held, release, errors, alerts, puts };
}
const C1 = /^\/api\/classes\/c1\/roster$/;
const fmt = (ps) => ps.map((c) => `${c.p.split("/")[3]}@${c.auth.replace("Bearer ", "")}`).join(", ") || "(없음)";

section("0. 대조 — 방해가 없으면 세 수업 모두 앞 기관 토큰으로 저장");
{
  const E = open({ hold: [C1] });
  await tick();
  E.T.login("sample"); await tick(80);
  const p = E.T.apply(); await tick();
  ok("첫 수업 저장이 대기 중", E.held.some((h) => C1.test(h.p)));
  E.release(C1); await p; await tick(40);
  const ps = E.puts();
  ok("세 수업 모두 보냈다", ps.length === 3, fmt(ps));
  ok("모두 앞 기관(sample) 토큰", ps.every((c) => c.auth === "Bearer tok-sample"), fmt(ps));
  ok("결과가 화면에 그려진다", /서버에 저장했습니다 — 수업 3개/.test(E.T.st().preview), E.T.st().preview.slice(0, 120));
  E.dom.window.close();
}

section("1. 대기 중 로그아웃 → 다른 기관(같은 수업ID) 관리자 로그인 → 응답 도착");
{
  const E = open({ hold: [C1] });
  await tick();
  E.T.login("sample"); await tick(80);
  const p = E.T.apply(); await tick();
  ok("첫 수업 저장이 대기 중", E.held.some((h) => C1.test(h.p)));
  await E.T.leave(); await tick();
  E.T.login("demo"); await tick(80);
  ok("다른 기관(demo) 관리자로 바뀌었다", E.T.st().token === "tok-demo" && E.T.st().inst === "demo", JSON.stringify(E.T.st()).slice(0, 120));
  E.release(C1); await p; await tick(60);
  const ps = E.puts();
  const leaked = ps.filter((c) => c.auth === "Bearer tok-demo");
  ok("새 기관 토큰으로 나간 명단 저장이 없다(같은 수업ID c2·c3 포함)", leaked.length === 0, fmt(ps));
  ok("남은 수업(c2·c3)은 아예 보내지 않았다", ps.length === 1 && C1.test(ps[0].p), fmt(ps));
  ok("앞 기관의 참여자 이름이 새 기관 요청 본문에 없다", !ps.some((c) => c.auth === "Bearer tok-demo" && c.body.includes("가상 앞기관")), fmt(ps));
  ok("새 기관 화면에 앞 기관 저장 결과가 그려지지 않는다", !/서버에 저장했습니다|저장하지 못했습니다/.test(E.T.st().preview), E.T.st().preview.slice(0, 120));
  ok("새 세션 토큰 유지", E.T.st().token === "tok-demo", String(E.T.st().token));
  E.dom.window.close();
}

section("2. 대기 중 로그아웃만 → 응답 도착");
{
  const E = open({ hold: [C1] });
  await tick();
  E.T.login("sample"); await tick(80);
  const p = E.T.apply(); await tick();
  await E.T.leave(); await tick();
  E.release(C1); await p; await tick(60);
  const ps = E.puts();
  ok("남은 수업을 보내지 않았다", ps.length === 1, fmt(ps));
  ok("STALE 오류 문구가 화면에 남지 않는다", !/이전 로그인에서 보낸 요청|저장하지 못했습니다/.test(E.T.st().preview), E.T.st().preview.slice(0, 120));
  E.dom.window.close();
}

section("3. 세대는 그대로, 기관만 바뀜(방어선)");
{
  const E = open({ hold: [C1] });
  await tick();
  E.T.login("sample"); await tick(80);
  const g0 = E.T.st().gen;
  const p = E.T.apply(); await tick();
  E.T.switchInstOnly("other");
  ok("세대는 그대로다(시험 전제)", E.T.st().gen === g0 && E.T.st().inst === "other");
  E.release(C1); await p; await tick(60);
  const ps = E.puts();
  ok("기관이 바뀌면 남은 수업을 보내지 않는다", ps.length === 1, fmt(ps));
  E.dom.window.close();
}

section("4. fsApplyPlan(폴더·엑셀 반영) — 같은 상황");
{
  const C = open({ hold: [C1] });
  await tick();
  C.T.login("sample"); await tick(80);
  const pc = C.T.fsApply(); await tick();
  C.release(C1); const rc = await pc; await tick(20);
  ok("대조: 방해가 없으면 세 수업 명단을 모두 앞 기관 토큰으로 보낸다", rc.ok && C.puts().length === 3 && C.puts().every((c) => c.auth === "Bearer tok-sample"), fmt(C.puts()) + " " + JSON.stringify(rc));
  C.dom.window.close();

  const E = open({ hold: [C1] });
  await tick();
  E.T.login("sample"); await tick(80);
  const p = E.T.fsApply(); await tick();
  ok("첫 명단 저장이 대기 중", E.held.some((h) => C1.test(h.p)));
  await E.T.leave(); await tick();
  E.T.login("demo"); await tick(80);
  E.release(C1); const r = await p; await tick(40);
  const ps = E.puts();
  ok("새 기관 토큰으로 나간 명단 저장이 없다", !ps.some((c) => c.auth === "Bearer tok-demo"), fmt(ps));
  ok("STALE 로 멈춘다", !r.ok && r.stale, JSON.stringify(r));

  const S = open({ hold: [C1] });
  await tick();
  S.T.login("sample"); await tick(80);
  const ps2 = S.T.fsApply(); await tick();
  S.T.switchInstOnly("other");
  S.release(C1); const r2 = await ps2; await tick(20);
  ok("기관만 바뀌어도 남은 명단을 보내지 않는다", S.puts().length === 1 && !r2.ok && r2.stale, fmt(S.puts()) + " " + JSON.stringify(r2));
  E.dom.window.close(); S.dom.window.close();
}

console.log(`\n${fail ? "✗" : "✓"} front-roster-save-race-test (${IMPL.name}): ${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
