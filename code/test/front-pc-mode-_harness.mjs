/*
 * PC 원본 모드 프론트 테스트 공용 하네스 (2026-10-14 · web-adapt)
 *
 * 정본 deploy/index.html 을 jsdom 에 통째로 띄우고(외부 SDK 없음), /tc-xlsx.js 공유 모듈을 beforeParse 에서 창에 싣는다
 * (jsdom 은 <script src> 를 받지 않는다 — 실제 브라우저의 <script src="/tc-xlsx.js"> 와 같은 결과).
 * fetch 는 responder 로 응답을 꾸민다 — **모드별 분기는 전부 서버 응답 모양으로 갈린다**(pendingHandover · CLASS_ENDING ·
 * source:'pc'|'offline' · /api/admin/pc-mode · requested:true). 그래서 같은 하네스로 server 모드 회귀와 pc 모드 동작을 둘 다 본다.
 *
 * 이 파일은 검사가 없다 — import 해서 쓴다(npm test 가 front-*.mjs 를 전부 돌리므로 혼자 돌아도 조용히 통과한다).
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
export const ROOT = path.resolve(here, "..");
const html = fs.readFileSync(path.join(ROOT, "deploy/index.html"), "utf8");
const XLSX_SRC = fs.readFileSync(path.join(ROOT, "deploy/tc-xlsx.js"), "utf8");

export const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
export const WD = "일월화수목금토"[new Date(kst(0) + "T00:00:00Z").getUTCDay()];
export const CLS = (over = {}) => ({ id: "c1", name: "노래교실", day: WD, time: "10:00-11:00", cap: 20, recurrence: "weekly", anchorDate: "",
                                     place: "2층", updatedAt: "2026-10-01T00:00:00.000Z", ...over });

/* 페이지 안에서 쓸 손잡이 — 렉시컬 전역(const/let)은 window 속성이 아니라 이 다리로만 닿는다. */
const BRIDGE = `
<script>
window.pcTest = {
  installAdmin(list, rosters){
    SERVER.on = true; SERVER.token = "tok";
    ME = { email: "adm@sample-test.or.kr", institution: { name: "테스트기관", domain: "sample-test.or.kr" } };
    SESSION = { kind: "staff", role: "adm", name: "관리자", email: "adm@sample-test.or.kr" };
    _installLoaded(_buildClassesFromData(list, (id) => (rosters || {})[id] || []), "server");
    return CLASSES;
  },
  mode(){ return INST_MODE; }, setMode(m){ setInstMode(m); }, pcState(){ return PC_MODE_ST; },
  pending(){ return [...PENDING_HANDOVER]; },
  classes(){ return CLASSES; }, setClasses(l){ CLASSES = l; }, cur(){ return CUR; },
  serverIds(){ return [...SERVER_CLASS_IDS]; }, newIds(){ return [...NEW_CLASS_IDS]; },
  store(){ return STORE.read(); },
  loadPcMode(){ return loadPcMode(); }, loadServer(){ return loadFromServer(); },
  saveClasses(opts){ return saveClassesToServer(opts); }, renderClasses(){ renderClasses(); }, renderAll(){ renderAll(); },
  ivLoad(date){ return loadInterventionsFor(date); }, ivAll(){ return loadInterventions(); }, iv(){ return IV; }, ivOffline(){ return IV_OFFLINE; },
  ivSave(key, action){ return saveIntervention(key, action); }, ivUndo(key, id){ return undoIntervention(key, id); },
  person(m){ return togglePersonCard(m); }, personIv(){ return PERSON_IV; },
  renderRest(){ renderRest(); },
  setPcFolder(rec){ fsHandle = pcFolder(rec); fsRestoredFor = fsKey(); }, clearFolder(){ fsHandle = null; }, bridgeReady(){ return xlBridgeReady(); },
  wbExport(){ return wbExportNow(); }, wbImport(f){ return wbImportFile(f); }, fsSync(){ return fsSyncNow(); },
  analysis(run){ return requestAnalysis(run); }, analysisResult(){ return analysisResult; },
  leave(){ leave(); },
  click(sel){ const el = document.querySelector(sel); if(!el) throw new Error("no element " + sel); el.click(); return el; },
  text(id){ const e = document.getElementById(id); return e ? e.textContent : null; },
  html(id){ const e = document.getElementById(id); return e ? e.innerHTML : null; },
};
</script>`;

