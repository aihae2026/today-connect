/*
 * 학사일정(학기·방학) — 계약 테스트 (2026-09-16 신규).
 *
 * 여기서 지키려는 것:
 *   ① 보존 계약 — 본문에 없는 키는 **한 줄도 건드리지 않는다**. 학기만 보내면 수업별 예외가
 *      그대로 남고, 수업별 예외만 보내면 학기가 그대로 남는다. 이 계약이 깨지면 화면의 한쪽
 *      저장이 다른 쪽을 조용히 지운다.
 *   ② PUT /api/classes 의 COALESCE 보존 계약을 **밟지 않는다** — 학사일정을 저장해도
 *      classes.term·place·tch·mgr 이 그대로다(경로가 갈려 있다는 사실을 값으로 확인한다).
 *   ③ 권한 — 쓰기는 관리자뿐. 강사(사용자 모드)는 403. 읽기는 둘 다 된다.
 *   ④ 잘못된 기간을 거부한다 — 형식·전후 뒤바뀜·방학이 학기 밖·학기끼리 겹침·모르는 키.
 *   ⑤ 없는 수업의 예외는 저장되지 않는다(고아 행을 남기지 않는다).
 *   ⑥ 수업을 지우면 그 수업의 예외도 다음 저장에서 사라진다.
 *
 * 워커를 띄우지 않는다 — Hono 인스턴스를 프로세스 안에서 직접 부르고(app.request),
 * D1 은 실제 스키마 파일을 얹은 node:sqlite 셰임이다(attendance-test.mjs 와 같은 방식).
 *
 * 실행: cd backend-base/worker && node test/terms-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { registerTermRoutes, normalizeTermCalendar, validScheduleDate, narrowCalendarToClass } from "../src/terms.js";
import { registerCatalogRoutes, upsertClasses } from "../src/catalog.js";
import { registerInstitution, setupInstitution } from "../src/control.js";
import { issueSessionToken, issueClassPass } from "../src/auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

// ── 환경 ────────────────────────────────────────────────────────────────────
const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_YH: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "sample-center.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
};

await registerInstitution(env, "pm@sample-center.example.org", "sample-test.or.kr", "yh");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });

const raw = env.DB_YH._raw;
raw.exec(`
  INSERT INTO classes (id, name, term, day, time, place, tch, mgr, cap)
    VALUES ('c1', '노래교실', '2026-1학기', '금', '10:00-11:00', '3층 강당', '김강사', '박담당', 20);
  INSERT INTO classes (id, name, day, time, cap)
    VALUES ('c2', '요가교실', '월', '09:00-10:00', 15);
  /* c3·c4 는 9절(강사 출입증 범위) 전용이다. c3 는 예외를 갖고, c4 는 갖지 않는다. */
  INSERT INTO classes (id, name, day, time, cap)
    VALUES ('c3', '서예교실', '수', '13:00-14:00', 12);
  INSERT INTO classes (id, name, day, time, cap)
    VALUES ('c4', '난타교실', '목', '15:00-16:00', 10);
