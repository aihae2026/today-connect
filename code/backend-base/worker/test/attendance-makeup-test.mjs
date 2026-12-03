/*
 * 같은 주 보강 — 출결 유일 키 (등록, 회차, 날짜) (2026-11-11, 전문가 피드백 1-1 후속).
 *
 * 예전: UNIQUE(enrollment_id, round_no) 라 매주 수업의 같은 주 보강은 정규 회차와 번호가 같아
 *       관리자가 아니면 403(PAST_ROUND), 관리자면 정규 기록을 덮었다.
 * 지금: 정규·보강 기록이 둘 다 따로 남는다. 과거 보호(관리자가 아니면 다른 날짜 행을 못 고치고 못 지움)는 그대로.
 *
 * 보는 것
 *   A. 같은 주 정규+보강 둘 다 저장 — 강사·담당자(직원)·관리자 각각, 서로 덮어쓰지 않음
 *   B. 관리자: 지난주 정규·보강 둘 다 API 로 쓰고 하나만 고쳐도 다른 하나 그대로 · 날짜 지정 삭제는 그 날짜만
 *   C. 과거 보호 — 관리자가 아니면 다른 날짜 행 저장·삭제 403(행 그대로) · 오늘 날짜 + 지난 회차 400
 *   D. 명단(roster) — 관리자는 두 기록 다, 강사·직원은 오늘 것만
 *   E. 내보내기(/api/export/attendance · attendance-keys) — 두 행 · 두 날짜 키
 *   F. 자동 결석 알림 후보(직원 푸시)는 날짜 단위 — 보강 날짜의 결석만
 *   G. 출석률·결석 판정(분석 입력) — 한 회차 두 기록은 회차 단위 대표(출석 > 공결 > 결석 > 미기록)
 *   H. PC 원본 — push(attendance.set/clear)가 날짜 키로 따로 · 받은편지함 사건 날짜 키 · 부트스트랩 이관(agent 원본) 끝까지(건수·해시·done)
 *   I. 날짜 없는 옛 행(NULL) — 그대로 남고, 관리자 삭제만 함께 치운다
 *
 * 실행: cd backend-base/worker && node test/attendance-makeup-test.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setup, harness, kst, TODAY } from "./pcsync-helpers.mjs";
import { issueSessionToken, issueClassPass } from "../src/auth.js";
import { buildInput, mergeRounds } from "../src/analysis-projection.js";

const { ok, section, done } = harness();
const T = await setup();
const { env, insts, setMode, getMode, call, seed, outbox, count } = T;

const roundNoOf = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;
};
const ROUND = roundNoOf(TODAY);
/* 같은 회차의 다른 날(정규 수업일 역할). 지난날을 먼저 찾고, 오늘이 회차 첫날이면 같은 주 뒷날로(심기만 한다). */
const SAME = [-1, -2, -3, -4, -5, -6, 1, 2, 3, 4, 5, 6].map((d) => kst(d)).find((d) => roundNoOf(d) === ROUND);
const SAME_PAST = SAME < TODAY;
/* 지난주 회차의 두 날(관리자 시험용 — 둘 다 과거) */
const LW_ROUND = ROUND - 1;
const LW = [-13, -12, -11, -10, -9, -8, -7, -6, -5, -4, -3, -2, -1].map((d) => kst(d)).filter((d) => roundNoOf(d) === LW_ROUND);
const LW_A = LW[0], LW_B = LW[2];

