/*
 * PC 원본 모드 — 개입 기록 조회 대행(설계안 §6-3 · 부록 C-4)
 *
 *  ① source:'offline' → t2 위에 "기관 PC 가 꺼져 있어…(마지막 연결 …)" 안내 + [다시 시도], 이 세션에 저장한 기록은 지우지 않는다
 *  ② source:'pc' → 정상 표시, 안내 사라짐
 *  ③ 사람 카드(memberNo) 도 offline 이면 "불러오지 못함" + [다시 시도]
 *  ④ pc 모드의 id 는 문자열(opId) — [취소] 가 그 id 로 DELETE 를 보낸다
 *  ⑤ server 모드(source 없음) → 안내 없음 · 숫자 id 그대로(회귀)
 *
 * 실행: node test/front-pc-mode-iv-offline-test.mjs
 */
import { open, baseResponder, CLS, kst, makeOk, tick } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();
const D = kst(-7);                       /* 같은 요일 지난주 — 출석부 열 안에 있다 */
const roster = { c1: [{ memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: "2026-10-06T01:00:00.000Z" }] }] };
const key = (d) => `c1|M001|${d}`;

section("① offline 안내 · 이 세션 기록 유지");
{
  const { T, w, errors, requests, respond } = open();
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  let ivMode = "offline";
  const seen = new Date(Date.now() - 2 * 3600e3).toISOString();
  respond(baseResponder({ mode: "pc", classes: [CLS()], rosters: roster, extra: (req) => {
    if (req.url.includes("/api/interventions") && req.method === "GET")
      return ivMode === "offline" ? { status: 200, body: { ok: true, source: "offline", items: [], pcLastSeenAt: seen } }
                                  : { status: 200, body: { ok: true, source: "pc", items: [{ id: "op-7", classId: "c1", memberNo: "M001", sessionDate: D, action: "유선연락", reasons: [], recordedBy: "pc@yh", recordedAt: "2026-10-13T01:00:00.000Z" }] } };
    if (req.url.endsWith("/api/interventions") && req.method === "POST")
      return { status: 201, body: { ok: true, source: "pc", item: { id: "op-1", classId: "c1", memberNo: "M001", sessionDate: D, action: req.body.action, reasons: [], recordedBy: "adm@sample-test.or.kr", recordedAt: new Date().toISOString() } } };
    if (req.url.includes("/api/interventions/") && req.method === "DELETE") return { status: 200, body: { ok: true, id: decodeURIComponent(req.url.split("/").pop()), source: "pc" } };
    return null;
  } }));
  T.installAdmin([CLS()], roster);
  await tick(80);
  const col = T.classes()[0]._iso.indexOf(D);
  ok("지난주 결석 칸이 화면 열에 있다", col >= 0, JSON.stringify(T.classes()[0]._iso));
  await T.ivLoad(D);                     /* loadFromServer 가 하는 그 조회 */
  ok("★ 모드를 응답 모양으로 알았다(관리자 상태 조회 없이도)", T.mode() === "pc", T.mode());
  T.renderRest();
  const banner = w.document.getElementById("ivOffline");
  ok("★ t2 에 PC 오프라인 안내", !!banner && /기관 PC 가 꺼져 있어 지난 기록을 불러올 수 없습니다/.test(banner.textContent), banner && banner.textContent);
  ok("★ 마지막 연결 시각(2시간 전)", !!banner && /마지막 연결 2시간 전/.test(banner.textContent), banner && banner.textContent);
  ok("★ [다시 시도] 버튼", !!banner && !!banner.querySelector("[data-iv-retry]"));

  /* 이 세션에서 [유선연락] 저장 → 응답 id 는 opId(문자열) */
  await T.ivSave(key(D), "유선연락");
  const list = T.iv().get(key(D)) || [];
  ok("★ 저장 응답 item(id 'op-1' 문자열)이 들어갔다", list.length === 1 && list[0].id === "op-1", JSON.stringify(list));
  /* 다시 offline 조회 — 그 기록이 지워지면 안 된다 */
  const r = await T.ivLoad(D);
  ok("★ offline 조회는 false 를 돌려주고 이 세션 기록을 지우지 않는다", r === false && (T.iv().get(key(D)) || []).length === 1);
  T.renderRest();
  ok("★ 그 결석 줄은 '확인완료' 로 남는다(두 번 전화 방지)", /확인완료/.test(T.html("vList") || ""));

  section("④ [취소] — 문자열 id 로 DELETE");
  requests.length = 0;
  const undo = w.document.querySelector("#vList [data-iv-undo]");
  ok("취소 버튼의 id 가 'op-1'", !!undo && undo.dataset.ivUndo === "op-1", undo && undo.dataset.ivUndo);
  undo.click();
  await tick(60);
  const del = requests.find((q) => q.method === "DELETE");
  ok("★ DELETE /api/interventions/op-1", !!del && /\/api\/interventions\/op-1$/.test(del.url), del && del.url);
  ok("★ 화면에서 그 기록이 빠졌다", (T.iv().get(key(D)) || []).length === 0);

  section("② [다시 시도] → source:'pc' 면 안내가 사라지고 PC 의 답이 보인다");
  ivMode = "pc";
  T.renderRest();
  w.document.querySelector("#vList [data-iv-retry]").click();
  await tick(80);
  ok("★ IV_OFFLINE 해제", T.ivOffline() === null);
  ok("★ 안내 사라짐", !w.document.getElementById("ivOffline"));
  ok("★ PC 가 답한 기록(op-7 · 유선연락)이 보인다", (T.iv().get(key(D)) || []).some((x) => x.id === "op-7") && /확인완료/.test(T.html("vList") || ""));

  section("③ 사람 카드");
  ivMode = "offline";
  await T.person("M001");
  const st = T.personIv().get("M001");
  ok("★ offline → error 문구 + source", st && st.source === "offline" && /기관 PC 가 꺼져 있어/.test(st.error || ""), JSON.stringify(st));
  ivMode = "pc";
  w.eval("PERSON_IV.delete('M001'); PERSON_OPEN.delete('M001')");
  await T.person("M001");
  const st2 = T.personIv().get("M001");
  ok("★ pc → 이력 표시(op-7)", st2 && st2.source === "pc" && st2.items.length === 1 && !st2.error, JSON.stringify(st2));
}

