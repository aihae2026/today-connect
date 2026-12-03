/*
 * 프론트 — 낙관적 동시성(S3, 2026-10-13 신규): 화면이 기대 버전을 보내고 409 를 받아 지금 값을 보여 주는가
 *
 * 서버 쪽 규칙은 backend-base/worker/test/concurrency-test.mjs 가 본다. 여기서는 화면이
 *   1절  출결 한 칸 저장에 baseRecordedAt(명단 이력의 기록시각)을 싣는다 · 기록이 없던 칸은 ""
 *   2절  성공하면 응답 versions 로 다음 기대 버전을 바꿔 둔다(안 그러면 내 저장과 내가 충돌한다)
 *   3절  409 면 내 값도 이전 값도 아닌 **서버의 지금 값**으로 칸을 맞추고 알린다
 *   4절  일괄 제출(putAttendance 직접 호출)은 기대 버전을 싣지 않는다(하위호환)
 *   5절  수업 저장에 baseUpdatedAt 을 싣고, 성공하면 updatedAt 을 바꿔 둔다
 *   6절  수업 저장이 409 면 최신을 다시 받아 그리고, 사람이 읽을 오류를 던진다
 *
 * 실행: node test/front-sync-conflict-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "../backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
const html = fs.readFileSync(path.join(here, "../deploy/index.html"), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

const BRIDGE = `
<script>
window.cfTest = {
  install(list, rosters){
    SERVER.on = true; SERVER.token = "tok";
    ME = { email: "adm@sample-test.or.kr" };
    SESSION = { kind: "staff", role: "adm", name: "관리자", email: "adm@sample-test.or.kr" };
    _installLoaded(_buildClassesFromData(list, (id) => rosters[id]), "server");
    return CLASSES;
  },
  classes(){ return CLASSES; },
  saveCell(ci, ri, col, next){
    const c = CLASSES[ci]; const prev = c.rows[ri].hist[col];
    c.rows[ri].hist[col] = next;
    return saveAttendanceToServer(c, ri, col, prev);
  },
  put(ci, col, rows){ return putAttendance(CLASSES[ci], col, rows); },
  dateOf(ci, col){ return sessionDateOf(CLASSES[ci], col); },
  saveClasses(){ return saveClassesToServer({ allowDelete: false }); },
  submit(){ CUR = CLASSES[0]; return submitAttendance(); },
  todayCol(){ const t = todaySheetCol(CLASSES[0]); return t ? t.j : null; },
  loadServer(){ return loadFromServer(); },
  callApi(p){ return api(p); },
};
</script>`;

function open() {
  const errors = [], alerts = [], requests = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(String((e && e.message) || e)));
  let responder = () => ({ status: 200, body: { ok: true } });
  const dom = new JSDOM(html + BRIDGE, {
    url: "https://app.example.org/sample", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.alert = (m) => alerts.push(String(m));
      w.confirm = () => true;
      w.fetch = async (url, opts = {}) => {
        const req = { url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null };
        /* 로그인 전 공개 목록 조회는 영원히 기다리게 한다 — 응답하면 CLASSES 를 공개 목록으로 갈아 끼운다. */
        if (req.url.includes("/api/public/")) return new Promise(() => {});
        /* 문자 정책 조회(loadPolicy → renderPush)도 기다리게 한다 — 응답하면 창을 닫은 뒤 그리다 죽는다. */
        if (req.url.includes("/api/sms/") || req.url.includes("/api/push/")) return new Promise(() => {});
        requests.push(req);
        const r = responder(req);
        return { ok: r.status < 400, status: r.status, json: async () => r.body };
      };
    },
  });
  return { dom, w: dom.window, T: dom.window.cfTest, errors, alerts, requests, respond: (f) => { responder = f; } };
}

const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
const WD = "일월화수목금토"[new Date(kst(0) + "T00:00:00Z").getUTCDay()];
const CLS = { id: "c1", name: "노래교실", day: WD, time: "10:00-11:00", cap: 20, recurrence: "weekly", anchorDate: "",
              updatedAt: "2026-10-01T00:00:00.000Z" };