await seed("sample", {
  classes: [{ id: "w1", name: "정규반" }, { id: "w2", name: "옆반" }],
  members: [
    { no: "M001", name: "김가나" }, { no: "M002", name: "이다라" }, { no: "M003", name: "박마바" },
    { no: "M004", name: "최사아" }, { no: "M005", name: "정자차" },
  ],
  enrollments: [
    { classId: "w1", no: "M001" }, { classId: "w1", no: "M002" }, { classId: "w1", no: "M003" },
    { classId: "w1", no: "M004" }, { classId: "w1", no: "M005" },
  ],
});
const raw = insts.sample.db._raw;
const enrId = (no) => raw.prepare("SELECT id FROM enrollments WHERE class_id = 'w1' AND member_no = ?").get(no).id;
const rowAt = (no, date) => raw.prepare("SELECT round_no, session_date, status, recorded_at, recorded_by, row_version FROM attendance WHERE enrollment_id = ? AND session_date = ?").get(enrId(no), date) || null;
const rowsOfRound = (no, round) => raw.prepare("SELECT session_date, status FROM attendance WHERE enrollment_id = ? AND round_no = ? ORDER BY session_date").all(enrId(no), round);
const plant = (no, round, date, status, by = "reg@seed") => raw.prepare(
  "INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by) VALUES (?,?,?,?,?,?)",
).run(enrId(no), round, date, status, "2026-01-01T00:00:00.000Z", by);

const staff = await issueSessionToken(env, { email: "staff@sample-test.or.kr", name: "직원", provider: "test" });
raw.prepare("INSERT INTO instructor_codes (class_id, code) VALUES ('w1', '135791')").run();
const tch = await issueClassPass(env, { instId: insts.sample.id, slug: "sample", classId: "w1", className: "w1", tch: "강사", by: "", code: "135791" });
const put = (token, body) => call("PUT", "/api/attendance", { headers: { Authorization: "Bearer " + token }, body });
const putAdm = (body) => call("PUT", "/api/attendance", { auth: "adm:sample", body });
const roster = (token) => call("GET", "/api/classes/w1/roster", token ? { headers: { Authorization: "Bearer " + token } } : { auth: "adm:sample" });

ok(`준비: 같은 회차 다른 날 ${SAME} · 지난주 ${LW_A}/${LW_B}`, !!SAME && SAME !== TODAY && LW_A && LW_B && roundNoOf(LW_A) === roundNoOf(LW_B));

