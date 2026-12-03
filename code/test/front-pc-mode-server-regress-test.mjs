/*
 * PC 원본 모드 — server 모드 무변화 회귀(설계안 §8-1 ①)
 *
 * 모든 pc 분기는 서버 응답 모양(pendingHandover · CLASS_ENDING · source · requested)과 INST_MODE 로만 산다. server 모드 기관(/demo)에서는:
 *  · /api/admin/pc-mode 가 'server' 든 404(옛 워커) 든 INST_MODE 는 server · 배너(pcModeCard) 숨김
 *  · 수업 삭제 확인문 · 저장 흐름 · 개입 조회 · 엑셀 세 버튼 · 분석 — 127.0.0.1 호출 0건, pc 전용 DOM 0건
 *  · 관리자가 아닌 직원은 /api/admin/pc-mode 를 부르지 않는다
 * 세부 동작은 class-ending · iv-offline · excel-bridge · analysis 테스트의 server 구역이 더 본다. 여기는 "pc 흔적 0" 만 센다.
 *
 * 실행: node test/front-pc-mode-server-regress-test.mjs
 */
import { open, baseResponder, CLS, kst, makeOk, tick } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();
const D = kst(-7);
const roster = { c1: [{ memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: "2026-10-06T01:00:00.000Z" }] }] };
const PC_ONLY = ["#pcModeCard:not([hidden])", "#clsTable tr.ending", "[data-cls-endcancel]", "#clsEndingNote", "#ivOffline", "[data-iv-retry]", "[data-iv-retry-person]"];

for (const variant of ["server", "server-old"]) {
  section(`관리자 · /api/admin/pc-mode = ${variant === "server" ? "'server'" : "404(옛 워커)"}`);
  const { T, w, errors, requests, confirms, respond } = open();
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  let server = [CLS(), CLS({ id: "c2", name: "실버요가" })];
  respond(baseResponder({ mode: variant, rosters: roster, extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "GET") return { status: 200, body: { ok: true, classes: server } };
    if (req.url.endsWith("/api/classes") && req.method === "PUT") { server = server.filter((c) => !(req.body.deletes || []).includes(c.id));
      return { status: 200, body: { ok: true, upserted: req.body.classes.length, created: [], updated: [], deleted: req.body.deletes, skipped: [], versions: {} } }; }
    if (req.url.includes("/api/interventions") && req.method === "GET") return { status: 200, body: { ok: true, items: [] } };
    if (req.url.endsWith("/api/analysis/recommendations")) return { status: 200, body: { ok: true, result: { runId: "r", asOf: "2026-10-13", analyzedMembers: 0, mode: "rules", items: [], actions: [] } } };
    return null;
  } }));
  T.installAdmin(server, roster);
  T.setPcFolder({ pc: true, port: 4321, token: "t".repeat(43), name: "PC" });
  w.downloadBlob = () => "download";
  await T.loadPcMode();
  await T.loadServer();
  T.renderClasses(); T.renderRest();
  w.document.querySelector('[data-cls-del="1"]').click();
  await T.saveClasses();
  await T.ivLoad(D);
  await T.wbExport();
  await T.wbImport({ name: "x.xlsx", size: 10, arrayBuffer: async () => new Uint8Array([1, 2]).buffer });
  await T.fsSync();
  await T.analysis(false);
  await tick(50);
  ok("★ INST_MODE = server", T.mode() === "server", T.mode());
  ok("★ pc 전용 DOM 0건", PC_ONLY.every((s) => !w.document.querySelector(s)), PC_ONLY.filter((s) => w.document.querySelector(s)).join(", "));
  /* 종전의 PC 연결(옛 agent 브릿지 /status·/file)은 server 모드에서도 지금처럼 산다 — 새 위임 라우트(/folder-sync)만 0건이어야 한다 */
  ok("★ 브릿지 /folder-sync(새 위임) 호출 0건 · 종전 /status·/file 은 그대로", !requests.some((q) => q.url.includes("/bridge/folder-sync")) && requests.some((q) => q.url.includes("/bridge/file/")),
     requests.filter((q) => q.url.startsWith("http://127.0.0.1")).map((q) => q.url).join(", "));
  ok("★ 삭제 확인문은 종전 그대로", /되돌릴 수 없습니다|함께 사라집니다/.test(confirms.find((c) => /삭제합니다/.test(c)) || "") && !confirms.some((c) => /원본 PC/.test(c)), confirms.join(" || "));
  ok("★ 저장 뒤 c2 는 서버 id 에서 빠지고 대기 목록은 비어 있다", !T.serverIds().includes("c2") && T.pending().length === 0);
  ok("★ 개입·분석 상태에 pc 흔적 없음", T.ivOffline() === null && !/PC|요청했습니다|월말/.test(T.text("analysisStatus") || ""), T.text("analysisStatus"));
  ok("★ 보안 탭 동기화 키 카드는 그대로 있다(배너만 숨김)", !!w.document.getElementById("syncKeyState") && w.document.getElementById("pcModeCard").hidden === true);
  /* 2026-10-14 PM 결정 — server 모드 관리자에게는 [원본 PC로 전환 시작] 하나만 더 보인다(옛 워커 404 면 그것도 숨김). */
  const sw = w.document.getElementById("pcSwitchCard");
  if (variant === "server") ok("★ 전환 동작 카드: [전환 시작]만(취소·교체·코드 없음)", !sw.hidden && !w.document.getElementById("pcStartBtn").hidden && w.document.getElementById("pcCancelBtn").hidden && w.document.getElementById("pcReplaceBox").hidden && w.document.getElementById("pcCodeBox").hidden);
  else ok("★ 옛 워커(404) → 전환 동작 카드 숨김", sw.hidden === true);
}

section("관리자가 아닌 직원 — /api/admin/pc-mode 를 부르지 않는다");
{
  const { T, w, requests, respond } = open();
  respond(baseResponder({ mode: "pc", classes: [CLS()], rosters: roster }));
  T.installAdmin([CLS()], roster);
  w.eval("SESSION.role = 'staff'");
  const r = await T.loadPcMode();
  ok("★ 호출 0건 · null · 모드 server", r === null && !requests.some((q) => q.url.includes("/api/admin/pc-mode")) && T.mode() === "server");
}

done("front-pc-mode-server-regress");
