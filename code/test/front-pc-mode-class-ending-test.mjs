/*
 * PC 원본 모드 — 수업 삭제 = "종료 처리 중"(설계안 §2-8 · 부록 C-5) + 수업 저장 409 상태(검수 F2)
 *
 *  ① pc 모드: PUT /api/classes 응답 pendingHandover → 그 수업이 "종료 처리 중" 으로 돌아오고 칸이 잠기고 [되돌리기] 가 생긴다
 *  ② 다음 저장은 그 수업을 deletes 로 다시 보내지 않는다(409 CLASS_ENDING 방지)
 *  ③ 409 CLASS_ENDING 이 오면 사람 말 안내 + 그 수업이 종료 처리 중으로 표시된다
 *  ④ [되돌리기] → POST /api/classes/:id/end-cancel → 표시가 풀린다
 *  ⑤ 서버가 지웠으면(다음 불러오기에 없음) 사라진다
 *  ⑥ server 모드: 응답에 pendingHandover 가 없으면 아무 표시도 없다(회귀)
 *  F2 409(다른 직원이 먼저 고침): 충돌한 수업만 서버본, 나머지 수정·새 수업은 화면에 남고 localStorage 도 화면과 같다
 *
 * 실행: node test/front-pc-mode-class-ending-test.mjs
 */
import { open, baseResponder, CLS, makeOk, tick } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();