section("⑤ server 모드 회귀 — source 없는 응답");
{
  const { T, w, requests, respond } = open();
  respond(baseResponder({ mode: "server", classes: [CLS()], rosters: roster, extra: (req) => {
    if (req.url.includes("/api/interventions") && req.method === "GET") return { status: 200, body: { ok: true, items: [{ id: 42, classId: "c1", memberNo: "M001", sessionDate: D, action: "대면", reasons: [], recordedBy: "a@b", recordedAt: "2026-10-13T01:00:00.000Z" }] } };
    if (req.url.includes("/api/interventions/") && req.method === "DELETE") return { status: 200, body: { ok: true } };
    return null;
  } }));
  T.installAdmin([CLS()], roster);
  await tick(80);
  await T.ivLoad(D);
  T.renderRest();
  ok("★ 모드 server 그대로 · 안내 없음", T.mode() === "server" && !w.document.getElementById("ivOffline") && T.ivOffline() === null);
  ok("기록이 보인다(확인완료)", /확인완료/.test(T.html("vList") || ""));
  requests.length = 0;
  w.document.querySelector("#vList [data-iv-undo]").click();
  await tick(60);
  const del = requests.find((q) => q.method === "DELETE");
  ok("★ 숫자 id 는 숫자 그대로 → DELETE /api/interventions/42", !!del && /\/42$/.test(del.url), del && del.url);
}

done("front-pc-mode-iv-offline");