section("1~3. 출결 한 칸");
{
  const { dom, T, errors, alerts, requests, respond } = open();
  ok("정본이 오류 없이 뜬다", errors.length === 0, errors.join(" | "));
  /* 지난주(같은 요일) 칸: M001 은 결석 기록(t0)이 있고 M002 는 기록이 없다 */
  const D = kst(-7);
  const T0 = "2026-10-06T01:00:00.000Z";
  T.install([CLS], { c1: [
    { memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: T0 }] },
    { memberNo: "M002", name: "라마바", history: [] },
  ] });
  const col = T.classes()[0]._iso.indexOf(D);
  ok("지난주 칸이 화면 열에 있다", col >= 0, JSON.stringify(T.classes()[0]._iso));

  respond((req) => ({ status: 200, body: { ok: true, saved: ["M001"], deleted: [], skipped: [], versions: { M001: "2026-10-13T02:00:00.000Z" } } }));
  await T.saveCell(0, 0, col, "출석");
  const put1 = requests.filter((r) => r.method === "PUT").pop();
  ok("★ 저장 본문에 baseRecordedAt = 명단 이력의 기록시각", put1 && put1.body.rows[0].baseRecordedAt === T0, JSON.stringify(put1 && put1.body));
  ok("★ 성공하면 다음 기대 버전을 응답 versions 로 바꿔 둔다", T.classes()[0].rows[0].histAt[D] === "2026-10-13T02:00:00.000Z",
    JSON.stringify(T.classes()[0].rows[0].histAt));

  respond(() => ({ status: 200, body: { ok: true, saved: ["M002"], deleted: [], skipped: [], versions: { M002: "x" } } }));
  await T.saveCell(0, 1, col, "출석");
  const put2 = requests.filter((r) => r.method === "PUT").pop();
  ok("기록이 없던 칸은 baseRecordedAt = \"\"", put2.body.rows[0].baseRecordedAt === "", JSON.stringify(put2.body.rows[0]));

  /* 다른 직원이 먼저 M001 을 '공결' 로 바꿨다 */
  alerts.length = 0;
  respond(() => ({ status: 409, body: { ok: false, conflict: true, error: "다른 사람이 먼저…",
    conflicts: [{ memberNo: "M001", status: "공결", recordedAt: "2026-10-13T03:00:00.000Z" }] } }));
  await T.saveCell(0, 0, col, "결석");
  const r0 = T.classes()[0].rows[0];
  ok("★ 409 면 칸을 서버의 지금 값(공결)으로 맞춘다 — 내 값(결석)도 이전 값(출석)도 아니다", r0.hist[col] === "공결", r0.hist[col]);
  ok("★ 기대 버전도 서버 값으로 바뀐다(한 번 더 누르면 저장된다)", r0.histAt[D] === "2026-10-13T03:00:00.000Z", JSON.stringify(r0.histAt));
  ok("★ 사람에게 알린다", alerts.length === 1 && alerts[0].includes("다른 분이 먼저") && alerts[0].includes("공결"), JSON.stringify(alerts));

  /* ★ 2026-10-14 검수 F6 — conflicts 가 **두 행** 와도 내 memberNo(M002) 의 행을 골라 맞춘다(첫 행이 남의 것이어도). */
  alerts.length = 0;
  respond(() => ({ status: 409, body: { ok: false, conflict: true, error: "다른 사람이 먼저…",
    conflicts: [{ memberNo: "M001", status: "출석", recordedAt: "2026-10-13T04:00:00.000Z" },
                { memberNo: "M002", status: "결석", recordedAt: "2026-10-13T04:30:00.000Z" }] } }));
  await T.saveCell(0, 1, col, "공결");
  const r1 = T.classes()[0].rows[1];
  ok("★ 2행 conflicts — 내 회원(M002)의 행으로 칸을 맞춘다(결석)", r1.hist[col] === "결석", r1.hist[col]);
  ok("★ 2행 conflicts — 기대 버전도 M002 의 recordedAt", r1.histAt[D] === "2026-10-13T04:30:00.000Z", JSON.stringify(r1.histAt));
  ok("★ 2행 conflicts — 남의 행(M001)은 건드리지 않는다(공결 그대로)", T.classes()[0].rows[0].hist[col] === "공결", T.classes()[0].rows[0].hist[col]);
  ok("★ 2행 conflicts — 안내에 내 회원 이름·서버 값", alerts.length === 1 && alerts[0].includes("라마바") && alerts[0].includes("결석"), JSON.stringify(alerts));

  section("4. 일괄 제출은 기대 버전을 싣지 않는다");
  respond(() => ({ status: 200, body: { ok: true, saved: [], deleted: [], skipped: [] } }));
  await T.put(0, col, [{ memberNo: "M001", status: "출석" }, { memberNo: "M002", status: "결석" }]);
  const put3 = requests.filter((r) => r.method === "PUT").pop();
  ok("★ 행에 baseRecordedAt 키가 아예 없다(서버가 예전처럼 받는다)", put3.body.rows.every((x) => !("baseRecordedAt" in x)), JSON.stringify(put3.body.rows));
  /* 창은 닫지 않는다 — 닫은 뒤 도는 비동기 그리기가 죽는다. 끝에서 process.exit */
}