section("① pendingHandover → 종료 처리 중");
{
  const { T, w, errors, requests, respond, confirms } = open();
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  const c1 = CLS(), c2 = CLS({ id: "c2", name: "실버요가" });
  let server = [c1, c2];
  let pendingOnServer = [];
  respond(baseResponder({ mode: "pc", get classes(){ return server; }, extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "GET") return { status: 200, body: { ok: true, classes: server } };
    if (req.url.endsWith("/api/classes") && req.method === "PUT") {
      const pend = (req.body.deletes || []).filter((id) => server.some((c) => c.id === id));
      pendingOnServer.push(...pend);
      return { status: 200, body: { ok: true, upserted: req.body.classes.length, created: [], updated: [], deleted: [], skipped: [], versions: {}, pendingHandover: pend } };
    }
    if (req.url.includes("/api/admin/pc-mode")) return { status: 200, body: { ok: true, mode: "pc", available: true, pcBound: true, tablesReady: true,
      lastSeenAt: new Date(Date.now() - 3 * 60000).toISOString(), lastBackupAt: null, pendingHandover: pendingOnServer.map((id) => ({ classId: id, requestedAt: "x" })) } };
    return null;
  } }));
  T.installAdmin(server, {});
  await T.loadPcMode();
  ok("모드 = pc", T.mode() === "pc", T.mode());
  ok("관리자 배너가 보인다(pcModeCard)", w.document.getElementById("pcModeCard").hidden === false);
  ok("배너에 모드·PC 마지막 연결·대기 건수", /원본 PC 모드/.test(T.text("pcModeState")) && /PC 마지막 연결 3분 전/.test(T.text("pcModeMeta")) && /종료 대기 수업 0건/.test(T.text("pcModeMeta")),
     T.text("pcModeState") + " | " + T.text("pcModeMeta"));
  ok("모드 전환 버튼은 없다(§8-4)", !w.document.querySelector("#pcModeCard button:not(#pcModeReload)"));

  /* 수업 관리에서 c2 를 지우고 [저장] */
  T.renderClasses();
  const delBtn = w.document.querySelector('[data-cls-del="1"]');
  ok("삭제 버튼이 있다", !!delBtn);
  delBtn.click();
  ok("★ pc 모드 확인문 — '원본 PC 로 출결을 옮긴 뒤 서버에서 지웁니다'", /원본 PC 로 출결을 옮긴 뒤 서버에서 지웁니다/.test(confirms.at(-1) || ""), confirms.at(-1));
  ok("화면에서 c2 가 빠졌다", T.classes().length === 1);
  const r = await T.saveClasses();
  ok("★ 저장 응답 pendingHandover=[c2]", Array.isArray(r.pendingHandover) && r.pendingHandover[0] === "c2", JSON.stringify(r.pendingHandover));
  ok("★ PENDING_HANDOVER 에 c2", T.pending().includes("c2"), JSON.stringify(T.pending()));
  ok("★ 서버 id 목록에서 c2 를 빼지 않았다(아직 서버에 있다)", T.serverIds().includes("c2"), JSON.stringify(T.serverIds()));
  await T.loadServer();
  T.renderClasses();
  const row = w.document.querySelector("#clsTable tr.ending");
  ok("★ 다시 불러오면 c2 가 '종료 처리 중' 줄로 돌아온다", !!row && /종료 처리 중/.test(row.textContent), row && row.textContent.slice(0, 80));
  ok("★ 그 줄의 입력칸이 잠긴다", !!row && [...row.querySelectorAll("input,select")].every((e) => e.disabled));
  ok("★ 삭제 버튼 대신 [되돌리기]", !!row && !row.querySelector("[data-cls-del]") && !!row.querySelector("[data-cls-endcancel]"));
  ok("★ 안내문: PC 가 출결을 받으면 삭제", /원본 PC 가 출결을 받으면 서버에서 지워집니다/.test(T.text("clsEndingNote") || ""), T.text("clsEndingNote"));
  ok("c1 줄은 그대로(잠기지 않음)", ![...w.document.querySelectorAll("#clsTable tr:not(.ending) input")].some((e) => e.disabled));

  section("② 다음 저장은 c2 를 deletes 로 다시 보내지 않는다");
  requests.length = 0;
  await T.saveClasses();
  const put = requests.find((q) => q.method === "PUT" && q.url.endsWith("/api/classes"));
  ok("★ deletes 가 비어 있다", put && put.body.deletes.length === 0, JSON.stringify(put && put.body.deletes));
  ok("c2 는 classes 에 그대로 실린다(서버가 '안 바뀜' 으로 통과)", put && put.body.classes.some((c) => c.id === "c2"));

  section("③ 409 CLASS_ENDING");
  respond(baseResponder({ mode: "pc", extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "GET") return { status: 200, body: { ok: true, classes: server } };
    if (req.url.endsWith("/api/classes") && req.method === "PUT") return { status: 409, body: { ok: false, error: "x", code: "CLASS_ENDING", classIds: ["c2"] } };
    return null;
  } }));
  let err = null;
  try { await T.saveClasses(); } catch (e) { err = e; }
  ok("★ 사람 말 안내(수업명 · 되돌리기)", err && /종료 처리 중인 수업\(실버요가\)/.test(err.message) && /되돌리기/.test(err.message), err && err.message);
  ok("★ c2 는 여전히 종료 처리 중", T.pending().includes("c2"));

  section("④ [되돌리기] → end-cancel");
  let cancelled = null;
  respond(baseResponder({ mode: "pc", extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "GET") return { status: 200, body: { ok: true, classes: server } };
    if (/\/api\/classes\/c2\/end-cancel$/.test(req.url) && req.method === "POST") { cancelled = req; pendingOnServer = []; return { status: 200, body: { ok: true, classId: "c2" } }; }
    if (req.url.includes("/api/admin/pc-mode")) return { status: 200, body: { ok: true, mode: "pc", available: true, pcBound: true, tablesReady: true, pendingHandover: [] } };
    return null;
  } }));
  T.renderClasses();
  T.click("[data-cls-endcancel='c2']");
  await tick(120);
  ok("★ POST /api/classes/c2/end-cancel 를 불렀다", !!cancelled);
  ok("★ 표시가 풀렸다", !T.pending().includes("c2") && !w.document.querySelector("#clsTable tr.ending"));
  ok("완료 안내", /종료 요청을 취소했습니다/.test(T.text("clsSaved") || ""), T.text("clsSaved"));

  section("⑤ 서버가 지웠으면 사라진다");
  pendingOnServer = ["c2"]; T.pending(); w.eval("PENDING_HANDOVER.add('c2')");
  server = [c1];
  await T.loadServer();
  T.renderClasses();
  ok("★ c2 가 화면에서 사라졌다(서버 목록에 없음)", !T.classes().some((c) => c.id === "c2") && !w.document.querySelector("#clsTable tr.ending"));

  section("로그아웃이면 모드·대기 목록이 초기화된다");
  T.leave();
  ok("★ INST_MODE=server · PENDING 비움", T.mode() === "server" && T.pending().length === 0, T.mode());
}

section("⑥ server 모드 회귀 — pendingHandover 없는 응답에는 아무 표시도 없다");
{
  const { T, w, confirms, respond } = open();
  const c1 = CLS(), c2 = CLS({ id: "c2", name: "실버요가" });
  let server = [c1, c2];
  respond(baseResponder({ mode: "server", extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "GET") return { status: 200, body: { ok: true, classes: server } };
    if (req.url.endsWith("/api/classes") && req.method === "PUT") { server = server.filter((c) => !(req.body.deletes || []).includes(c.id));
      return { status: 200, body: { ok: true, upserted: req.body.classes.length, created: [], updated: [], deleted: req.body.deletes || [], skipped: [], versions: {} } }; }
    return null;
  } }));
  T.installAdmin(server, {});
  await T.loadPcMode();
  ok("모드 = server · 배너 숨김", T.mode() === "server" && w.document.getElementById("pcModeCard").hidden === true);
  T.renderClasses();
  w.document.querySelector('[data-cls-del="1"]').click();
  ok("★ server 모드 확인문은 예전 그대로('되돌릴 수 없습니다' · '원본 PC' 없음)", /되돌릴 수 없습니다|함께 사라집니다/.test(confirms.at(-1)) && !/원본 PC/.test(confirms.at(-1)), confirms.at(-1));
  const r = await T.saveClasses();
  ok("★ 응답에 pendingHandover 없음 → PENDING 비어 있음 · 서버 id 에서 c2 제거", !("pendingHandover" in r) && T.pending().length === 0 && !T.serverIds().includes("c2"));
  await T.loadServer(); T.renderClasses();
  ok("★ 종료 처리 중 줄·안내 없음", !w.document.querySelector("#clsTable tr.ending") && !w.document.getElementById("clsEndingNote"));
}

