/*
 * 외부 보안검토 [1-1] — 관리자가 아닌 출결 저장이 지난 회차를 고치거나 지우지 못한다 (2026-10-29).
 *
 * 예전 결함: 날짜는 "오늘" 인지만 보고 roundNo 는 받은 값을 그대로 써서, 강사 출입증·직원이
 *   { sessionDate: 오늘, roundNo: 지난 회차 } 를 보내면 ON CONFLICT 가 지난 행을 덮고 날짜까지 오늘로
 *   옮겼다. 빈 상태(삭제)로는 지난 행을 지웠다. PC 원본 모드면 그 어긋난 사건이 받은편지함에도 실렸다.
 *
 * 보는 것:
 *   A. 회차·날짜 불일치 → 400 (직원·강사), 지난 행 그대로
 *   B. 이 회차 번호에 다른 날짜 행이 있어도(같은 주 정규 기록) 오늘 기록은 **따로** 저장·삭제된다 — 다른 날짜 행은 그대로
 *      (2026-11-11 유일 키 (등록, 회차, 날짜) — 예전 단언 "저장 403 · 삭제 403" 을 바꿨다. 보고서에 적음)
 *   C. 관리자는 지난 회차 정정이 그대로 된다
 *   D. 다른 주 보강(정규 요일이 아닌 날)은 저장된다
 *   E. daily 수업 — 서버 재계산 그대로, 지난 날짜 행 보존
 *   F. 격주 수업 — 같은 공식, 불일치 400
 *   G. S3 낙관적 동시성(baseRecordedAt)은 그대로
 *   H. PC 원본 모드 — 403·400 이면 사건도 0
 *
 * 실행: cd backend-base/worker && node test/attendance-past-round-test.mjs
 */
import { setup, harness, kst, TODAY } from "./pcsync-helpers.mjs";
import { issueSessionToken, issueClassPass } from "../src/auth.js";
import { roundNoOfDate, PAST_ROUND_MSG } from "../src/attendance.js";

const { ok, section, done } = harness();
const T = await setup();
const { env, insts, setMode, call, seed, outbox, count } = T;

/* 화면(deploy/index.html roundNoOf)과 같은 식 — 서버 사본이 어긋나면 여기서 먼저 깨진다. */
const roundNoOf = (iso) => {
  const [y, m, d] = iso.split("-").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;
};
const DAY = (iso) => "일월화수목금토"[new Date(iso + "T00:00:00Z").getUTCDay()];

const TODAY_DAY = DAY(TODAY);
const OTHER_DAY = "일월화수목금토".split("").find((x) => x !== TODAY_DAY);
await seed("sample", {
  classes: [
    { id: "w1", name: "정규반", day: TODAY_DAY },      /* 매주 — 오늘이 정규 요일 */
    { id: "w2", name: "보강반", day: OTHER_DAY },      /* 매주 — 오늘은 정규 요일이 아님(보강) */
    { id: "d1", name: "매일반" },
    { id: "b1", name: "격주반" },
  ],
  members: [{ no: "M001", name: "김가나" }, { no: "M002", name: "이다라" }, { no: "M003", name: "박마바" }, { no: "M004", name: "최사아" }],
  enrollments: [
    { classId: "w1", no: "M001" }, { classId: "w1", no: "M002" },
    { classId: "w2", no: "M003" }, { classId: "d1", no: "M004" }, { classId: "b1", no: "M004" },
  ],
});
const raw = insts.sample.db._raw;
raw.exec("UPDATE classes SET recurrence = 'daily' WHERE id = 'd1'");
raw.prepare("UPDATE classes SET recurrence = 'biweekly', anchor_date = ? WHERE id = 'b1'").run(kst(-14));
const enrId = (cls, no) => raw.prepare("SELECT id FROM enrollments WHERE class_id = ? AND member_no = ?").get(cls, no).id;
const rowOf = (eid, round) => raw.prepare("SELECT round_no, session_date, status, recorded_at, recorded_by FROM attendance WHERE enrollment_id = ? AND round_no = ?").get(eid, round) || null;
/* 2026-11-11 — 한 회차에 날짜가 다른 행이 둘 있을 수 있어 날짜까지 집어 읽는다(키 = 등록·회차·날짜). */
const rowAt = (eid, round, date) => raw.prepare("SELECT round_no, session_date, status, recorded_at, recorded_by FROM attendance WHERE enrollment_id = ? AND round_no = ? AND session_date = ?").get(eid, round, date) || null;
const plant = (eid, round, date, status) => raw.prepare(
  "INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by) VALUES (?,?,?,?,?,?)",
).run(eid, round, date, status, "2026-01-01T00:00:00.000Z", "past@seed");

