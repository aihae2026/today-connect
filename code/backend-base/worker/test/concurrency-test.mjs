/*
 * 낙관적 동시성(S3, 2026-10-13 신규) — 다른 사람이 먼저 고친 것을 옛 값으로 덮지 않는다.
 *
 *   A. 출결 한 칸 — PUT /api/attendance 의 rows[].baseRecordedAt
 *      · 기대 버전이 지금과 다르면 409 + 지금 값, 아무것도 쓰지 않는다
 *      · 같은 값을 내려는 것이면 충돌이 아니다 · 기대 버전을 맞추면 저장된다 · 응답에 versions
 *      · 지웠다 다시 쓴 칸(ABA)도 잡는다 · 지우기(빈 상태)도 같은 규칙
 *      · 기대 버전을 안 보내는 구 화면·일괄 제출은 예전처럼 덮는다(하위호환)
 *   B. 수업 저장 — PUT /api/classes 의 classes[].baseUpdatedAt
 *      · GET /api/classes 가 updatedAt 을 준다
 *      · 값이 안 바뀐 수업은 updated_at 이 밀리지 않는다(화면 전체 저장이 남의 버전을 다 올리지 않게)
 *      · 남이 고친 수업을 옛 값으로 보내면 409, **아무것도** 쓰지 않는다
 *      · 남이 고쳤어도 내가 보낸 값이 지금과 같으면 통과 · 기대 버전 없이 보내면 예전처럼 통과
 *
 * 실행: cd backend-base/worker && node test/concurrency-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { registerAttendanceRoutes } from "../src/attendance.js";
import { registerCatalogRoutes } from "../src/catalog.js";
import { registerInstitution, setupInstitution } from "../src/control.js";
import { issueSessionToken } from "../src/auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");
let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));   /* 기록시각은 밀리초 — 같은 ms 를 피한다 */
const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
const roundNoOf = (iso) => { const [y, m, d] = iso.split("-").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1; };

const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_YH: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "dev.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
};
await registerInstitution(env, "pm@dev.example.org", "sample-test.or.kr", "yh");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });
const raw = env.DB_YH._raw;
/* 오늘 요일로 수업을 만든다 — 지난 날짜 저장은 관리자만 되지만 요일 검사는 weekly 라 없다. */
raw.exec(`
  INSERT INTO classes (id, name, day, time, start_time, end_time, place, cap, updated_at) VALUES ('c1', '노래교실', '금', '10:00-11:00', '10:00', '11:00', '1층', 20, '2026-10-01T00:00:00.000Z');
  INSERT INTO classes (id, name, day, time, start_time, end_time, cap, updated_at) VALUES ('c2', '실버요가', '금', '14:00-15:00', '14:00', '15:00', 15, '2026-10-01T00:00:00.000Z');
  INSERT INTO members (member_no, name) VALUES ('M001', '봉투1'), ('M002', '봉투2');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (1, 'c1', 'M001', 'active'), (2, 'c1', 'M002', 'active');
`);
const partialApp = new Hono();
registerAttendanceRoutes(partialApp);
registerCatalogRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
const A = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자A", provider: "test" });