section("5~6. 수업 저장");
{
  const { dom, T, requests, respond } = open();
  T.install([CLS, { ...CLS, id: "c2", name: "실버요가", updatedAt: "2026-10-01T00:00:00.000Z" }], { c1: [], c2: [] });
  respond((req) => req.method === "PUT"
    ? { status: 200, body: { ok: true, upserted: 2, created: [], updated: [], deleted: [], skipped: [],
        versions: { c1: "2026-10-13T05:00:00.000Z", c2: "2026-10-01T00:00:00.000Z" } } }
    : { status: 200, body: { ok: true } });
  await T.saveClasses();
  const put = requests.filter((r) => r.method === "PUT" && r.url.endsWith("/api/classes")).pop();
  ok("★ 수업마다 baseUpdatedAt 을 싣는다", put && put.body.classes.every((c) => c.baseUpdatedAt === "2026-10-01T00:00:00.000Z"), JSON.stringify(put && put.body.classes));
  ok("★ 성공하면 updatedAt 을 응답 versions 로 바꿔 둔다", T.classes()[0].updatedAt === "2026-10-13T05:00:00.000Z", T.classes()[0].updatedAt);

  /* 409 — 서버가 c1 충돌을 알리고, 다시 불러오면 c1 장소가 '3층' 이다 */
  const fresh = { ...CLS, place: "3층", updatedAt: "2026-10-13T06:00:00.000Z" };
  respond((req) => {
    if (req.method === "PUT") return { status: 409, body: { ok: false, conflict: true, error: "x", conflicts: [{ id: "c1", name: "노래교실" }] } };
    if (req.url.endsWith("/api/classes")) return { status: 200, body: { ok: true, classes: [fresh] } };
    if (req.url.includes("/roster")) return { status: 200, body: { ok: true, roster: [] } };
    return { status: 404, body: { ok: false, error: "없음" } };
  });
  let err = null;
  try { await T.saveClasses(); } catch (e) { err = e; }
  ok("★ 409 면 사람이 읽을 오류를 던진다(수업명 포함)", err && /다른 직원이 먼저 고친 수업/.test(err.message) && err.message.includes("노래교실"), err && err.message);
  ok("★ 최신을 다시 받아 그렸다(장소 3층 · 새 버전)", T.classes().length === 1 && T.classes()[0].place === "3층" && T.classes()[0].updatedAt === fresh.updatedAt,
    JSON.stringify(T.classes().map((c) => [c.id, c.place, c.updatedAt])));
  /* 창은 닫지 않는다 — 닫은 뒤 도는 비동기 그리기가 죽는다. 끝에서 process.exit */
}

section("6-b. 503 CONTROL_DOWN(컨트롤 DB 일시 오류 · sync-server 계약) — 사람 말 안내 + 화면 값 되돌리기");
{
  const { T, alerts, requests, respond } = open();
  const D = kst(-7);
  T.install([CLS], { c1: [{ memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: "2026-10-06T01:00:00.000Z" }] }] });
  const col = T.classes()[0]._iso.indexOf(D);
  const DOWN = { status: 503, body: { ok: false, code: "CONTROL_DOWN", error: "기관 모드를 확인하지 못해 저장하지 않았습니다(컨트롤 DB 일시 오류). 잠시 뒤 다시 시도하십시오." } };
  respond((req) => req.method === "GET" ? { status: 200, body: { ok: true } } : DOWN);
  alerts.length = 0;
  await T.saveCell(0, 0, col, "출석");
  ok("★ 출결 칸 — 503 CONTROL_DOWN 이면 이전 값(결석)으로 되돌린다", T.classes()[0].rows[0].hist[col] === "결석", T.classes()[0].rows[0].hist[col]);
  ok("★ 출결 칸 — 안내 '서버가 잠시 응답하지 않습니다. 잠시 후 다시 저장해 주십시오.'",
    alerts.length === 1 && alerts[0].includes("서버가 잠시 응답하지 않습니다. 잠시 후 다시 저장해 주십시오.") && alerts[0].includes("되돌렸습니다"), JSON.stringify(alerts));
  ok("기대 버전은 그대로(서버가 아무것도 안 썼다)", T.classes()[0].rows[0].histAt[D] === "2026-10-06T01:00:00.000Z", JSON.stringify(T.classes()[0].rows[0].histAt));
  let err = null;
  try { await T.saveClasses(); } catch (e) { err = e; }
  ok("★ 수업 저장 — 같은 문구로 던진다(409 분기를 타지 않는다)", err && err.status === 503 && err.message === "서버가 잠시 응답하지 않습니다. 잠시 후 다시 저장해 주십시오.", err && err.message);
  ok("수업 저장 503 — 다시 불러오지 않았다(화면 유지)", T.classes().length === 1 && requests.filter((r) => r.method === "GET" && r.url.endsWith("/api/classes")).length === 0);
}

