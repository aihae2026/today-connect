/*
 * PC 원본 모드 — 연결 분석 화면의 응답 변화(설계안 §6-4 · analysis-adapt 보고 기준, 2026-10-14)
 *
 *  server 모드: result 에 attendanceSnapshot 이 빠지고 month·termId·source:'server' 가 들어와도 renderAnalysisResult 는 그대로 —
 *              상태줄은 "YYYY-MM 월말 기준"(month 가 있을 때) · 없으면 종전 asOf
 *  pc 모드:    POST /api/analysis/run → 202 {ok, requested:true, source:'pc', result} → "기관 PC 에 계산을 요청했습니다" + 기존 결과 표시
 *              대처/피드백 POST 가 404(runId 가 낡음) → "결과가 새로 바뀌었습니다 — 다시 불러오기" 안내
 *
 * 실행: node test/front-pc-mode-analysis-test.mjs
 */
import { open, baseResponder, CLS, makeOk, tick } from "./front-pc-mode-_harness.mjs";

const { ok, section, done } = makeOk();
const roster = { c1: [{ memberNo: "M001", name: "가나다", history: [] }] };
const result = (over = {}) => ({ runId: "run-1", asOf: "2026-10-13", analyzedMembers: 1, mode: "ai", month: "2026-09", termId: "t1", source: "server",
  items: [{ memberNo: "M001", priority: "first", explanation: "결석이 이어집니다", metrics: { present: 2, absent: 3, excused: 0, days: null } }],
  actions: [], feedback: [], ...over });

section("server 모드 — 새 키(month·termId·source)가 와도 화면은 그대로 · '월말 기준' 표기");
{
  const { T, w, errors, respond } = open();
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  respond(baseResponder({ mode: "server", classes: [CLS()], rosters: roster, extra: (req) => {
    if (req.url.endsWith("/api/analysis/recommendations")) return { status: 200, body: { ok: true, result: result() } };
    if (req.url.endsWith("/api/analysis/run")) return { status: 200, body: { ok: true, result: result({ runId: "run-2" }) } };
    return null;
  } }));
  T.installAdmin([CLS()], roster);
  await T.analysis(false);
  ok("★ 결과가 그려졌다(1명 · 설명문)", T.text("connectionCount") === "1명" && /결석이 이어집니다/.test(w.document.getElementById("analysisResults").textContent));
  ok("★ 상태줄 '2026-09 월말 기준'", /^2026-09 월말 기준 · 1명 분석 · 1명 추천 · AI 근거 정리$/.test(T.text("analysisStatus") || ""), T.text("analysisStatus"));
  ok("모드는 server 그대로", T.mode() === "server");
  await T.analysis(true);
  ok("★ [갱신] 은 종전처럼 결과를 바로 갈아 끼운다(요청 안내 없음)", T.analysisResult().runId === "run-2" && !/기관 PC 에 계산을 요청/.test(T.text("analysisStatus") || ""), T.text("analysisStatus"));
  /* month 없는 옛 응답 → asOf 표기(회귀) */
  respond(baseResponder({ mode: "server", classes: [CLS()], rosters: roster, extra: (req) => {
    if (req.url.endsWith("/api/analysis/recommendations")) { const r = result(); delete r.month; return { status: 200, body: { ok: true, result: r } }; }
    return null;
  } }));
  await T.analysis(false);
  ok("★ month 가 없으면 종전 'asOf 기준'", /^2026-10-13 기준/.test(T.text("analysisStatus") || ""), T.text("analysisStatus"));
}

section("pc 모드 — [갱신] = PC 에 요청(202) · 404 는 다시 불러오기 안내");
{
  const { T, w, requests, respond } = open();
  let actionStatus = 200;
  respond(baseResponder({ mode: "pc", classes: [CLS()], rosters: roster, extra: (req) => {
    if (req.url.endsWith("/api/analysis/recommendations")) return { status: 200, body: { ok: true, result: result({ source: "pc" }) } };
    if (req.url.endsWith("/api/analysis/run")) return { status: 202, body: { ok: true, requested: true, source: "pc", result: result({ source: "pc" }) } };
    if (req.url.endsWith("/api/analysis/action")) return actionStatus === 200 ? { status: 200, body: { ok: true, source: "pc" } } : { status: 404, body: { ok: false, error: "이력 없음", code: "RUN_NOT_FOUND" } };
    if (req.url.endsWith("/api/analysis/feedback")) return { status: 404, body: { ok: false, error: "이력 없음" } };
    return null;
  } }));
  T.installAdmin([CLS()], roster);
  await T.analysis(true);
  ok("★ 202 requested → 안내 + 기존 결과 표시", /기관 PC 에 계산을 요청했습니다/.test(T.text("analysisStatus") || "") && /2026-09 월말/.test(T.text("analysisStatus") || "") && T.text("connectionCount") === "1명", T.text("analysisStatus"));
  ok("★ source:'pc' 로 모드를 알았다", T.mode() === "pc");
  ok("버튼이 다시 눌린다", !w.document.getElementById("analysisRun").disabled);

  /* 대처 기록 — 성공 */
  const btn = w.document.querySelector("#analysisResults button.btn");
  ok("대처 기록 버튼이 있다", !!btn);
  btn.click(); await tick(60);
  ok("★ pc 모드 대처 POST 성공 → 기록됨", /대처를 기록했습니다/.test(T.text("analysisStatus") || "") && requests.some((q) => q.url.endsWith("/api/analysis/action") && q.body.runId === "run-1"), T.text("analysisStatus"));
  /* 대처 기록 — 404(runId 낡음) */
  actionStatus = 404;
  const sel = w.document.querySelector("#analysisResults select.fld"); sel.value = "대면";
  btn.click(); await tick(60);
  ok("★ 404 → '결과가 새로 바뀌었습니다 — 다시 불러오기' 안내", /결과가 새로 바뀌었습니다/.test(T.text("analysisStatus") || "") && /다시 불러온/.test(T.text("analysisStatus") || ""), T.text("analysisStatus"));
  /* 피드백 404 */
  const fb = [...w.document.querySelectorAll("#analysisResults select.fld")].pop();
  fb.value = "needed"; fb.dispatchEvent(new w.Event("change")); await tick(60);
  ok("★ 피드백 404 도 같은 안내 · 선택값 원복", /결과가 새로 바뀌었습니다/.test(T.text("analysisStatus") || "") && fb.value === "", fb.value);
  /* 요청만 있고 저장된 결과가 없는 기관 */
  respond(baseResponder({ mode: "pc", classes: [CLS()], rosters: roster, extra: (req) => {
    if (req.url.endsWith("/api/analysis/run")) return { status: 202, body: { ok: true, requested: true, source: "pc", result: null } };
    return null;
  } }));
  w.eval("analysisResult = null");
  await T.analysis(true);
  ok("★ result:null 이면 '아직 저장된 결과가 없습니다'", /아직 저장된 결과가 없습니다/.test(T.text("analysisStatus") || ""), T.text("analysisStatus"));
}

done("front-pc-mode-analysis");