const staff = await issueSessionToken(env, { email: "staff@sample-test.or.kr", name: "직원", provider: "test" });
/* [1-2] 출입증은 요청마다 기관 DB 의 지금 코드와 맞춰 본다(auth.js requireActor) — 수업마다 코드를 심고 그 코드로 발급한다. */
let codeSeq = 246810;
const passFor = (classId) => {
  const code = String(codeSeq++);
  raw.prepare("INSERT INTO instructor_codes (class_id, code) VALUES (?, ?)").run(classId, code);
  return issueClassPass(env, { instId: insts.sample.id, slug: "sample", classId, className: classId, tch: "강사", by: "", code });
};
const tchW1 = await passFor("w1"), tchW2 = await passFor("w2"), tchD1 = await passFor("d1"), tchB1 = await passFor("b1");
const put = (token, body) => call("PUT", "/api/attendance", { headers: { Authorization: "Bearer " + token }, body });
const putAdm = (body) => call("PUT", "/api/attendance", { auth: "adm:sample", body });

const ROUND = roundNoOf(TODAY);
const LAST_WEEK = kst(-7), LAST_ROUND = roundNoOf(LAST_WEEK);
const E1 = enrId("w1", "M001"), E2 = enrId("w1", "M002");

section("0. 서버 공식 = 화면 공식");
ok("roundNoOfDate 가 화면 roundNoOf 와 같다(오늘·지난주·연초·윤년)",
  ["2026-01-01", "2026-01-07", "2026-01-08", "2028-02-29", TODAY, LAST_WEEK].every((d) => roundNoOfDate(d) === roundNoOf(d)));
ok("직원 토큰은 관리자가 아니다(어제 저장 403)", (await put(staff, { classId: "w1", roundNo: roundNoOf(kst(-1)), sessionDate: kst(-1), rows: [{ memberNo: "M002", status: "출석" }] })).status === 403);