export function open({ url = "https://app.example.org/sample", xlsx = true } = {}) {
  const errors = [], alerts = [], confirms = [], requests = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  let responder = () => ({ status: 200, body: { ok: true } });
  let confirmAnswer = true;
  const dom = new JSDOM(html + BRIDGE, {
    url, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w); if (xlsx) w.eval(XLSX_SRC);
      w.Blob = globalThis.Blob;                     /* arrayBuffer() 가 필요하다(jsdom Blob 은 없다) */
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.alert = (m) => alerts.push(String(m));
      w.confirm = (m) => { confirms.push(String(m)); return confirmAnswer; };
      w.URL.createObjectURL = () => "blob:test";
      w.URL.revokeObjectURL = () => {};
      w.fetch = async (url, opts = {}) => {
        const u = String(url);
        const req = { url: u, method: opts.method || "GET", body: (opts.body && typeof opts.body === "string") ? JSON.parse(opts.body) : (opts.body || null),
                      headers: opts.headers || {} };
        if (u.includes("/api/public/")) return new Promise(() => {});
        if (u.includes("/api/sms/") || u.includes("/api/push/") || u.includes("/download/")) return new Promise(() => {});
        requests.push(req);
        const r = await responder(req);
        if (r && r.reject) throw new Error(r.reject);
        return { ok: r.status < 400, status: r.status, json: async () => r.body, headers: { get: () => null } };
      };
    },
  });
  return {
    dom, w: dom.window, T: dom.window.pcTest, errors, alerts, confirms, requests,
    respond: (f) => { responder = f; },
    answer: (v) => { confirmAnswer = v; },
    last: (pred) => requests.filter(pred).pop(),
  };
}

/* 기본 응답 — 관리자 화면이 부르는 조회들. mode 로 /api/admin/pc-mode 를 꾸민다. */
export function baseResponder({ classes = [CLS()], rosters = {}, mode = "server", pcState = {}, extra = () => null } = {}) {
  return (req) => {
    const x = extra(req);
    if (x) return x;
    const u = req.url;
    if (u.endsWith("/api/classes") && req.method === "GET") return { status: 200, body: { ok: true, classes } };
    const m = u.match(/\/api\/classes\/([^/?]+)\/roster$/);
    if (m && req.method === "GET") return { status: 200, body: { ok: true, roster: rosters[decodeURIComponent(m[1])] || [] } };
    if (u.includes("/api/admin/pc-mode")) {
      if (mode === "server-old") return { status: 404, body: { ok: false, error: "없는 경로" } };
      return { status: 200, body: { ok: true, mode, available: true, pcBound: mode !== "server", tablesReady: true,
        headSeq: 0, lastAckSeq: 0, lastSeenAt: null, lastBackupAt: null, bootstrapAt: null, pendingHandover: [], ...pcState } };
    }
    if (u.includes("/api/interventions")) return { status: 200, body: { ok: true, items: [] } };
    if (u.includes("/api/terms")) return { status: 404, body: { ok: false, error: "없음" } };
    if (u.includes("/api/sync-key")) return { status: 200, body: { ok: true, issued: false } };
    if (u.includes("/api/institution/")) return { status: 200, body: { ok: true, admins: [], members: [] } };
    if (u.includes("/api/instructor-codes")) return { status: 200, body: { ok: true, codes: [] } };
    return { status: 200, body: { ok: true } };
  };
}

export const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

export function makeOk() {
  let pass = 0, fail = 0;
  const ok = (label, cond, detail = "") => { if (cond) { pass++; console.log("  ✓ " + label); } else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); } };
  const section = (t) => console.log("\n▌" + t);
  const done = (name) => { console.log(`\n${fail ? "✗" : "✓"} ${name}: ${pass} 통과 · ${fail} 실패`); process.exit(fail ? 1 : 0); };
  return { ok, section, done };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log("front-pc-mode 하네스 — 검사 없음(다른 front-pc-mode-*-test.mjs 가 import 해서 쓴다)");
}