async function call(method, url, body, token = A) {
  const headers = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await app.request(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, env);
  let json = {}; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const D = kst(-7);
const att = (rows) => call("PUT", "/api/attendance", { classId: "c1", roundNo: roundNoOf(D), sessionDate: D, rows });
const cell = (no) => raw.prepare("SELECT status, recorded_at FROM attendance WHERE enrollment_id = (SELECT id FROM enrollments WHERE member_no = ?)").get(no);

/* ═════════════════════════════════════════════════════════════════════════ */
section("A. 출결 한 칸 — 기대 버전(baseRecordedAt)");
let t1;
{
  /* A 와 B 가 같은 화면을 열었다 — 둘 다 이 칸을 '기록 없음("")' 으로 봤다. */
  const a = await att([{ memberNo: "M001", status: "결석", baseRecordedAt: "" }]);
  ok("A 의 저장은 된다", a.status === 200 && a.json.ok, JSON.stringify(a.json));
  t1 = a.json.versions && a.json.versions.M001;
  ok("★ 응답 versions 에 새 기록시각이 온다(다음 저장의 기대 버전)", typeof t1 === "string" && t1 === cell("M001").recorded_at, JSON.stringify(a.json.versions));
  await sleep(5);
  const b = await att([{ memberNo: "M001", status: "출석", baseRecordedAt: "" }]);
  ok("★ B 가 옛 화면으로 덮으려 하면 409", b.status === 409 && b.json.conflict === true, JSON.stringify(b.json));
  ok("★ 409 에 지금 값(결석·기록시각)을 담아 준다", b.json.conflicts?.[0]?.memberNo === "M001" && b.json.conflicts[0].status === "결석" && b.json.conflicts[0].recordedAt === t1,
    JSON.stringify(b.json.conflicts));
  ok("★ 아무것도 쓰지 않았다(여전히 결석)", cell("M001").status === "결석");
  const same = await att([{ memberNo: "M001", status: "결석", baseRecordedAt: "" }]);
  ok("같은 결론(결석)을 내려는 것이면 충돌이 아니다", same.status === 200, JSON.stringify(same.json));
  t1 = cell("M001").recorded_at;
  await sleep(5);
  const b2 = await att([{ memberNo: "M001", status: "출석", baseRecordedAt: t1 }]);
  ok("★ 지금 값을 보고 다시 누르면(기대 버전 일치) 저장된다", b2.status === 200 && cell("M001").status === "출석", JSON.stringify(b2.json));
  t1 = b2.json.versions.M001;
}
{
  await sleep(5);
  const clrStale = await att([{ memberNo: "M001", status: "", baseRecordedAt: "2026-01-01T00:00:00.000Z" }]);
  ok("★ 지우기도 옛 기대 버전이면 409", clrStale.status === 409 && cell("M001")?.status === "출석", JSON.stringify(clrStale.json));
  const clr = await att([{ memberNo: "M001", status: "", baseRecordedAt: t1 }]);
  ok("맞는 기대 버전이면 지워진다 · versions 는 \"\"", clr.status === 200 && !cell("M001") && clr.json.versions.M001 === "", JSON.stringify(clr.json));
}
{
  /* ABA — A 는 '결석(t)' 을 봤다. 그 사이 누가 지웠다가 다시 결석으로 찍었다. row_version 은 1 로
     돌아가 같지만 recorded_at 은 다르다. A 가 그 칸을 출석으로 바꾸려 하면 충돌이어야 한다. */
  const first = await att([{ memberNo: "M002", status: "결석" }]);
  const seen = first.json.versions.M002;
  await sleep(5);
  await att([{ memberNo: "M002", status: "" }]);
  await sleep(5);
  await att([{ memberNo: "M002", status: "결석" }]);
  const aba = await att([{ memberNo: "M002", status: "출석", baseRecordedAt: seen }]);
  ok("★ 지웠다 다시 쓴 칸(ABA)도 충돌로 잡는다", aba.status === 409, JSON.stringify(aba.json));
}
{
  await sleep(5);
  const legacy = await att([{ memberNo: "M002", status: "공결" }]);
  ok("★ 기대 버전을 안 보내는 구 화면·일괄 제출은 예전처럼 덮는다", legacy.status === 200 && cell("M002").status === "공결", JSON.stringify(legacy.json));
  const bad = await att([{ memberNo: "M002", status: "출석", baseRecordedAt: 123 }]);
  ok("기대 버전이 문자열이 아니면 400", bad.status === 400, JSON.stringify(bad.json));
  const roster = await call("GET", "/api/classes/c1/roster");
  const h = roster.json.roster.find((r) => r.memberNo === "M002").history.find((x) => x.sessionDate === D);
  ok("명단 이력에 기록시각이 있다(화면이 기대 버전으로 쓴다)", h && h.recordedAt === cell("M002").recorded_at, JSON.stringify(h));
}

section("A2. 확인과 쓰기 사이 경합 — 조건부 쓰기 + 사후 확인");
{
  /* 확인(사전 SELECT)은 통과했는데, batch 직전에 다른 사람이 끼어들어 그 칸을 바꾼 상황을 만든다. */
  const d1 = env.DB_YH, orig = d1.batch.bind(d1);
  const raceOnce = (sql) => { d1.batch = async (stmts) => { raw.exec(sql); d1.batch = orig; return orig(stmts); }; };
  await att([{ memberNo: "M001", status: "결석" }]);
  const seen = cell("M001").recorded_at;
  await sleep(5);
  raceOnce("UPDATE attendance SET status = '공결', recorded_at = '2099-01-01T00:00:00.000Z' WHERE enrollment_id = 1");
  const r = await att([{ memberNo: "M001", status: "출석", baseRecordedAt: seen }]);
  ok("★ 끼어든 쓰기가 있으면 409(사후 확인)", r.status === 409 && r.json.conflicts?.[0]?.status === "공결", JSON.stringify(r.json));
  ok("★ 조건부 쓰기라 끼어든 값(공결)을 덮지 않았다", cell("M001").status === "공결", JSON.stringify(cell("M001")));

  const seen2 = cell("M001").recorded_at;
  raceOnce("UPDATE attendance SET status = '결석', recorded_at = '2099-01-02T00:00:00.000Z' WHERE enrollment_id = 1");
  const r2 = await att([{ memberNo: "M001", status: "", baseRecordedAt: seen2 }]);
  ok("★ 지우기도 경합에 지면 409", r2.status === 409, JSON.stringify(r2.json));
  ok("★ 끼어든 값(결석)이 지워지지 않았다", cell("M001")?.status === "결석", JSON.stringify(cell("M001")));
}

section("B. 수업 저장 — 기대 버전(baseUpdatedAt)");
{
  const list = await call("GET", "/api/classes");
  const v0 = Object.fromEntries(list.json.classes.map((c) => [c.id, c.updatedAt]));
  ok("GET /api/classes 가 updatedAt 을 준다", v0.c1 === "2026-10-01T00:00:00.000Z" && v0.c2 === "2026-10-01T00:00:00.000Z", JSON.stringify(v0));
  const screen = (over = {}) => list.json.classes.map((c) => ({ id: c.id, name: c.name, day: c.day, time: c.time,
    place: c.place, tch: c.tch, mgr: c.mgr, cap: c.cap, recurrence: c.recurrence, anchorDate: c.anchorDate,
    baseUpdatedAt: c.updatedAt, ...(over[c.id] || {}) }));

  /* A 가 c1 장소만 바꿔 화면 전체를 저장한다 */
  const a = await call("PUT", "/api/classes", { classes: screen({ c1: { place: "3층" } }), deletes: [] });
  ok("A 의 저장은 된다", a.status === 200 && a.json.ok, JSON.stringify(a.json));
  const now = Object.fromEntries(raw.prepare("SELECT id, updated_at FROM classes").all().map((r) => [r.id, r.updated_at]));
  ok("★ 바꾼 c1 만 updated_at 이 밀렸다", now.c1 !== v0.c1, JSON.stringify(now));
  ok("★ 안 바꾼 c2 는 updated_at 이 그대로다(남의 저장을 충돌로 만들지 않는다)", now.c2 === v0.c2, JSON.stringify(now));
  ok("응답 versions 가 새 버전을 준다", a.json.versions?.c1 === now.c1 && a.json.versions?.c2 === now.c2, JSON.stringify(a.json.versions));

  /* B 는 A 저장 전 화면을 들고 c2 정원을 고쳐 저장한다 — c1 은 옛 값(장소 1층)으로 실려 간다 */
  await sleep(5);
  const b = await call("PUT", "/api/classes", { classes: screen({ c2: { cap: 30 } }), deletes: [] });
  ok("★ B 는 409 — c1 을 옛 값으로 덮으려 했다", b.status === 409 && b.json.conflict === true, JSON.stringify(b.json));
  ok("409 가 어느 수업인지 알려 준다", b.json.conflicts?.length === 1 && b.json.conflicts[0].id === "c1", JSON.stringify(b.json.conflicts));
  const rows = Object.fromEntries(raw.prepare("SELECT id, place, cap FROM classes").all().map((r) => [r.id, r]));
  ok("★ 아무것도 쓰지 않았다(c1 장소 3층 유지 · c2 정원도 그대로)", rows.c1.place === "3층" && rows.c2.cap === 15, JSON.stringify(rows));

  /* B 가 c1 을 지금 값(3층)으로 맞춰 보내면 — 버전은 옛것이어도 잃을 것이 없으니 통과 */
  const b2 = await call("PUT", "/api/classes", { classes: screen({ c1: { place: "3층" }, c2: { cap: 30 } }), deletes: [] });
  ok("남이 고쳤어도 내가 보낸 값이 지금과 같으면 통과", b2.status === 200 && raw.prepare("SELECT cap FROM classes WHERE id='c2'").get().cap === 30, JSON.stringify(b2.json));

  /* 구 화면(기대 버전 없음) — 예전처럼 그냥 덮는다 */
  const legacy = await call("PUT", "/api/classes", { classes: [{ id: "c1", name: "노래교실", day: "금", time: "10:00-11:00", cap: 20, place: "2층" }], deletes: [] });
  ok("★ 기대 버전을 안 보내면 예전처럼 저장된다(하위호환)", legacy.status === 200 && raw.prepare("SELECT place FROM classes WHERE id='c1'").get().place === "2층", JSON.stringify(legacy.json));

  /* 같은 값으로 다시 저장 — 버전이 밀리지 않는다 */
  const before = raw.prepare("SELECT updated_at FROM classes WHERE id='c1'").get().updated_at;
  await sleep(5);
  await call("PUT", "/api/classes", { classes: [{ id: "c1", name: "노래교실", day: "금", time: "10:00-11:00", cap: 20, place: "2층" }], deletes: [] });
  ok("값이 같은 저장은 updated_at 을 밀지 않는다", raw.prepare("SELECT updated_at FROM classes WHERE id='c1'").get().updated_at === before);
}

console.log(`\n${fail ? "✗" : "✓"} concurrency: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
