/*
 * 프론트 — 같은 주 보강(2026-11-11). 매주 수업의 정규 요일이 아닌 날(오늘)에 [오늘 보강 출석 열기]로 오늘 칸을 열어
 * 입력·저장한다. 서버 출결 키가 (등록, 회차, 날짜)라 같은 주 정규 기록과 따로 남는다.
 *
 * 보는 것:
 *   1절  강사: 정규 요일이 아니면 칸이 잠기고 [보강 열기] 단추가 있다 → 누르면 오늘 칸이 열린다
 *        → 칸 저장 PUT 의 sessionDate = 오늘 · roundNo = 오늘 회차 → 정규 날짜 기록은 그대로(가짜 서버 저장소)
 *        → 일괄 제출도 오늘 날짜로만
 *   2절  다시 들어오면(새로 고침) 오늘 보강 기록이 있어 보강 칸이 자동으로 열리고 값이 보인다
 *   3절  관리자 출석부: 정규 열(정규 기록 결석)과 "보강" 열(오늘 · 입력 가능)이 따로 보이고, 보강 칸 저장은 오늘 날짜
 *   4절  매일·격주 수업에는 보강 단추가 없다(서버가 예정일 아닌 날을 400 으로 막는다)
 *
 * 실행: node test/front-makeup-test.mjs   (TC_IMPL=rust 면 Rust 화면 판)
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
const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
const TODAY = kst(0), REG = kst(-1);                       /* 정규 수업일 = 어제 요일(오늘은 정규 요일이 아님) */
const REG_DAY = DAYS[new Date(REG + "T00:00:00Z").getUTCDay()];
const roundNoOf = (iso) => { const [y, m, d] = iso.split("-").map(Number); return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1; };

const BRIDGE = `
<script>
window.rt = {
  st(){ return { session: SESSION ? SESSION.kind : null, cur: CUR ? CUR.id : null }; },
  openTeacherGate(id){ const c = CLASSES.find(x => x.id === id); CUR = c; openGate("tch", null, c); },
  submitCode(v){ document.getElementById("gateInput").value = v; submitGate(); },
  loginAdmin(){ completeProviderLogin("Google", { ok:true, mode:"adm", email:"adm@sample-test.or.kr", name:"가상 관리자", institution:{ name:"가상기관" } }, false, "tok-adm"); },
  pick(id){ CUR = CLASSES.find(x => x.id === id); renderSheet(); },
  wrap(){ return document.getElementById("sheetWrap"); },
  submit(){ return submitAttendance(); },
  sheetCols(){ return SHEET_COLS; },
};
</script>`;

function open({ recurrence = "weekly" } = {}) {
  const errors = [], alerts = [], calls = [];
  /* 가짜 서버 저장소 — 키 (회원, 날짜). 정규 기록 하나를 미리 둔다. */
  const db = new Map([[`T001|${REG}`, "결석"], [`T002|${REG}`, "출석"]]);
  const cls = { id: "w1", name: "보강 수업", day: REG_DAY, time: "10:00-11:00", place: "1층", cap: 10, enr: 2, recurrence, anchorDate: recurrence === "biweekly" ? kst(-15) : "" };
  const history = (no, admin) => [...db].filter(([k]) => k.startsWith(no + "|") && (admin || k.endsWith(TODAY)))
    .map(([k, st]) => ({ roundNo: roundNoOf(k.split("|")[1]), sessionDate: k.split("|")[1], status: st, recordedAt: "2026-11-01T00:00:00Z" }));
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  const respond = (p, method, body, auth) => {
    const admin = auth === "Bearer tok-adm";
    if (p === "/api/public/sample/classes") return { ok: true, institution: {}, classes: [cls] };
    if (p === "/api/public/sample/instructor-codes/session") return { ok: true, token: "pass-tch", classId: "w1", tch: "가상 강사" };
    if (p === "/api/classes/w1/roster") return { ok: true, scope: admin ? "all" : "today", class: cls,
      roster: [{ memberNo: "T001", name: "가상 가온", history: history("T001", admin) }, { memberNo: "T002", name: "가상 나래", history: history("T002", admin) }] };
    if (p === "/api/classes" && method === "GET") return { ok: true, classes: [cls] };
    if (p === "/api/terms") return { ok: true, available: false };
    if (p === "/api/admin/pc-mode") return { ok: true, mode: "server", pendingHandover: [] };
    if (p === "/api/interventions") return { ok: true, items: [] };
    if (p === "/api/attendance" && method === "PUT") {
      const versions = {};
      for (const r of body.rows || []) { const k = `${r.memberNo}|${body.sessionDate}`; if (r.status) db.set(k, r.status); else db.delete(k); versions[r.memberNo] = "2026-11-11T01:00:00Z"; }
      return { ok: true, saved: (body.rows || []).map((r) => r.memberNo), deleted: [], skipped: [], versions };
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
        const h = opts.headers || {};
        calls.push({ p, method, body });
        return { ok: true, status: 200, json: async () => respond(p, method, body, h.Authorization || h.authorization) };
      };
    },
  });
  return { dom, w: dom.window, T: dom.window.rt, errors, alerts, calls, db };
}
const puts = (E) => E.calls.filter((c) => c.p === "/api/attendance" && c.method === "PUT");
async function teacherIn(E) { await tick(); E.T.openTeacherGate("w1"); E.T.submitCode("123456"); await tick(80); }
const click = async (E, el) => { el.dispatchEvent(new E.w.MouseEvent("click", { bubbles: true })); await tick(60); };