section("7. 일괄 제출 뒤 같은 열 한 칸 저장 — 거짓 409 가 나지 않게 기대 버전을 갱신한다");
{
  const { dom, T, requests, respond } = open();
  const D = kst(0);
  T.install([CLS], { c1: [
    { memberNo: "M001", name: "가나다", history: [{ sessionDate: D, status: "결석", recordedAt: "2026-10-13T00:00:00.000Z" }] },
    { memberNo: "M002", name: "라마바", history: [] },
  ] });
  const j = T.todayCol();
  ok("오늘 칸이 있다", j !== null, String(j));
  respond((req) => req.method === "PUT"
    ? { status: 200, body: { ok: true, saved: ["M001", "M002"], deleted: [], skipped: [],
        versions: { M001: "2026-10-13T09:00:00.001Z", M002: "2026-10-13T09:00:00.001Z" } } }
    : { status: 200, body: { ok: true } });
  await T.submit();
  const sub = requests.filter((r) => r.method === "PUT").pop();
  ok("일괄 제출은 기대 버전을 싣지 않는다", sub && sub.body.rows.every((x) => !("baseRecordedAt" in x)), JSON.stringify(sub && sub.body.rows));
  await T.saveCell(0, 0, j, "출석");
  const one = requests.filter((r) => r.method === "PUT").pop();
  ok("★ 제출 뒤 한 칸 저장의 기대 버전 = 제출 응답 versions(옛 값이면 서버가 거짓 409 를 준다)",
    one.body.rows[0].baseRecordedAt === "2026-10-13T09:00:00.001Z", JSON.stringify(one.body.rows[0]));
  ok("기록 없던 M002 도 제출 응답 버전으로 바뀌었다", T.classes()[0].rows[1].histAt[D] === "2026-10-13T09:00:00.001Z",
    JSON.stringify(T.classes()[0].rows[1].histAt));
  /* 창은 닫지 않는다 — 닫은 뒤 도는 비동기 그리기가 죽는다. 끝에서 process.exit */
}

section("8. 서버가 실패해 사본(fromCache)으로 그렸으면 loadFromServer 는 false");
{
  const { dom, w, T, respond } = open();
  T.install([CLS], { c1: [] });
  w.tcSyncFetch = async (name) => name.endsWith("::classes")
    ? { changed: false, fromCache: true, data: { ok: true, classes: [CLS] } }
    : { changed: false, fromCache: true, data: { ok: true, roster: [] } };
  respond(() => ({ status: 503, body: { ok: false, error: "점검 중" } }));
  const r = await T.loadServer();
  ok("★ fromCache 면 false(\"서버에서 불러왔다\" 로 치지 않는다)", r === false, String(r));
  ok("사본으로는 그렸다", T.classes().length === 1 && T.classes()[0].id === "c1");
  w.tcSyncFetch = async () => ({ changed: true, fromCache: false, data: { ok: true, classes: [CLS], roster: [] } });
  ok("대조군 — 서버 응답이면 true", (await T.loadServer()) === true);
  /* 닫지 않는다 — loadFromServer 뒤 비동기 그리기(푸시 상태 등)가 닫힌 창에서 돌다 죽는다. 끝에서 process.exit. */
}

section("9. 로그인 만료가 확정되면 이 기기의 실명 사본을 지운다");
{
  const { dom, w, T, respond } = open();
  T.install([CLS], { c1: [] });
  const calls = [];
  w.tcSyncClear = async (e) => { calls.push(e); return 3; };
  respond(() => ({ status: 401, body: { ok: false, error: "토큰이 만료되었습니다" } }));
  let err = null;
  try { await T.callApi("/api/classes"); } catch (e) { err = e; }
  await new Promise((r) => setTimeout(r, 20));
  ok("만료 안내 오류를 던진다", err && /만료/.test(err.message), err && err.message);
  ok("★ 그 사용자 사본 청소를 불렀다", calls.length === 1 && calls[0] === "adm@sample-test.or.kr", JSON.stringify(calls));
  calls.length = 0;
  respond(() => ({ status: 403, body: { ok: false, error: "관리자 권한이 필요합니다" } }));
  try { await T.callApi("/api/classes"); } catch (e) {}
  await new Promise((r) => setTimeout(r, 20));
  ok("대조군 — 만료가 아닌 403 에서는 지우지 않는다", calls.length === 0, JSON.stringify(calls));
  /* 8절과 같은 이유로 닫지 않는다 */
}

console.log(`\n${fail ? "✗" : "✓"} front-sync-conflict: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