section("F2 — 수업 저장 409: 충돌한 수업만 서버본, 나머지 수정·새 수업은 유지, localStorage 는 화면과 같다");
{
  const { T, w, respond } = open();
  const c1 = CLS(), c2 = CLS({ id: "c2", name: "실버요가" }), c3 = CLS({ id: "c3", name: "서예교실" });
  respond(baseResponder({ mode: "server", classes: [c1, c2, c3] }));
  T.installAdmin([c1, c2, c3], {});
  /* 내 수정: c1 이름, c2 장소, c3 는 지움, 새 수업 추가 */
  T.renderClasses();
  w.document.getElementById("clsAdd").click();
  const list = T.classes();
  list[0].name = "노래교실(내가고침)"; list[1].place = "지하1층";
  list.splice(2, 1);                           /* c3 삭제 */
  const newId = T.newIds()[0];
  ok("새 수업이 추가됐다", !!newId && list.some((c) => c.id === newId), String(newId));
  const fresh1 = { ...c1, place: "3층(남이고침)", updatedAt: "2026-10-13T06:00:00.000Z" };
  respond(baseResponder({ mode: "server", classes: [fresh1, c2, c3], extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "PUT") return { status: 409, body: { ok: false, conflict: true, error: "x", conflicts: [{ id: "c1", name: "노래교실" }] } };
    return null;
  } }));
  let err = null;
  try { await T.saveClasses(); } catch (e) { err = e; }
  ok("★ 안내문(괄호 '이 기기에만' 없음)", err && err.conflict === true && /다른 직원이 먼저 고친 수업이 있어 저장하지 않았습니다\(노래교실\)/.test(err.message) && /다시 고쳐 저장해 주십시오/.test(err.message), err && err.message);
  const after = T.classes();
  const g = (id) => after.find((c) => c.id === id);
  ok("★ 충돌한 c1 은 서버본(장소 3층 · 새 updatedAt · 내 이름 수정 버림)", g("c1") && g("c1").place === "3층(남이고침)" && g("c1").name === "노래교실" && g("c1").updatedAt === fresh1.updatedAt, JSON.stringify(g("c1")));
  ok("★ 충돌 없는 c2 는 내 수정(지하1층) 유지 · 기대 버전은 서버본", g("c2") && g("c2").place === "지하1층" && g("c2").updatedAt === c2.updatedAt, JSON.stringify(g("c2")));
  ok("★ 내가 지운 c3 은 화면에 되살아나지 않는다(다음 저장이 다시 보낸다)", !g("c3") && T.serverIds().includes("c3"));
  ok("★ 새 수업은 남아 있다", !!g(newId));
  const stored = T.store();
  const sc = (id) => (stored.classes || []).find((c) => c.id === id);
  ok("★ localStorage 도 화면과 같다(c1 서버본 · c2 수정본 · c3 없음 · 새 수업 있음)",
     sc("c1") && sc("c1").place === "3층(남이고침)" && sc("c1").name === "노래교실" && sc("c2") && sc("c2").place === "지하1층" && !sc("c3") && !!sc(newId),
     JSON.stringify((stored.classes || []).map((c) => [c.id, c.name, c.place])));
  /* 바로 다시 저장할 수 있다 — 이번엔 성공 */
  respond(baseResponder({ mode: "server", classes: [fresh1, c2], extra: (req) => {
    if (req.url.endsWith("/api/classes") && req.method === "PUT") return { status: 200, body: { ok: true, upserted: 3, created: [{ id: "srv9", name: "새 수업", row: 2 }], updated: [], deleted: req.body.deletes, skipped: [], versions: {} } };
    return null;
  } }));
  const r2 = await T.saveClasses();
  ok("★ 다시 저장하면 c3 삭제 + 새 수업 생성이 그대로 간다", r2.deleted.includes("c3") && T.classes().some((c) => c.id === "srv9"), JSON.stringify(r2.deleted));
}

done("front-pc-mode-class-ending");