/* ════════════════════════════════════════════════════════════════════════ */
section("A. 오늘 날짜 + 지난 회차 번호 → 400, 지난 행 그대로");
plant(E1, LAST_ROUND, LAST_WEEK, "결석");
for (const [who, tok] of [["직원", staff], ["강사", tchW1]]) {
  let r = await put(tok, { classId: "w1", roundNo: LAST_ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  ok(`${who}: 저장 400 ROUND_MISMATCH`, r.status === 400 && r.json?.code === "ROUND_MISMATCH", JSON.stringify(r.json));
  r = await put(tok, { classId: "w1", roundNo: LAST_ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "" }] });
  ok(`${who}: 삭제 400`, r.status === 400, JSON.stringify(r.json));
  const row = rowOf(E1, LAST_ROUND);
  ok(`${who}: 지난 행의 상태·날짜·기록자 그대로`, row && row.status === "결석" && row.session_date === LAST_WEEK && row.recorded_by === "past@seed", JSON.stringify(row));
}
{
  const r = await put(staff, { classId: "w1", roundNo: String(ROUND + 1), sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  ok("다음 회차 번호를 보내도 400(미래 칸 선점 금지)", r.status === 400, JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("B. 이 회차 번호에 다른 날짜의 행 → 오늘 기록은 따로 저장·삭제, 다른 날짜 행 그대로");
/* 회차 번호가 맞아도 기존 행의 날짜가 다르면 그 행은 "지난 기록" 이다(옛 번호 체계·같은 주 다른 날).
   ★ 2026-11-11 — 예전 단언은 "저장 403 · 삭제 403(PAST_ROUND)" 이었다. 유일 키에 날짜가 들어가 오늘 기록이 따로 남으므로
     "옛 행이 그대로" 는 그대로 보고, 상태 코드 단언만 200 으로 바꿨다(옛 한계 자체를 단언하던 줄). */
const OLD_DATE = kst(-1) < TODAY && roundNoOf(kst(-1)) === ROUND ? kst(-1) : "2026-01-02";
plant(E1, ROUND, OLD_DATE, "결석");
const oldIntact = (who, tag) => {
  const row = rowAt(E1, ROUND, OLD_DATE);
  ok(`${who}: ${tag} 뒤 다른 날짜 행 그대로(상태·날짜·기록자)`, row && row.status === "결석" && row.session_date === OLD_DATE && row.recorded_by === "past@seed", JSON.stringify(row));
};
for (const [who, tok] of [["직원", staff], ["강사", tchW1]]) {
  let r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  ok(`${who}: 오늘 저장 200(따로 남음)`, r.status === 200 && rowAt(E1, ROUND, TODAY)?.status === "출석", JSON.stringify(r.json));
  oldIntact(who, "저장");
  r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "" }] });
  ok(`${who}: 오늘 삭제 200 · 오늘 행만 지워짐`, r.status === 200 && rowAt(E1, ROUND, TODAY) === null, JSON.stringify(r.json));
  oldIntact(who, "삭제");
  r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "출석" }, { memberNo: "M001", status: "출석" }] });
  ok(`${who}: 섞인 묶음 200 · 두 사람 오늘 행`, r.status === 200 && rowAt(E2, ROUND, TODAY)?.status === "출석" && rowAt(E1, ROUND, TODAY)?.status === "출석", JSON.stringify(r.json));
  oldIntact(who, "묶음 저장");
  await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "" }, { memberNo: "M001", status: "" }] });
}
{
  const r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석", baseRecordedAt: "2026-01-01T00:00:00.000Z" }] });
  ok("다른 날짜 행의 기록시각을 기대 버전으로 보내면 오늘 행 기준 409(옛 행을 고칠 길 없음)", r.status === 409 && r.json?.conflict === true, JSON.stringify(r.json));
  oldIntact("직원", "기대 버전 저장");
}
{
  /* 과거 보호(1-1 원래 목적)는 그대로 — 관리자가 아니면 그 날짜를 직접 겨눠도 403 이다 */
  let r = await put(staff, { classId: "w1", roundNo: roundNoOf(OLD_DATE), sessionDate: OLD_DATE, rows: [{ memberNo: "M001", status: "출석" }] });
  ok("직원: 다른 날짜 행의 날짜로 저장 → 403", OLD_DATE === TODAY || r.status === 403, JSON.stringify(r.json));
  r = await put(tchW1, { classId: "w1", roundNo: roundNoOf(OLD_DATE), sessionDate: OLD_DATE, rows: [{ memberNo: "M001", status: "" }] });
  ok("강사: 다른 날짜 행의 날짜로 삭제 → 403", OLD_DATE === TODAY || r.status === 403, JSON.stringify(r.json));
  oldIntact("직원·강사", "그 날짜 겨눔");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("C. 관리자는 지난 회차를 그대로 정정한다");
{
  let r = await putAdm({ classId: "w1", roundNo: LAST_ROUND, sessionDate: LAST_WEEK, rows: [{ memberNo: "M001", status: "공결" }] });
  ok("관리자: 지난주 회차 정정 200", r.status === 200, JSON.stringify(r.json));
  ok("관리자: 지난주 행이 공결로 · 날짜 그대로", rowOf(E1, LAST_ROUND)?.status === "공결" && rowOf(E1, LAST_ROUND)?.session_date === LAST_WEEK);
  r = await putAdm({ classId: "w1", roundNo: LAST_ROUND, sessionDate: LAST_WEEK, rows: [{ memberNo: "M001", status: "" }] });
  ok("관리자: 지난주 행 삭제 200 · 실제로 지워짐", r.status === 200 && rowOf(E1, LAST_ROUND) === null, JSON.stringify(r.json));
  r = await putAdm({ classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  /* 2026-11-11 — 예전 단언 "관리자는 다른 날짜 행이 있는 회차도 덮을 수 있다(날짜가 오늘로 옮겨짐)" 를 바꿨다.
     이제 관리자 저장도 오늘 행을 따로 만들고 다른 날짜 행을 덮지 않는다. */
  ok("관리자: 오늘 저장 200 · 오늘 행이 따로 생긴다", r.status === 200 && rowAt(E1, ROUND, TODAY)?.status === "출석", JSON.stringify(r.json));
  ok("관리자: 다른 날짜 행은 덮이지 않는다", rowAt(E1, ROUND, OLD_DATE)?.status === "결석" && rowAt(E1, ROUND, OLD_DATE)?.recorded_by === "past@seed");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("직원·강사 오늘 정상 저장·삭제는 그대로");
for (const [who, tok] of [["직원", staff], ["강사", tchW1]]) {
  let r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "결석" }, { memberNo: "M002", status: "출석" }] });
  ok(`${who}: 오늘 저장 200`, r.status === 200 && r.json.saved.length === 2, JSON.stringify(r.json));
  r = await put(tok, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "" }] });
  ok(`${who}: 오늘 행 삭제 200 · 실제로 지워짐`, r.status === 200 && rowOf(E2, ROUND) === null, JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("D. 다른 주 보강 — 정규 요일이 아닌 오늘도 저장된다");
{
  const E3 = enrId("w2", "M003");
  plant(E3, LAST_ROUND, LAST_WEEK, "출석");   /* 지난주 정규 기록 */
  let r = await put(tchW2, { classId: "w2", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M003", status: "결석" }] });
  ok("강사: 보강 저장 200", r.status === 200, JSON.stringify(r.json));
  ok("보강 행은 오늘 날짜·오늘 회차", rowOf(E3, ROUND)?.session_date === TODAY && rowOf(E3, ROUND)?.status === "결석");
  ok("지난주 정규 기록은 그대로", rowOf(E3, LAST_ROUND)?.status === "출석" && rowOf(E3, LAST_ROUND)?.session_date === LAST_WEEK);
  r = await put(staff, { classId: "w2", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M003", status: "출석" }] });
  ok("직원: 같은 보강 칸 고치기 200", r.status === 200 && rowOf(E3, ROUND)?.status === "출석", JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("E. daily 수업 — 회귀 없음");
{
  const E4 = enrId("d1", "M004");
  const Y = kst(-1), yNo = Number(Y.replaceAll("-", "")), tNo = Number(TODAY.replaceAll("-", ""));
  plant(E4, yNo, Y, "출석");
  let r = await put(tchD1, { classId: "d1", roundNo: tNo, sessionDate: TODAY, rows: [{ memberNo: "M004", status: "결석" }] });
  ok("강사: 오늘 저장 200", r.status === 200 && rowOf(E4, tNo)?.status === "결석", JSON.stringify(r.json));
  r = await put(tchD1, { classId: "d1", roundNo: yNo, sessionDate: TODAY, rows: [{ memberNo: "M004", status: "공결" }] });
  ok("어제 번호를 보내도 서버가 오늘 번호로 바꿔 저장(예전 동작)", r.status === 200 && rowOf(E4, tNo)?.status === "공결", JSON.stringify(r.json));
  r = await put(staff, { classId: "d1", roundNo: yNo, sessionDate: TODAY, rows: [{ memberNo: "M004", status: "" }] });
  ok("직원: 어제 번호로 삭제를 보내도 오늘 행만 지워진다", r.status === 200 && rowOf(E4, tNo) === null, JSON.stringify(r.json));
  ok("어제 행은 그대로", rowOf(E4, yNo)?.status === "출석" && rowOf(E4, yNo)?.session_date === Y);
  r = await putAdm({ classId: "d1", roundNo: 1, sessionDate: Y, rows: [{ memberNo: "M004", status: "결석" }] });
  ok("관리자: 어제 daily 정정 200", r.status === 200 && rowOf(E4, yNo)?.status === "결석", JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("F. 격주 수업 — 같은 공식");
{
  const E5 = enrId("b1", "M004");
  let r = await put(tchB1, { classId: "b1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M004", status: "출석" }] });
  ok("강사: 격주 오늘(예정일) 저장 200", r.status === 200 && rowOf(E5, ROUND)?.session_date === TODAY, JSON.stringify(r.json));
  r = await put(tchB1, { classId: "b1", roundNo: roundNoOf(kst(-14)), sessionDate: TODAY, rows: [{ memberNo: "M004", status: "결석" }] });
  ok("강사: 격주 지난 회차 번호 → 400", r.status === 400 && r.json?.code === "ROUND_MISMATCH", JSON.stringify(r.json));
  ok("격주 회차는 14일 간격이라 번호가 2 뛴다(겹치지 않음)", roundNoOf(TODAY) - roundNoOf(kst(-14)) === 2);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("G. S3 낙관적 동시성 그대로");
{
  const cur = rowAt(E1, ROUND, TODAY);
  let r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "공결", baseRecordedAt: "1999-01-01T00:00:00.000Z" }] });
  ok("틀린 기대 버전 → 409", r.status === 409 && r.json?.conflict === true, JSON.stringify(r.json));
  ok("409 응답의 conflicts 모양 그대로(memberNo·status·recordedAt)", Object.keys(r.json.conflicts[0]).sort().join() === "memberNo,recordedAt,status", JSON.stringify(r.json.conflicts));
  r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "공결", baseRecordedAt: cur.recorded_at }] });
  ok("맞는 기대 버전 → 200 · versions 갱신", r.status === 200 && r.json.versions.M001 === rowAt(E1, ROUND, TODAY).recorded_at, JSON.stringify(r.json));
  r = await put(staff, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "", baseRecordedAt: rowAt(E1, ROUND, TODAY).recorded_at }] });
  ok("맞는 기대 버전으로 삭제 → 200", r.status === 200 && rowAt(E1, ROUND, TODAY) === null, JSON.stringify(r.json));
}