`);

const partialApp = new Hono();
registerTermRoutes(partialApp);
registerCatalogRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */

const admToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });
const usrToken = await issueSessionToken(env, { email: "tch@sample-test.or.kr", name: "강사", provider: "test" });

/* ★ 위 usrToken 은 이름이 "강사" 일 뿐 **일반 세션 토큰(MODE.USER)** 이다 — requireActor 를
   지나면 kind:"user" 가 되어 기관 전체를 본다. 코드로 들어온 진짜 강사는 아래 출입증이고,
   iss 가 달라(todaysconnection/class) requireUser 를 아예 통과하지 못한다.
   범위 검사(9절)는 반드시 이쪽으로 해야 한다. */
const instRow = env.CONTROL._raw.prepare("SELECT id FROM institutions WHERE domain = ?").get("sample-test.or.kr");
/* [1-2] 출입증은 요청마다 기관 DB 의 지금 코드와 맞춰 본다 — 수업마다 코드를 심고 그 코드로 발급한다. */
let codeSeq = 246810;
const passFor = (classId, className) => {
  const code = String(codeSeq++);
  env.DB_YH._raw.prepare("INSERT INTO instructor_codes (class_id, code) VALUES (?, ?)").run(classId, code);
  return issueClassPass(env, { instId: instRow.id, slug: "yh", classId, className, tch: "김강사", by: "test", code });
};
const c1Pass = await passFor("c1", "노래교실");
const c3Pass = await passFor("c3", "서예교실");
const c4Pass = await passFor("c4", "난타교실");

async function call(method, pathname, body, token = admToken) {
  const init = { method, headers: { Authorization: "Bearer " + token } };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await app.request(pathname, init, env);
  return { status: res.status, json: await res.json() };
}
const getTerms = (token = admToken) => call("GET", "/api/terms", undefined, token);
const putTerms = (body, token = admToken) => call("PUT", "/api/terms", body, token);

const classRow = (id) => raw.prepare("SELECT term, place, tch, mgr, name FROM classes WHERE id = ?").get(id);

/* 학기 한 벌 — 겹치지 않는 두 학기와 그 안의 방학. */
const TERMS_A = [
  { id: "t1", name: "2026-1학기", start: "2026-03-02", end: "2026-06-30",
    breaks: [{ name: "봄방학", start: "2026-05-01", end: "2026-05-05" }] },
  { id: "t2", name: "2026-2학기", start: "2026-09-01", end: "2026-12-20", breaks: [] },
];
const OV_A = { c1: { start: "2026-03-10", end: "2026-07-10",
                     breaks: [{ name: "수업쉼", start: "2026-04-01", end: "2026-04-07" }] } };

/* ═══════════════════════════════════════════════════════════════════════════ */
section("0. 순수 검증 함수 — 화면과 같은 잣대");
ok("정상 날짜를 받는다", validScheduleDate("2026-03-02"));
ok("2월 30일 같은 없는 날짜는 거부", validScheduleDate("2026-02-30") === false);
ok("형식이 다르면 거부", validScheduleDate("2026-3-2") === false);
ok("terms 키가 없으면 undefined 로 남는다(=건드리지 않는다)",
  normalizeTermCalendar({ classOverrides: {} }).value.terms === undefined);
ok("classOverrides 키가 없으면 undefined 로 남는다",
  normalizeTermCalendar({ terms: [] }).value.classOverrides === undefined);
ok("둘 다 없으면 거부", normalizeTermCalendar({}).ok === false);

/* ─────────────────────────────────────────────────────────────────────────── */
section("1. 이행 전(표가 없는 DB)에서도 500 을 내지 않는다");
{
  /* 학사일정 표가 **없는** 스키마를 흉내 낸다 — 원격 이행 전에 워커가 먼저 나가는 경우다. */
  const bare = makeD1(read("../../sql/schema-d1.sql").split("-- ── 학사일정")[0]);
  const bareEnv = { ...env, DB_YH: bare };
  const res = await app.request("/api/terms", { headers: { Authorization: "Bearer " + admToken } }, bareEnv);
  const j = await res.json();
  ok("GET 이 200 으로 돌아온다", res.status === 200, String(res.status));
  ok("available:false 로 '서버는 아직 모른다' 를 밝힌다", j.available === false, JSON.stringify(j));
  ok("빈 달력을 준다(화면이 깨지지 않는다)",
    Array.isArray(j.termCalendar.terms) && j.termCalendar.terms.length === 0, JSON.stringify(j.termCalendar));
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("2. 권한 — 쓰기는 관리자뿐");
{
  const r = await putTerms({ terms: TERMS_A }, usrToken);
  ok("강사(사용자 모드)의 PUT 은 403", r.status === 403, JSON.stringify(r.json));
  ok("무엇을 하려다 막혔는지 문구가 밝힌다", /학사일정/.test(r.json.error || ""), r.json.error);

  const g = await getTerms(usrToken);
  ok("읽기는 강사도 된다(출석부 날짜 판정이 같아야 한다)", g.status === 200, JSON.stringify(g.json));

  const noAuth = await app.request("/api/terms", { method: "PUT", headers: { "Content-Type": "application/json" },
                                                   body: "{}" }, env);
  ok("토큰이 없으면 401", noAuth.status === 401, String(noAuth.status));
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("3. 저장과 조회 — 넣은 그대로 나온다");
{
  const r = await putTerms({ terms: TERMS_A, classOverrides: OV_A });
  ok("관리자의 PUT 은 200", r.status === 200, JSON.stringify(r.json));
  ok("available:true", r.json.available === true);
  const cal = r.json.termCalendar;
  ok("학기 2개가 그대로", cal.terms.length === 2, JSON.stringify(cal.terms));
  ok("학기 차례가 보낸 차례 그대로", cal.terms[0].id === "t1" && cal.terms[1].id === "t2");
  ok("학기의 방학이 붙어 있다", cal.terms[0].breaks.length === 1 && cal.terms[0].breaks[0].name === "봄방학",
    JSON.stringify(cal.terms[0].breaks));
  ok("2학기의 방학은 0건", cal.terms[1].breaks.length === 0);
  ok("수업별 예외가 그대로", cal.classOverrides.c1 && cal.classOverrides.c1.start === "2026-03-10",
    JSON.stringify(cal.classOverrides));
  ok("수업별 예외의 방학도 붙어 있다", cal.classOverrides.c1.breaks.length === 1);
  ok("예외가 없는 수업은 목록에 없다", !cal.classOverrides.c2);

  const g = await getTerms();
  ok("다시 GET 해도 같다", JSON.stringify(g.json.termCalendar) === JSON.stringify(cal));
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("4. ★ 보존 계약 — 본문에 없는 키는 한 줄도 건드리지 않는다");
{
  /* ① 학기만 보낸다 → 수업별 예외가 살아 있어야 한다 */
  const r1 = await putTerms({ terms: [TERMS_A[0]] });
  ok("학기만 보내면 200", r1.status === 200, JSON.stringify(r1.json));
  ok("학기는 보낸 대로 1개가 된다", r1.json.termCalendar.terms.length === 1);
  ok("★ 수업별 예외는 지워지지 않는다",
    !!r1.json.termCalendar.classOverrides.c1, JSON.stringify(r1.json.termCalendar.classOverrides));
  ok("★ 수업별 예외의 방학도 그대로다", r1.json.termCalendar.classOverrides.c1.breaks.length === 1);

  /* ② 수업별 예외만 보낸다 → 학기가 살아 있어야 한다 */
  const r2 = await putTerms({ classOverrides: { c2: { start: "2026-04-01", end: "2026-05-31", breaks: [] } } });
  ok("수업별 예외만 보내면 200", r2.status === 200, JSON.stringify(r2.json));
  ok("★ 학기는 지워지지 않는다", r2.json.termCalendar.terms.length === 1, JSON.stringify(r2.json.termCalendar.terms));
  ok("★ 학기의 방학도 그대로다", r2.json.termCalendar.terms[0].breaks.length === 1);
  ok("보낸 예외로 갈린다(c1 은 빠지고 c2 가 들어온다)",
    !r2.json.termCalendar.classOverrides.c1 && !!r2.json.termCalendar.classOverrides.c2,
    JSON.stringify(r2.json.termCalendar.classOverrides));

  /* ③ 빈 배열은 "비운다" 다 — 키가 없는 것과 다르다 */
  const r3 = await putTerms({ terms: [] });
  ok("terms:[] 는 학기를 비운다(키 없음과 구분된다)", r3.json.termCalendar.terms.length === 0);
  ok("그래도 수업별 예외는 그대로다", !!r3.json.termCalendar.classOverrides.c2);

  /* 뒤 검사를 위해 원상 복구 */
  await putTerms({ terms: TERMS_A, classOverrides: OV_A });
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("5. ★ PUT /api/classes 의 COALESCE 보존 계약을 밟지 않는다");
{
  const before = classRow("c1");
  ok("준비 — c1 은 학기·장소·강사·담당을 갖고 있다",
    before.term === "2026-1학기" && before.place === "3층 강당" && before.tch === "김강사" && before.mgr === "박담당",
    JSON.stringify(before));

  await putTerms({ terms: TERMS_A, classOverrides: OV_A });
  const after = classRow("c1");
  ok("★ 학사일정을 저장해도 classes.term 이 그대로다", after.term === before.term, JSON.stringify(after));
  ok("★ place·tch·mgr 도 그대로다",
    after.place === before.place && after.tch === before.tch && after.mgr === before.mgr, JSON.stringify(after));

  /* 거꾸로 — 수업을 저장해도 학사일정이 안 지워진다(경로가 갈려 있으니 당연하지만 값으로 확인한다) */
  const r = await call("PUT", "/api/classes",
    { classes: [{ id: "c1", name: "노래교실", day: "금", time: "10:00-11:00", cap: 20 }] });
  ok("수업 저장은 200", r.status === 200, JSON.stringify(r.json));
  const g = await getTerms();
  ok("★ 수업을 저장해도 학사일정이 그대로다",
    g.json.termCalendar.terms.length === 2 && !!g.json.termCalendar.classOverrides.c1,
    JSON.stringify(g.json.termCalendar));
  ok("수업 저장도 term 을 지우지 않는다(기존 계약 그대로)", classRow("c1").term === "2026-1학기");
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("6. 잘못된 기간을 거부한다");
const bad = async (label, body, expect) => {
  const r = await putTerms(body);
  ok(label, r.status === 400 && (!expect || expect.test(r.json.error || "")), `${r.status} ${r.json.error || ""}`);
};
await bad("날짜 형식이 아니면 거부", { terms: [{ id: "x", name: "가", start: "2026-3-2", end: "2026-06-30" }] }, /YYYY-MM-DD/);
await bad("없는 날짜(2월 30일)는 거부", { terms: [{ id: "x", name: "가", start: "2026-02-30", end: "2026-06-30" }] });
await bad("시작이 끝보다 뒤면 거부", { terms: [{ id: "x", name: "가", start: "2026-06-30", end: "2026-03-02" }] }, /뒤입니다/);
await bad("끝 날짜가 비면 거부", { terms: [{ id: "x", name: "가", start: "2026-03-02", end: "" }] });
await bad("방학이 학기 밖으로 나가면 거부",
  { terms: [{ id: "x", name: "가", start: "2026-03-02", end: "2026-06-30",
              breaks: [{ name: "밖", start: "2026-07-01", end: "2026-07-05" }] }] }, /밖으로/);
await bad("방학의 시작이 끝보다 뒤면 거부",
  { terms: [{ id: "x", name: "가", start: "2026-03-02", end: "2026-06-30",
              breaks: [{ name: "거꾸로", start: "2026-05-05", end: "2026-05-01" }] }] }, /뒤입니다/);
await bad("학기끼리 기간이 겹치면 거부",
  { terms: [{ id: "a", name: "가", start: "2026-03-02", end: "2026-06-30" },
            { id: "b", name: "나", start: "2026-06-30", end: "2026-12-20" }] }, /겹칩니다/);
await bad("학기 id 가 겹치면 거부",
  { terms: [{ id: "a", name: "가", start: "2026-03-02", end: "2026-06-30" },
            { id: "a", name: "나", start: "2026-09-01", end: "2026-12-20" }] }, /겹칩니다/);
await bad("수업별 예외의 기간이 뒤바뀌면 거부",
  { classOverrides: { c1: { start: "2026-07-10", end: "2026-03-10" } } }, /뒤입니다/);
await bad("모르는 키는 거부", { terms: [], 학기: [] }, /넣을 수 없는/);
await bad("terms 가 배열이 아니면 거부", { terms: { a: 1 } }, /배열/);
await bad("바꿀 값이 없으면 거부", {}, /바꿀 값이 없습니다/);
{
  const many = Array.from({ length: 41 }, (_, i) => ({ id: "m" + i, name: "학기" + i,
    start: `20${26 + i}-01-01`.slice(0, 10), end: `20${26 + i}-02-01`.slice(0, 10) }));
  await bad("학기 개수 상한을 넘으면 거부", { terms: many }, /40개까지/);
}
{
  const r = await getTerms();
  ok("★ 거부된 요청은 저장된 값을 바꾸지 않았다",
    r.json.termCalendar.terms.length === 2 && !!r.json.termCalendar.classOverrides.c1,
    JSON.stringify(r.json.termCalendar));
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("7. 없는 수업의 예외는 남기지 않는다");
{
  const r = await putTerms({ classOverrides: {
    c1: OV_A.c1,
    "없는수업": { start: "2026-03-01", end: "2026-04-01", breaks: [{ name: "가", start: "2026-03-05", end: "2026-03-06" }] },
  } });
  ok("요청 자체는 200(한 줄 때문에 전체를 막지 않는다)", r.status === 200, JSON.stringify(r.json));
  ok("있는 수업의 예외는 저장된다", !!r.json.termCalendar.classOverrides.c1);
  ok("★ 없는 수업의 예외는 저장되지 않는다", !r.json.termCalendar.classOverrides["없는수업"],
    JSON.stringify(r.json.termCalendar.classOverrides));
  const orphan = raw.prepare("SELECT COUNT(*) AS n FROM term_breaks WHERE scope='class' AND owner_id='없는수업'").get();
  ok("★ 그 수업의 방학 행도 남지 않는다", orphan.n === 0, JSON.stringify(orphan));
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("8. 수업을 지우면 그 예외도 따라 사라진다");
{
  await putTerms({ classOverrides: { c1: OV_A.c1, c2: { start: "2026-04-01", end: "2026-05-31", breaks: [] } } });
  const before = await getTerms();
  ok("준비 — c2 의 예외가 있다", !!before.json.termCalendar.classOverrides.c2);

  await upsertClasses({
    stmt: (sql, ...b) => env.DB_YH.prepare(sql).bind(...b),
    all: async (sql, ...b) => (await env.DB_YH.prepare(sql).bind(...b).all()).results || [],
    batch: (s) => env.DB_YH.batch(s),
  }, { deletes: ["c2"] });
  ok("c2 가 실제로 지워졌다", !raw.prepare("SELECT id FROM classes WHERE id='c2'").get());

  /* 다음 저장에서 쓸려 나간다 — 화면은 언제나 달력 한 벌을 통째로 보낸다. */
  const r = await putTerms({ classOverrides: { c1: OV_A.c1, c2: { start: "2026-04-01", end: "2026-05-31", breaks: [] } } });
  ok("★ 지워진 수업의 예외는 다시 들어가지 않는다", !r.json.termCalendar.classOverrides.c2,
    JSON.stringify(r.json.termCalendar.classOverrides));
  ok("남은 수업의 예외는 그대로다", !!r.json.termCalendar.classOverrides.c1);
}

/* ─────────────────────────────────────────────────────────────────────────── */
section("9. ★ 강사 출입증은 자기 수업의 예외만 받는다");
{
  /* 같은 출입증에 대해 attendance.js 의 출석부는 이미 남의 수업을 막는다(118절).
     여기(GET /api/terms)만 기관 전체를 내주면 같은 출입증에 두 기준이 생긴다. */
  const OV_ALL = {
    c1: { start: "2026-03-10", end: "2026-07-10",
          breaks: [{ name: "c1쉼", start: "2026-04-01", end: "2026-04-07" }] },
    c3: { start: "2026-03-20", end: "2026-07-20",
          breaks: [{ name: "c3쉼", start: "2026-05-01", end: "2026-05-03" }] },
  };
  const seeded = await putTerms({ terms: TERMS_A, classOverrides: OV_ALL });
  ok("준비 — 관리자가 c1·c3 두 수업의 예외를 심는다",
    seeded.status === 200 && !!seeded.json.termCalendar.classOverrides.c1
      && !!seeded.json.termCalendar.classOverrides.c3, JSON.stringify(seeded.json));

  /* 비교군 — 관리자와 일반 로그인 사용자는 지금처럼 전체를 받아야 한다 */
  const adm = await getTerms();
  ok("관리자는 c1·c3 를 다 본다(좁히지 않는다)",
    Object.keys(adm.json.termCalendar.classOverrides).sort().join() === "c1,c3",
    JSON.stringify(adm.json.termCalendar.classOverrides));
  const usr = await getTerms(usrToken);
  ok("일반 로그인 사용자(kind:\"user\")도 전체를 본다",
    Object.keys(usr.json.termCalendar.classOverrides).sort().join() === "c1,c3",
    JSON.stringify(usr.json.termCalendar.classOverrides));

  /* 본론 — 진짜 출입증(issueClassPass) */
  const g1 = await getTerms(c1Pass);
  ok("출입증도 200 으로 읽는다(읽기 자체는 막지 않는다)", g1.status === 200, JSON.stringify(g1.json));
  ok("★ c1 출입증의 classOverrides 는 c1 하나뿐이다",
    Object.keys(g1.json.termCalendar.classOverrides).join() === "c1",
    JSON.stringify(g1.json.termCalendar.classOverrides));
  ok("★ 남의 수업(c3)은 id 조차 실리지 않는다",
    !JSON.stringify(g1.json.termCalendar.classOverrides).includes("c3"),
    JSON.stringify(g1.json.termCalendar.classOverrides));
  ok("자기 수업의 값은 온전하다(기간·휴강이 잘리지 않는다)",
    g1.json.termCalendar.classOverrides.c1.start === "2026-03-10"
      && g1.json.termCalendar.classOverrides.c1.breaks.length === 1,
    JSON.stringify(g1.json.termCalendar.classOverrides.c1));
  ok("★ 기관 공통 학기는 그대로 받는다(강사도 학기·방학 판정을 해야 한다)",
    g1.json.termCalendar.terms.length === 2 && g1.json.termCalendar.terms[0].breaks.length === 1,
    JSON.stringify(g1.json.termCalendar.terms));
  ok("available 표시는 그대로 전달된다", g1.json.available === true, JSON.stringify(g1.json.available));

  const g3 = await getTerms(c3Pass);
  ok("★ c3 출입증은 c3 만 본다(대칭으로 확인)",
    Object.keys(g3.json.termCalendar.classOverrides).join() === "c3",
    JSON.stringify(g3.json.termCalendar.classOverrides));

  const g4 = await getTerms(c4Pass);
  ok("★ 예외가 없는 수업의 출입증은 빈 객체를 받는다(undefined 가 아니다)",
    g4.status === 200 && g4.json.termCalendar
      && Object.keys(g4.json.termCalendar.classOverrides).length === 0,
    JSON.stringify(g4.json.termCalendar));

  /* 쓰기는 그대로 막혀 있어야 한다 — 범위를 좁힌다고 읽기 권한이 쓰기로 번지지 않는다.
     ※ 정확한 상태코드를 못 박지 않는다. PUT 은 requireAdmin → requireUser 를 타는데,
       출입증은 iss 가 달라 세션 검증을 지나치고 MS 토큰 검증까지 흘러간다. 그 끝의 응답은
       환경변수(ENTRA_CLIENT_ID)가 있느냐에 따라 401/500 으로 갈린다 — 테스트 환경에는 없다.
       여기서 지켜야 할 계약은 "받아들여지지 않고, 저장된 값이 그대로다" 이므로 그것만 본다. */
  const before = JSON.stringify((await getTerms()).json.termCalendar);
  const w = await putTerms({ terms: [TERMS_A[0]] }, c1Pass);
  ok("★ 출입증의 PUT 은 받아들여지지 않는다", w.status >= 400, `${w.status} ${w.json.error || ""}`);
  ok("★ 출입증의 PUT 은 저장된 학사일정을 바꾸지 못한다",
    JSON.stringify((await getTerms()).json.termCalendar) === before);

  /* 좁히는 함수 자체 — 원본을 바꾸지 않는다(같은 요청 안에서 다른 응답이 오염되지 않게) */
  const src = { terms: [{ id: "t1" }], classOverrides: { c1: { start: "a" }, c3: { start: "b" } } };
  const narrowed = narrowCalendarToClass(src, "c1");
  ok("narrowCalendarToClass 는 원본을 바꾸지 않는다",
    Object.keys(src.classOverrides).length === 2 && Object.keys(narrowed.classOverrides).join() === "c1");
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