/* ════════════════════════════════════════════════════════════════════════ */
section("A. 같은 주 정규 + 보강 — 둘 다 따로 남는다(강사·직원·관리자)");
for (const [who, no, send] of [["강사", "M001", (b) => put(tch, b)], ["직원", "M002", (b) => put(staff, b)], ["관리자", "M003", putAdm]]) {
  plant(no, ROUND, SAME, "결석");
  const r = await send({ classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: no, status: "출석" }] });
  ok(`${who}: 오늘 보강 저장 200`, r.status === 200 && r.json.saved?.includes(no), JSON.stringify(r.json));
  const both = rowsOfRound(no, ROUND);
  ok(`${who}: 같은 회차에 두 행(정규 ${SAME} · 보강 ${TODAY})`, both.length === 2 && both.some((x) => x.session_date === SAME) && both.some((x) => x.session_date === TODAY), JSON.stringify(both));
  const reg = rowAt(no, SAME);
  ok(`${who}: 정규 행을 덮지 않았다(상태·기록자·버전 그대로)`, reg.status === "결석" && reg.recorded_by === "reg@seed" && reg.row_version === 1, JSON.stringify(reg));
  ok(`${who}: 보강 행은 오늘·이 회차·출석`, rowAt(no, TODAY)?.status === "출석" && rowAt(no, TODAY)?.round_no === ROUND);
  /* 보강 칸을 다시 고쳐도 보강 행만 바뀐다 */
  const r2 = await send({ classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: no, status: "공결" }] });
  ok(`${who}: 보강 칸 고치기 → 보강 행만(정규 그대로)`, r2.status === 200 && rowAt(no, TODAY)?.status === "공결" && rowAt(no, TODAY)?.row_version === 2 && rowAt(no, SAME)?.status === "결석", JSON.stringify(r2.json));
  ok(`${who}: versions 는 보강 행의 기록시각`, r2.json.versions?.[no] === rowAt(no, TODAY).recorded_at, JSON.stringify(r2.json.versions));
}
{
  /* S3 기대 버전 — 보강 칸의 기대 버전은 보강 행 기준(정규 행 시각과 섞이지 않음) */
  const at = rowAt("M001", TODAY).recorded_at;
  let r = await put(tch, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석", baseRecordedAt: "2026-01-01T00:00:00.000Z" }] });
  ok("강사: 정규 행의 시각을 기대 버전으로 → 409(보강 행 기준)", r.status === 409, JSON.stringify(r.json));
  r = await put(tch, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석", baseRecordedAt: at }] });
  ok("강사: 보강 행 시각을 기대 버전으로 → 200", r.status === 200 && rowAt("M001", TODAY)?.status === "출석" && rowAt("M001", SAME)?.status === "결석", JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("B. 관리자 — 지난주 정규·보강을 둘 다 쓰고, 하나만 고치거나 지운다");
{
  let r = await putAdm({ classId: "w1", roundNo: LW_ROUND, sessionDate: LW_A, rows: [{ memberNo: "M004", status: "결석" }] });
  ok("관리자: 지난주 정규 저장 200", r.status === 200, JSON.stringify(r.json));
  r = await putAdm({ classId: "w1", roundNo: LW_ROUND, sessionDate: LW_B, rows: [{ memberNo: "M004", status: "출석" }] });
  ok("관리자: 같은 회차 보강 저장 200 · 두 행", r.status === 200 && rowsOfRound("M004", LW_ROUND).length === 2, JSON.stringify(rowsOfRound("M004", LW_ROUND)));
  r = await putAdm({ classId: "w1", roundNo: LW_ROUND, sessionDate: LW_A, rows: [{ memberNo: "M004", status: "공결" }] });
  ok("관리자: 정규만 정정 → 보강 그대로", r.status === 200 && rowAt("M004", LW_A)?.status === "공결" && rowAt("M004", LW_B)?.status === "출석");
  r = await putAdm({ classId: "w1", roundNo: LW_ROUND, sessionDate: LW_B, rows: [{ memberNo: "M004", status: "" }] });
  ok("관리자: 보강만 삭제 → 정규 그대로", r.status === 200 && rowAt("M004", LW_B) === null && rowAt("M004", LW_A)?.status === "공결");
  r = await putAdm({ classId: "w1", roundNo: LW_ROUND, sessionDate: LW_B, rows: [{ memberNo: "M004", status: "출석" }] });
  ok("관리자: 보강 다시 저장 200", r.status === 200 && rowsOfRound("M004", LW_ROUND).length === 2);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("C. 과거 보호 — 관리자가 아니면 다른 날짜 행을 고치거나 지울 수 없다");
for (const [who, tok] of [["직원", staff], ["강사", tch]]) {
  const before = JSON.stringify(rowAt("M004", LW_A));
  let r = await put(tok, { classId: "w1", roundNo: LW_ROUND, sessionDate: LW_A, rows: [{ memberNo: "M004", status: "출석" }] });
  ok(`${who}: 지난 날짜 저장 403`, r.status === 403, JSON.stringify(r.json));
  r = await put(tok, { classId: "w1", roundNo: LW_ROUND, sessionDate: LW_A, rows: [{ memberNo: "M004", status: "" }] });
  ok(`${who}: 지난 날짜 삭제 403`, r.status === 403, JSON.stringify(r.json));
  r = await put(tok, { classId: "w1", roundNo: LW_ROUND, sessionDate: TODAY, rows: [{ memberNo: "M004", status: "" }] });
  ok(`${who}: 오늘 날짜 + 지난 회차 번호 400`, r.status === 400 && r.json?.code === "ROUND_MISMATCH", JSON.stringify(r.json));
  ok(`${who}: 지난 행 그대로`, JSON.stringify(rowAt("M004", LW_A)) === before && rowAt("M004", LW_B)?.status === "출석");
  if (SAME_PAST) {
    r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: SAME, rows: [{ memberNo: "M001", status: "출석" }] });
    ok(`${who}: 같은 주 정규 날짜(${SAME})로 저장 403 · 정규 행 그대로`, r.status === 403 && rowAt("M001", SAME)?.status === "결석", JSON.stringify(r.json));
  }
  r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M005", status: "결석" }] });
  ok(`${who}: 오늘 저장은 된다`, r.status === 200 && rowAt("M005", TODAY)?.status === "결석");
  r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M005", status: "" }] });
  ok(`${who}: 오늘 삭제는 된다(오늘 행만)`, r.status === 200 && rowAt("M005", TODAY) === null);
}
{
  plant("M005", ROUND, SAME, "출석");
  const r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M005", status: "" }] });
  ok("직원: 오늘 삭제 요청은 같은 회차 정규 행을 지우지 않는다", r.status === 200 && rowAt("M005", SAME)?.status === "출석", JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("D. 명단(roster) — 두 기록이 날짜로 따로 내려간다");
{
  const a = await roster(null);
  const h = a.json.roster.find((m) => m.memberNo === "M001").history.filter((x) => x.roundNo === ROUND);
  ok("관리자: 한 회차에 두 이력(날짜 다름)", a.status === 200 && h.length === 2 && new Set(h.map((x) => x.sessionDate)).size === 2, JSON.stringify(h));
  const t = await roster(tch);
  const ht = t.json.roster.find((m) => m.memberNo === "M001").history;
  ok("강사: 오늘 이력만(보강 1건)", t.status === 200 && ht.length === 1 && ht[0].sessionDate === TODAY && ht[0].status === "출석", JSON.stringify(ht));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("E. 내보내기 — /api/export/attendance · attendance-keys");
{
  const H = { headers: { Authorization: "Bearer " + insts.sample.key } };
  const ex = await call("GET", "/api/export/attendance?since=1970-01-01T00:00:00.000Z", H);
  const m1 = (ex.json?.rows || []).filter((x) => x.회원번호 === "M001" && x.회차 === ROUND);
  ok("export: 같은 회차 두 줄(날짜 다름)", ex.status === 200 && m1.length === 2 && new Set(m1.map((x) => x.날짜)).size === 2, JSON.stringify(m1));
  const from = [LW_A, SAME, TODAY].sort()[0];
  const keys = await call("GET", `/api/export/attendance-keys?from=${from}`, H);
  const kd = (keys.json?.keys || []).filter((k) => (k.memberNo ?? k.m ?? k.회원번호) === "M004" || JSON.stringify(k).includes("M004"));
  ok("attendance-keys: 지난주 두 날짜가 각각 키로", keys.status === 200 && [LW_A, LW_B].every((d) => JSON.stringify(kd).includes(d)), JSON.stringify(keys.json).slice(0, 400));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("F. 자동 결석 알림 후보는 날짜 단위 — 보강 날짜의 결석만");
{
  const { notifyStaffAbsence } = await import("../src/push.js");
  const { dbFor } = await import("../src/db.js");
  const wdb = dbFor(env, { instId: insts.sample.id, slug: "sample" }).db;
  raw.prepare("UPDATE sms_policy SET staff_push_on = 1 WHERE id = 1").run();
  /* 구독 기기가 없으면 '결석 명단' 이 정해진 뒤 '기기 없음' 으로 끝난다 — 명단 판정만 본다 */
  const today = await notifyStaffAbsence(env, wdb, { classId: "w1", sessionDate: TODAY });
  ok("오늘(보강) — 결석 없음(보강 출석·공결뿐)", /결석이 없습니다/.test(today.reason || ""), JSON.stringify(today));
  if (SAME_PAST) {
    const reg = await notifyStaffAbsence(env, wdb, { classId: "w1", sessionDate: SAME });
    ok("정규 날짜 — 그 날 결석은 그 날 것으로 남는다(보강과 섞이지 않음)", !/결석이 없습니다/.test(reg.reason || ""), JSON.stringify(reg));
  }
}

/* ════════════════════════════════════════════════════════════════════════ */
section("G. 출석률·결석 판정 — 한 회차 두 기록은 회차 단위 대표 하나");
{
  const base = { institutionName: "시험", asOf: "2026-09-30", periodDays: 56, history: [], scheduled: [], windows: [] };
  const r = (m, c, n, d, s) => ({ member_no: m, class_id: c, round_no: n, session_date: d, status: s });
  const metrics = (rows) => buildInput({ ...base, rows }).input.items[0].metrics;
  let m = metrics([r("A1", "c1", 37, "2026-09-14", "결석"), r("A1", "c1", 37, "2026-09-17", "출석")]);
  ok("정규 결석 + 보강 출석 = 그 회차 출석 1 · 결석 0", m.present === 1 && m.absent === 0, JSON.stringify(m));
  m = metrics([r("A1", "c1", 36, "2026-09-07", "결석"), r("A1", "c1", 37, "2026-09-14", "결석"), r("A1", "c1", 37, "2026-09-16", "결석"), r("A1", "c1", 38, "2026-09-21", "결석")]);
  ok("둘 다 결석 = 결석 1회 · 연속 결석은 회차로 3", m.absent === 3 && m.consecutive === 3 && m.lastAbsence === "2026-09-21", JSON.stringify(m));
  m = metrics([r("A1", "c1", 37, "2026-09-14", "결석"), r("A1", "c1", 37, "2026-09-15", "공결")]);
  ok("결석 + 공결 = 공결", m.excused === 1 && m.absent === 0, JSON.stringify(m));
  const plain = [r("A1", "c1", 36, "2026-09-07", "결석"), r("A1", "c1", 37, "2026-09-14", "출석")];
  ok("겹치는 회차가 없으면 입력이 그대로(예전 해시 유지)", mergeRounds(plain).length === 2 && mergeRounds(plain).every((x, i) => x === plain[i]));
  let threw = "";
  try { buildInput({ ...base, rows: [r("A1", "c1", 37, "2026-09-14", "출석"), r("A1", "c1", 37, "2026-09-16", "지각")] }); } catch (e) { threw = e.message; }
  ok("모르는 상태는 합치지 않고 예전처럼 거절", threw === "ANALYSIS_INVALID_SOURCE", threw);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("H. PC 원본 — push · 받은편지함 · 부트스트랩 이관 끝까지");
{
  /* H-1 받은편지함(웹 저장 → PC 사건): 같은 주 보강 사건 키는 보강 날짜(M002 정규 행은 A 에서 심었다) */
  setMode("sample", "pc", "inst-sample");
  const b0 = count("sample", "pc_outbox");
  const r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "결석" }] });
  const ob = outbox("sample").slice(b0);
  ok("pc 모드 웹 저장: 사건 1건 · 키 = 보강 날짜 · 상태 = 결석", r.status === 200 && ob.length === 1 && ob[0].key === `w1|M002|${TODAY}` && JSON.parse(ob[0].payload).status === "결석", JSON.stringify(ob));
  ok("pc 모드 웹 저장: 정규 행 그대로", rowAt("M002", SAME)?.status === "결석" && rowAt("M002", SAME)?.recorded_by === "reg@seed");

  /* H-2 PC push(attendance.set/clear) — 보강 날짜 키로 따로 */
  const pc = (method, url, body) => call(method, url, { auth: "pc:sample", body });
  const uuid = () => crypto.randomUUID();
  let p = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `w1|M005|${TODAY}`, payload: { roundNo: ROUND, status: "출석", recordedBy: "pc-user" } }] });
  ok("push set(보강 날짜) applied · 정규 행 그대로", p.status === 200 && p.json.results[0].status === "applied" && rowAt("M005", TODAY)?.status === "출석" && rowAt("M005", SAME)?.status === "출석" && rowAt("M005", SAME)?.recorded_by === "reg@seed", JSON.stringify(p.json));
  p = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.set", key: `w1|M005|${TODAY}`, payload: { roundNo: ROUND, status: "결석", recordedBy: "pc-user" } }] });
  ok("push set 다시 → 보강 행만 결석 · 정규 그대로", p.status === 200 && rowAt("M005", TODAY)?.status === "결석" && rowAt("M005", SAME)?.status === "출석", JSON.stringify(p.json));
  p = await pc("POST", "/api/pc/push", { ops: [{ opId: uuid(), kind: "attendance.clear", key: `w1|M005|${TODAY}`, payload: { roundNo: ROUND } }] });
  ok("push clear(보강 날짜) → 보강 행만 지움 · 정규 그대로", p.status === 200 && rowAt("M005", TODAY) === null && rowAt("M005", SAME)?.status === "출석", JSON.stringify(p.json));
  setMode("sample", "server");
}
{
  /* H-3 부트스트랩 이관 끝까지: 서버(같은 회차 두 행) → agent PC 원본(SQLite) → 건수·해시 대조 → done → 서버 모드 pc */
  const { openStore } = await import("../../../agent/src/pc/store/index.mjs");
  const { createBootstrapClient, runBootstrap } = await import("../../../agent/src/pc/migration/index.mjs");
  const start = await call("POST", "/api/admin/pc-mode/start", { auth: "adm:sample", body: {} });
  ok("전환 시작 200 · 승인 코드", start.status === 200 && /^\d{8}$/.test(start.json?.approvalCode || ""), JSON.stringify(start.json));
  const fetchImpl = (url, init) => T.app.request(url.replace(/^https:\/\/api\.test/, ""), init, env);
  const client = createBootstrapClient({ baseUrl: "https://api.test", syncKey: insts.sample.key, pcInstallId: "inst-sample", approvalCode: start.json.approvalCode, fetchImpl, retries: 0 });
  const store = openStore(":memory:", "sample");
  let report = null, err = null;
  try { report = await runBootstrap({ store, client, dryRun: true }); } catch (e) { err = e; }
  const serverN = count("sample", "attendance");
  ok("이관 대조 통과(건수·해시·DB 재확인 불일치 0)", !err && report && report.mismatches.length === 0, err ? `${err.code} ${JSON.stringify(err.detail?.mismatches || err.message)}` : "");
  ok(`이관 출결 건수 = 서버 ${serverN}건(같은 회차 두 행이 PC 에 둘 다)`, report?.received?.attendance === serverN && store.counts().attendance === serverN, `${report?.received?.attendance} / pc ${store.counts().attendance}`);
  const pcRows = store.attendanceRows({ scope: "all", includeEnded: true }).filter((x) => x.memberNo === "M001" && x.roundNo === ROUND);
  ok("PC 원본: M001 같은 회차 두 행(정규·보강)", pcRows.length === 2 && pcRows.some((x) => x.sessionDate === TODAY) && pcRows.some((x) => x.sessionDate === SAME), JSON.stringify(pcRows));
  const d = report ? await call("POST", "/api/pc/bootstrap/done", { auth: "pc:sample", body: { code: start.json.approvalCode, counts: report.received, hashes: report.hashes, seq: report.inboxSeq ?? 0, backupAt: new Date().toISOString() } }) : { status: 0 };
  ok("done 200 · 서버 해시와 일치 · 기관 모드 pc", d.status === 200 && getMode("sample").data_mode === "pc", JSON.stringify(d.json));
  store.close();
  setMode("sample", "server");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("I. 날짜 없는 옛 행(NULL) — 그대로 남고 관리자 삭제만 치운다");
{
  raw.prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?, ?, NULL, '결석')").run(enrId("M003"), 2);
  raw.prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?, ?, NULL, '출석')").run(enrId("M003"), 3);
  ok("NULL 날짜 행은 회차마다 따로 들어간다(옛 데이터 모양)", raw.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date IS NULL").get().n === 2);
  let r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M003", status: "출석" }] });
  ok("직원 오늘 저장은 NULL 행을 건드리지 않는다", r.status === 200 && raw.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date IS NULL AND enrollment_id = ?").get(enrId("M003")).n === 2);
  const d2 = "2026-01-08";   /* 회차 2 의 날 */
  r = await putAdm({ classId: "w1", roundNo: 2, sessionDate: d2, rows: [{ memberNo: "M003", status: "" }] });
  ok("관리자: 그 회차 삭제 → NULL 행도 함께 지운다(다른 회차 NULL 행은 그대로)", r.status === 200
    && raw.prepare("SELECT COUNT(*) n FROM attendance WHERE enrollment_id = ? AND round_no = 2").get(enrId("M003")).n === 0
    && raw.prepare("SELECT COUNT(*) n FROM attendance WHERE enrollment_id = ? AND round_no = 3 AND session_date IS NULL").get(enrId("M003")).n === 1, JSON.stringify(r.json));
}

done("attendance-makeup");