/* ════════════════════════════════════════════════════════════════════════ */
section("H. PC 원본 모드 — 막힌 저장은 사건도 0 · 같은 주 보강은 오늘 날짜 사건");
setMode("sample", "pc");
{
  /* 2026-11-11 — 예전 단언 "다른 날짜 행이 있는 회차 저장·삭제 403" 을 "오늘 날짜로 따로 저장·삭제 + 그 날짜의 사건" 으로 바꿨다.
     막힌 저장(회차 불일치 400)의 사건 0건 단언은 그대로다. */
  const before = count("sample", "pc_outbox");
  let r = await put(tchW1, { classId: "w1", roundNo: LAST_ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "" }] });
  ok("pc 모드: 불일치 400", r.status === 400, JSON.stringify(r.json));
  r = await put(tchW1, { classId: "w1", roundNo: roundNoOf(OLD_DATE), sessionDate: OLD_DATE, rows: [{ memberNo: "M001", status: "출석" }] });
  ok("pc 모드: 지난 날짜 저장 403(또는 오늘)", OLD_DATE === TODAY || r.status === 403, JSON.stringify(r.json));
  ok("★ 받은편지함 사건 0건", count("sample", "pc_outbox") === before, `${before} → ${count("sample", "pc_outbox")}`);
  r = await put(tchW1, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  let ob = outbox("sample").slice(before);
  ok("pc 모드: 같은 회차 다른 날짜 행이 있어도 오늘 저장 200 · 사건 1건 · 키 날짜 = 오늘 · 상태 = 출석",
    r.status === 200 && ob.length === 1 && ob[0].key === `w1|M001|${TODAY}` && JSON.parse(ob[0].payload).status === "출석", JSON.stringify(ob));
  r = await put(tchW1, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "" }] });
  ob = outbox("sample").slice(before);
  ok("pc 모드: 오늘 삭제 200 · clear 사건 1건(오늘 키)", r.status === 200 && ob.length === 2 && ob[1].kind === "attendance.clear" && ob[1].key === `w1|M001|${TODAY}`, JSON.stringify(ob));
  ok("pc 모드: 다른 날짜 행은 그대로", rowAt(E1, ROUND, OLD_DATE)?.status === "결석");
  const b2 = count("sample", "pc_outbox");
  r = await put(tchW1, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "출석" }] });
  ob = outbox("sample").slice(b2);
  ok("pc 모드: 오늘 정상 저장은 사건 1건 · 키의 날짜 = 오늘 · 회차 = 오늘 회차",
    r.status === 200 && ob.length === 1 && ob[0].key === `w1|M002|${TODAY}` && JSON.parse(ob[0].payload).roundNo === ROUND, JSON.stringify(ob));
}
setMode("sample", "server");