/* ═════════════════════════════════════════════════════════════════════════ */
section(`1. 강사 — 정규 요일(${REG_DAY})이 아닌 오늘 보강 칸을 열고 저장 [${IMPL.name}]`);
{
  const E = open();
  await teacherIn(E);
  ok("오류 없이 강사로 들어왔다", E.errors.length === 0 && E.T.st().session === "tch" && E.T.st().cur === "w1", E.errors.join(" | "));
  let cells = [...E.T.wrap().querySelectorAll(".teacher-cell")];
  ok("열기 전: 칸이 잠겨 있다", cells.length === 2 && cells.every((b) => b.disabled));
  const btn = E.T.wrap().querySelector("[data-makeup-open]");
  ok("[오늘 보강 출석 열기] 단추가 있다", !!btn && /보강/.test(btn.textContent), E.T.wrap().textContent.slice(0, 200));
  await click(E, btn);
  cells = [...E.T.wrap().querySelectorAll(".teacher-cell")];
  ok("연 뒤: 칸이 열리고 오늘 기록 칸(SHEET_COLS)을 쓴다", cells.length === 2 && cells.every((b) => !b.disabled && Number(b.dataset.j) === E.T.sheetCols()), cells.map((b) => b.dataset.j + ":" + b.disabled).join());
  ok("보강으로 기록한다는 안내가 보인다", /보강 수업으로 기록합니다/.test(E.T.wrap().textContent));
  await click(E, cells[0]);
  const p = puts(E);
  ok("칸 저장 PUT 1건 · sessionDate = 오늘 · roundNo = 오늘 회차", p.length === 1 && p[0].body.sessionDate === TODAY && p[0].body.roundNo === roundNoOf(TODAY), JSON.stringify(p.map((x) => x.body)));
  ok("서버: 오늘 보강 기록이 생기고 정규 기록(어제 결석)은 그대로", E.db.get(`T001|${TODAY}`) === "출석" && E.db.get(`T001|${REG}`) === "결석", JSON.stringify([...E.db]));
  ok("어떤 PUT 도 정규 날짜를 겨누지 않았다", puts(E).every((x) => x.body.sessionDate === TODAY));
  await E.T.submit();
  await tick(60);
  const p2 = puts(E);
  ok("일괄 제출도 오늘 날짜로 · 정규 기록 그대로", p2.length === 2 && p2[1].body.sessionDate === TODAY && E.db.get(`T002|${REG}`) === "출석", JSON.stringify(p2.map((x) => x.body)));
  ok("알림에 오류가 없다", !E.alerts.some((a) => /하지 못했|실패/.test(a)), JSON.stringify(E.alerts));

  /* 2절 — 같은 저장소로 다시 들어오기(새로 고침) */
  section("2. 다시 들어오면 오늘 보강 칸이 자동으로 열린다");
  const E2 = open();
  for (const [k, v] of E.db) E2.db.set(k, v);
  await teacherIn(E2);
  const c2 = [...E2.T.wrap().querySelectorAll(".teacher-cell")];
  ok("보강 칸이 열려 있고 저장된 값(출석)이 보인다", c2.length === 2 && !c2[0].disabled && c2[0].dataset.s === "출석", c2.map((b) => b.dataset.s + ":" + b.disabled).join());
}

/* ═════════════════════════════════════════════════════════════════════════ */
section("3. 관리자 출석부 — 정규 열과 보강 열이 따로");
{
  const E = open();
  E.db.set(`T001|${TODAY}`, "출석");     /* 강사가 이미 저장한 오늘 보강 */
  await tick();
  E.T.loginAdmin();
  await tick(150);
  E.T.pick("w1");
  await tick(60);
  const ths = [...E.T.wrap().querySelectorAll("thead th")].map((t) => t.textContent);
  ok("보강 열 제목이 따로 있다", ths.some((t) => /보강/.test(t)), JSON.stringify(ths));
  const row = E.T.wrap().querySelector("tbody tr");
  const btns = row ? [...row.querySelectorAll("button.cell")] : [];
  const mk = ths.findIndex((t) => /보강/.test(t)) - 1;
  ok("보강 칸은 오늘 값(출석)이고 입력 가능", mk >= 0 && btns[mk] && btns[mk].dataset.s === "출석" && !btns[mk].disabled, btns.map((b) => b.dataset.s + ":" + b.disabled).join());
  /* 열 제목은 "11/11(수)" 꼴 — 일 숫자만으로 찾으면 11월 1·11일에 "11/4" 의 월에 먼저 걸린다(2026-11-12 실패). 월/일 전체로 찾는다. */
  const regLabel = `${Number(REG.slice(5, 7))}/${Number(REG.slice(8, 10))}(`;
  const regIdx = ths.findIndex((t) => t.startsWith(regLabel)) - 1;
  ok("정규 열(어제)의 결석이 그대로 보인다", regIdx >= 0 && btns[regIdx] && btns[regIdx].dataset.s === "결석", `${regIdx} ${JSON.stringify(ths)}`);
  if (mk >= 0 && btns[mk]) await click(E, btns[mk]);
  const p = puts(E);
  ok("보강 칸 저장은 오늘 날짜 · 정규 기록 그대로", p.length === 1 && p[0].body.sessionDate === TODAY && E.db.get(`T001|${REG}`) === "결석" && E.db.get(`T001|${TODAY}`) === "결석", JSON.stringify(p.map((x) => x.body)));
  ok("오류 없음", E.errors.length === 0, E.errors.join(" | "));
}

/* ═════════════════════════════════════════════════════════════════════════ */
section("4. 매주가 아닌 수업에는 보강 단추가 없다");
{
  const E = open({ recurrence: "biweekly" });
  await teacherIn(E);
  ok("격주 — 보강 단추 없음", !E.T.wrap().querySelector("[data-makeup-open]"));
}

console.log(`\n${fail ? "✗" : "✓"} front-makeup [${IMPL.name}]: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