/* ════════════════════════════════════════════════════════════════════════ */
section("I. [1-1]×[1-2] 강사 출입증 — 코드 세대 검사와 지난 회차 검사가 둘 다 걸린다");
{
  /* 지금 유효한 코드의 출입증: 인증은 통과하고 지난 회차 검사에서 막힌다 */
  /* 2026-11-11 — 예전 단언 "유효 출입증 + 지난 기록 행 → 403 PAST_ROUND" 를 "오늘 행만 따로 저장 · 지난 행 그대로" 로 바꿨다. */
  let r = await put(tchW1, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  ok("유효 출입증 + 같은 회차 다른 날짜 행 → 200 · 오늘 행만 · 지난 행 그대로", r.status === 200 && rowAt(E1, ROUND, TODAY)?.status === "출석" && rowAt(E1, ROUND, OLD_DATE)?.status === "결석", JSON.stringify(r.json));
  r = await put(tchW1, { classId: "w1", roundNo: LAST_ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  ok("유효 출입증 + 회차 불일치 → 400 ROUND_MISMATCH", r.status === 400 && r.json?.code === "ROUND_MISMATCH", JSON.stringify(r.json));
  /* 코드를 다른 값으로 바꾸면(재발급) 같은 출입증은 지난 회차 검사까지 가기 전에 401 */
  raw.prepare("UPDATE instructor_codes SET code = '999999' WHERE class_id = 'w1'").run();
  const before = rowAt(E1, ROUND, OLD_DATE), beforeToday = rowAt(E1, ROUND, TODAY);
  r = await put(tchW1, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "출석" }] });
  ok("재발급 뒤 옛 출입증 + 지난 기록 행 → 401(코드 폐기 안내)", r.status === 401 && /새 코드를 입력/.test(r.json?.error || ""), JSON.stringify(r.json));
  r = await put(tchW1, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "출석" }] });
  ok("재발급 뒤 옛 출입증 + 오늘 정상 저장도 401", r.status === 401, JSON.stringify(r.json));
  ok("행은 그대로", JSON.stringify(rowAt(E1, ROUND, OLD_DATE)) === JSON.stringify(before) && JSON.stringify(rowAt(E1, ROUND, TODAY)) === JSON.stringify(beforeToday), JSON.stringify(rowAt(E1, ROUND, OLD_DATE)));
  /* 새 코드로 받은 출입증은 다시 지난 회차 검사에 걸린다 */
  const fresh = await issueClassPass(env, { instId: insts.sample.id, slug: "sample", classId: "w1", className: "w1", tch: "강사", by: "", code: "999999" });
  r = await put(fresh, { classId: "w1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "" }] });
  /* 2026-11-11 — 예전 단언 "새 코드 출입증 + 지난 기록 삭제 → 403" 을 "오늘 행만 지워지고 지난 행 그대로" 로 바꿨다. */
  ok("새 코드 출입증 + 삭제 → 200 · 오늘 행만 지워지고 지난 행 그대로", r.status === 200 && rowAt(E1, ROUND, TODAY) === null && rowAt(E1, ROUND, OLD_DATE)?.status === "결석", JSON.stringify(r.json));
}

done("attendance-past-round");
