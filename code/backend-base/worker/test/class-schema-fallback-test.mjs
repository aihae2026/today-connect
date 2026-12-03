/*
 * 반복주기 칸이 **없는** 기관 DB 에서도 서버가 죽지 않는가 — 배포 순서 사고 방지선.
 *
 * 왜 이 파일이 있는가:
 *   워커 배포와 D1 이행(sql/migrate-d1-recurrence.sql)은 다른 명령이라 반드시 어긋나는
 *   순간이 생긴다. 이행보다 배포가 먼저 나가면 classes.recurrence 를 부르는 질의가 전부
 *   `no such column` 으로 죽는다 — 출석부도, 로그인 전 공개 화면도. 운영 기관에서 그 창은
 *   사람이 SQL 을 치는 시간만큼 열려 있고, **새 기관을 열 때마다 같은 창이 다시 생긴다.**
 *   그래서 "칸이 없으면 옛 경로로 퇴행한다" 를 검사로 못박는다(src/class-schema.js).
 *
 * 여기서 보는 것:
 *   1. 칸 없는 DB 에서 조회 네 경로 + 저장 두 경로가 던지지 않고 200 이다
 *   2. 그때 recurrence 는 전부 'weekly' · anchorDate 는 빈 값이다(= 반복주기 도입 전 동작)
 *   3. 칸 있는 DB 에서는 daily·biweekly 가 그대로 내려온다(방어 코드가 정상 경로를 안 망쳤다)
 *   4. 같은 수업의 응답 DTO 가 두 상태에서 같다 — 프런트가 두 상태를 구분할 필요가 없어야 한다
 *   5. 칸 없는 DB 에 저장해도 나머지 칸이 정확히 들어간다(위치 인자 ?N 어긋남 잡기)
 *   6. false 는 캐시되지 않는다 — 이행을 건 뒤 **재시작 없이** 새 경로로 바뀐다
 *   7. 한 기관의 false 가 다른 기관의 true 를 오염시키지 않는다
 *
 * 실행: cd backend-base/worker && node test/class-schema-fallback-test.mjs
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
import { hasRecurrenceColumns, RECURRENCE_DEFAULT } from "../src/class-schema.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/* 라우트와 **같은 방식**으로 KST 날짜를 만든다 — 로컬 날짜를 쓰면 자정 전후로만 깨지는
   테스트가 되고, 그런 실패는 아무도 재현하지 못한다(attendance-test.mjs 와 같은 이유). */
const kst = (offsetDays = 0) =>
  new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
const TODAY = kst();
const DAY_OF = (iso) => "일월화수목금토"[new Date(iso + "T00:00:00Z").getUTCDay()];

const SCHEMA = read("../../sql/schema-d1.sql");
const MIGRATION = read("../../sql/migrate-d1-recurrence.sql");

/* 옛 스키마 만들기 — 이행 전 기관 DB 를 그대로 흉내 낸다. 정본 스키마에서 두 줄만 덜어 낸다
   (따로 옛 스키마 파일을 두면 정본이 바뀔 때 조용히 갈린다). */
const LEGACY_SCHEMA = SCHEMA
  .replace(/^[ \t]*recurrence[ \t]+TEXT NOT NULL DEFAULT 'weekly'.*\r?\n/m, "")
  .replace(/^[ \t]*anchor_date[ \t]+TEXT NULL,[ \t]*\r?\n/m, "");

const legacyD1 = () => makeD1(LEGACY_SCHEMA);

// ── 환경: 컨트롤 DB + 기관 둘(sample = 이행 전 · demo = 이행 후) ───────────────────
const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_SAMPLE: legacyD1(),                       /* 칸이 없는 기관 — 오늘의 운영 DB 와 같은 상태 */
  DB_DEMO: makeD1(SCHEMA),                  /* 칸이 있는 기관 — 이행을 이미 건 상태 */
  DEV_EMAIL_DOMAIN: "sample-center.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
};

await registerInstitution(env, "pm@sample-center.example.org", "sample-test.or.kr", "sample");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });
await registerInstitution(env, "pm@sample-center.example.org", "demo-test.or.kr", "demo");
await setupInstitution(env, "adm@demo-test.or.kr", "demo-test.or.kr", { name: "엠브이피테스트관" });

const oldRaw = env.DB_SAMPLE._raw;
const newRaw = env.DB_DEMO._raw;

/* 두 DB 에 **글자 그대로 같은** 수업 한 줄(cx)을 넣는다 — 4번(DTO 동일성)의 기준선이다.
   ★ 2026-10-14 — updated_at 을 고정값으로 넣는다. S3 로 DTO 에 updatedAt(attendance.js toClassDto)이 실리면서,
     두 DB 에 따로 INSERT 한 행의 DEFAULT(ms 정밀도 now)가 경계를 넘으면 "글자 하나까지 같다" 가 간헐적으로
     깨졌다(부하 시 24회 중 2회). 비교 대상은 반복주기 방어 코드지 시각이 아니다. */
const SAME_CLASS = `
  INSERT INTO classes (id, name, term, day, time, start_time, end_time, place, tch, mgr, cap, enr, wait, created_at, updated_at)
  VALUES ('cx', '같은수업', '2026-1학기', '${DAY_OF(TODAY)}', '09:00-10:00', '09:00', '10:00', '3층 강당', '김강사', '박직원', 20, 2, 1,
          '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');
`;
oldRaw.exec(`
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c1', '노래교실', '${DAY_OF(TODAY)}', '10:00', 20);
  INSERT INTO members (member_no, name) VALUES ('M001', '가나다');
  INSERT INTO members (member_no, name) VALUES ('M002', '라마바');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (1, 'c1', 'M001', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (2, 'c1', 'M002', 'active');
  ${SAME_CLASS}
`);
newRaw.exec(SAME_CLASS);

const partialApp = new Hono();
registerAttendanceRoutes(partialApp);
registerCatalogRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */

const yhToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });
const demoToken = await issueSessionToken(env, { email: "adm@demo-test.or.kr", name: "관리자", provider: "test" });

const call = async (url, token, init = {}) => {
  const headers = { ...(init.headers || {}) };
  if (token) headers.Authorization = "Bearer " + token;
  if (init.body) headers["Content-Type"] = "application/json";
  const res = await app.request(url, { ...init, headers }, env);
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json };
};
const put = (url, token, body) => call(url, token, { method: "PUT", body: JSON.stringify(body) });
const classOf = (list, id) => (list || []).find((x) => x.id === id);

// ── 0. 시험 환경이 정말 "칸 없는 DB" 인가 ──────────────────────────────────
section("0. 시험 환경 — 옛 스키마에 정말 칸이 없는가");
const colsOf = (raw) => new Set(raw.prepare("PRAGMA table_info(classes)").all().map((r) => r.name));
ok("옛 DB 에 recurrence 가 없다", !colsOf(oldRaw).has("recurrence"));
ok("옛 DB 에 anchor_date 가 없다", !colsOf(oldRaw).has("anchor_date"));
ok("새 DB 에는 둘 다 있다", colsOf(newRaw).has("recurrence") && colsOf(newRaw).has("anchor_date"));
/* 폴백 기본값은 이행 SQL 의 DEFAULT 와 **같아야** 한다. 갈리면 "이행 전 화면" 과
   "이행 후 화면" 이 달라진다 — 그 어긋남을 사람 눈으로 잡을 방법이 없어 여기서 못박는다. */
ok(`이행 SQL 의 DEFAULT 와 폴백 기본값이 같다('${RECURRENCE_DEFAULT}')`,
  new RegExp(`recurrence[^;]*DEFAULT '${RECURRENCE_DEFAULT}'`).test(MIGRATION), MIGRATION.trim());

// ── 1. 칸 없는 DB — 여섯 경로가 던지지 않는다 ─────────────────────────────
section("1. 칸 없는 DB 에서 조회·저장이 던지지 않는다");
let r = await call("/api/classes", yhToken);
ok("GET /api/classes 가 200", r.status === 200, JSON.stringify(r.json));
const yhClasses = r.json?.classes;

let pub = await call("/api/public/sample/classes", null);
ok("GET /api/public/:slug/classes 가 200 (로그인 전 화면)", pub.status === 200, JSON.stringify(pub.json));
ok("오늘 수업이 실제로 내려온다(빈 목록으로 퇴행하지 않는다)",
  !!classOf(pub.json?.classes, "c1"), JSON.stringify(pub.json?.classes));

let rost = await call("/api/classes/c1/roster", yhToken);
ok("GET /api/classes/:id/roster 가 200", rost.status === 200, JSON.stringify(rost.json));
ok("명단이 비어 있지 않다", (rost.json?.roster || []).length === 2, JSON.stringify(rost.json?.roster));

let att = await put("/api/attendance", yhToken, {
  classId: "c1", roundNo: 1, sessionDate: TODAY,
  rows: [{ memberNo: "M001", status: "출석" }, { memberNo: "M002", status: "결석" }],
});
ok("PUT /api/attendance 가 200", att.status === 200, JSON.stringify(att.json));
ok("출결 두 줄이 실제로 들어갔다",
  oldRaw.prepare("SELECT COUNT(*) n FROM attendance").all()[0].n === 2);

let saved = await put("/api/classes", yhToken, { classes: [{ name: "새 수업", day: "화", cap: 9, time: "13:00-14:00" }] });
ok("PUT /api/classes 가 200", saved.status === 200, JSON.stringify(saved.json));
ok("수업이 실제로 만들어졌다", (saved.json?.created || []).length === 1, JSON.stringify(saved.json));

// ── 2. 그때 내려오는 값은 옛 동작과 같다 ───────────────────────────────────
section("2. 칸 없는 DB 의 기본값 — 전부 매주, 기준일 없음");
ok("GET /api/classes 의 recurrence 가 전부 'weekly'",
  yhClasses.length > 0 && yhClasses.every((x) => x.recurrence === "weekly"),
  JSON.stringify(yhClasses.map((x) => x.recurrence)));
ok("GET /api/classes 의 anchorDate 가 전부 빈 값",
  yhClasses.every((x) => x.anchorDate === ""), JSON.stringify(yhClasses.map((x) => x.anchorDate)));
ok("공개 목록의 recurrence 도 'weekly'",
  (pub.json.classes || []).every((x) => x.recurrence === "weekly"),
  JSON.stringify((pub.json.classes || []).map((x) => x.recurrence)));
ok("공개 목록의 anchorDate 도 빈 값", (pub.json.classes || []).every((x) => x.anchorDate === ""));
ok("출석부 수업 정보도 'weekly' · 빈 기준일",
  rost.json.class.recurrence === "weekly" && rost.json.class.anchorDate === "",
  JSON.stringify(rost.json.class));
/* 'weekly' 는 "모르겠다" 가 아니라 **도입 전과 같은 판정**이라는 뜻이다 — 요일만 본다. */
ok("오늘 요일이 아닌 수업은 공개 목록에서 빠진다(요일 판정이 살아 있다)",
  !classOf(pub.json.classes, (saved.json.created || [])[0]?.id) || DAY_OF(TODAY) === "화",
  JSON.stringify(pub.json.classes));

// ── 3. 칸 있는 DB — 정상 경로가 그대로다 ──────────────────────────────────
section("3. 칸 있는 DB 에서는 실제 반복주기가 그대로 내려온다");
newRaw.exec(`
  INSERT INTO classes (id, name, day, time, cap, recurrence) VALUES ('d1', '매일교실', '월', '09:00', 10, 'daily');
  INSERT INTO classes (id, name, day, time, cap, recurrence, anchor_date)
       VALUES ('b1', '격주교실', '${DAY_OF(TODAY)}', '11:00', 10, 'biweekly', '${TODAY}');
`);
let demo = await call("/api/classes", demoToken);
ok("GET /api/classes 가 200", demo.status === 200, JSON.stringify(demo.json));
ok("daily 가 그대로 내려온다", classOf(demo.json.classes, "d1")?.recurrence === "daily");
ok("biweekly 가 그대로 내려온다", classOf(demo.json.classes, "b1")?.recurrence === "biweekly");
ok("anchorDate 가 그대로 내려온다", classOf(demo.json.classes, "b1")?.anchorDate === TODAY);
ok("weekly 수업은 weekly 로 남는다", classOf(demo.json.classes, "cx")?.recurrence === "weekly");

let demoPub = await call("/api/public/demo/classes", null);
ok("공개 목록에 매일 수업이 나온다", !!classOf(demoPub.json?.classes, "d1"), JSON.stringify(demoPub.json));
ok("오늘이 기준일인 격주 수업도 나온다", !!classOf(demoPub.json.classes, "b1"));
newRaw.prepare("UPDATE classes SET anchor_date=? WHERE id='b1'").run(kst(-1));
demoPub = await call("/api/public/demo/classes", null);
ok("쉬는 주의 격주 수업은 빠진다", !classOf(demoPub.json.classes, "b1"));

let demoRost = await call("/api/classes/d1/roster", demoToken);
ok("출석부의 수업 정보에도 daily 가 실린다",
  demoRost.status === 200 && demoRost.json.class.recurrence === "daily", JSON.stringify(demoRost.json?.class));

// ── 4. DTO 동일성 ──────────────────────────────────────────────────────────
section("4. 두 상태의 응답 DTO 가 같다 — 프런트는 구분할 필요가 없다");
const oldCx = classOf(yhClasses, "cx");
const newCx = classOf(demo.json.classes, "cx");
ok("같은 수업이 두 DB 모두에서 조회된다", !!oldCx && !!newCx);
ok("weekly 수업이면 DTO 가 글자 하나까지 같다",
  JSON.stringify(oldCx) === JSON.stringify(newCx), `${JSON.stringify(oldCx)}\n      ${JSON.stringify(newCx)}`);

/* 칸 있는 쪽만 daily 로 바꾼 뒤, 반복주기 두 칸을 뺀 나머지가 여전히 같은지 본다 —
   "방어 코드가 다른 칸을 흘렸다" 를 잡는 자리다. 키 목록도 함께 본다(키가 사라지면
   프런트에서 undefined 가 되고, 값 비교만으로는 그게 안 보인다). */
newRaw.exec("UPDATE classes SET recurrence='daily' WHERE id='cx'");
const newCx2 = classOf((await call("/api/classes", demoToken)).json.classes, "cx");
const strip = (o) => { const { recurrence, anchorDate, ...rest } = o; return rest; };
ok("반복주기 두 칸 말고는 완전히 같다",
  JSON.stringify(strip(oldCx)) === JSON.stringify(strip(newCx2)),
  `${JSON.stringify(strip(oldCx))}\n      ${JSON.stringify(strip(newCx2))}`);
ok("키 목록이 같다(칸이 없다고 필드가 사라지지 않는다)",
  JSON.stringify(Object.keys(oldCx)) === JSON.stringify(Object.keys(newCx2)),
  `${Object.keys(oldCx)}\n      ${Object.keys(newCx2)}`);
newRaw.exec("UPDATE classes SET recurrence='weekly' WHERE id='cx'");

// ── 5. 칸 없는 DB 에 저장 — 위치 인자(?N)가 안 밀렸는가 ────────────────────
section("5. 칸 없는 DB 저장 — 나머지 칸이 제자리에 들어간다");
const rowOf = (id) => oldRaw.prepare("SELECT * FROM classes WHERE id=?").all(id)[0];
saved = await put("/api/classes", yhToken, {
  classes: [{
    id: "cnew", name: "가나다교실", term: "2026-2학기", day: "수", time: "14:30-15:30",
    place: "2층 프로그램실", tch: "이강사", mgr: "최직원", cap: 18, enr: 7, wait: 3,
  }],
});
ok("저장이 200", saved.status === 200, JSON.stringify(saved.json));
const madeId = (saved.json.created || [])[0]?.id;
const made = madeId ? rowOf(madeId) : null;
/* 하나라도 옆자리에 들어가면(예: cap 자리에 enr) 여기서 잡힌다 — 오류 없이 조용히 틀리는
   종류라 사람 눈으로는 못 지킨다. 그래서 칸을 하나씩 다 센다. */
ok("수업명", made?.name === "가나다교실", JSON.stringify(made));
ok("학기", made?.term === "2026-2학기", made?.term);
ok("요일", made?.day === "수", made?.day);
ok("시간", made?.time === "14:30-15:30", made?.time);
ok("시작시각", made?.start_time === "14:30", made?.start_time);
ok("종료시각", made?.end_time === "15:30", made?.end_time);
ok("장소", made?.place === "2층 프로그램실", made?.place);
ok("강사", made?.tch === "이강사", made?.tch);
ok("담당자", made?.mgr === "최직원", made?.mgr);
ok("정원", made?.cap === 18, String(made?.cap));
ok("등록", made?.enr === 7, String(made?.enr));
ok("대기", made?.wait === 3, String(made?.wait));

/* UPDATE 가지도 같은 방식으로. 보낸 칸만 바뀌고 안 보낸 칸은 살아 있어야 한다. */
await put("/api/classes", yhToken, {
  classes: [{ id: madeId, name: "이름만 바꾼 교실", day: "수", cap: 25, time: "14:30-15:30" }],
});
const after = rowOf(madeId);
ok("보낸 칸은 바뀐다(이름·정원)", after?.name === "이름만 바꾼 교실" && after?.cap === 25,
  JSON.stringify(after));
ok("안 보낸 칸은 그대로다(장소·강사·담당자·학기)",
  after?.place === "2층 프로그램실" && after?.tch === "이강사" &&
  after?.mgr === "최직원" && after?.term === "2026-2학기", JSON.stringify(after));
ok("안 보낸 등록·대기도 그대로다", after?.enr === 7 && after?.wait === 3, `${after?.enr}/${after?.wait}`);

// ── 6. 캐시 규칙 — false 는 캐시하지 않는다 ────────────────────────────────
section("6. 캐시 규칙 — false 는 캐시하지 않는다(이 설계의 핵심)");
/* 얇은 도구. db.js 의 wrap() 과 같은 모양이되 all() 만 있으면 된다. */
const tools = (d1) => ({ all: async (sql, ...b) => (await d1.prepare(sql).bind(...b).all()).results || [] });
const CACHE_KEY = "DB_CACHETEST";
const cacheDb = legacyD1();
const cacheTools = tools(cacheDb);
ok("칸이 없으면 false", (await hasRecurrenceColumns(cacheTools, CACHE_KEY)) === false);
ok("두 번 물어도 false (false 가 true 로 굳지 않는다)",
  (await hasRecurrenceColumns(cacheTools, CACHE_KEY)) === false);

/* ★ 여기가 핵심 — **실제 이행 SQL** 을 그대로 걸고, 프로세스를 재시작하지 않은 채 다시 묻는다.
   false 를 캐시했다면 이 검사가 실패한다(= 운영에서는 "고쳤는데 왜 그대로냐" 로 나타난다). */
cacheDb._raw.exec("INSERT INTO classes (id,name,day,time,cap) VALUES ('old1','이행전수업','월','10:00',5)");
cacheDb._raw.exec(MIGRATION);
ok("이행을 건 뒤에는 재시작 없이 true 로 바뀐다",
  (await hasRecurrenceColumns(cacheTools, CACHE_KEY)) === true);
ok(`이행 SQL 의 DEFAULT 덕에 기존 행이 '${RECURRENCE_DEFAULT}' 가 된다(폴백과 같은 값)`,
  cacheDb._raw.prepare("SELECT recurrence FROM classes WHERE id='old1'").all()[0].recurrence === RECURRENCE_DEFAULT);
/* 반대로 true 는 영구 캐시다 — 칸은 한 번 생기면 사라지지 않으므로 다시 물을 이유가 없다.
   같은 키로 옛 스키마 DB 를 들이밀어도 탐침을 다시 내지 않는 것으로 확인한다. */
ok("true 는 캐시된다(같은 키면 다시 묻지 않는다)",
  (await hasRecurrenceColumns(tools(legacyD1()), CACHE_KEY)) === true);

section("6-2. 라우트 전체에서도 재시작 없이 새 경로로 바뀐다");
oldRaw.exec(MIGRATION);
oldRaw.exec("UPDATE classes SET recurrence='daily' WHERE id='c1'");
const flipped = await call("/api/classes", yhToken);
ok("이행 직후 첫 요청부터 실제 값이 내려온다",
  classOf(flipped.json?.classes, "c1")?.recurrence === "daily",
  JSON.stringify((flipped.json?.classes || []).map((x) => [x.id, x.recurrence])));
ok("이행 전에 저장해 둔 수업들도 'weekly' 로 그대로 읽힌다",
  classOf(flipped.json.classes, "cx")?.recurrence === "weekly");

// ── 7. 기관 분리 ───────────────────────────────────────────────────────────
section("7. 기관마다 따로 기억한다 — 남의 기관 상태로 내 질의를 만들지 않는다");
const legacyKey = "DB_ISOLATE_OLD", modernKey = "DB_ISOLATE_NEW";
const legacyTools = tools(legacyD1()), modernTools = tools(makeD1(SCHEMA));
ok("이행 전 기관은 false", (await hasRecurrenceColumns(legacyTools, legacyKey)) === false);
ok("이행 후 기관은 true", (await hasRecurrenceColumns(modernTools, modernKey)) === true);
ok("옆 기관이 true 여도 이행 전 기관은 그대로 false",
  (await hasRecurrenceColumns(legacyTools, legacyKey)) === false);
ok("키가 없으면(순수 함수 직접 호출) 캐시하지 않고 그때그때 본다",
  (await hasRecurrenceColumns(legacyTools)) === false &&
  (await hasRecurrenceColumns(modernTools)) === true);
/* 탐침이 던지는 상황(예상 못 한 D1 오류)에서도 안전한 쪽으로 떨어져야 한다. */
const broken = { all: async () => { throw new Error("D1_ERROR: 예상 못 한 오류"); } };
ok("탐침이 실패하면 던지지 않고 false(옛 경로)로 떨어진다",
  (await hasRecurrenceColumns(broken, "DB_BROKEN")) === false);

// ── 8. 탐침 SELECT 의 성질 ────────────────────────────────────────────────
section("8. 탐침 SELECT — 판정을 PRAGMA 가 아니라 실제 질의로 한다");

/* ★ 행이 0개인 빈 표에서도 true 여야 한다. 탐침이 보는 것은 "행이 있는가" 가 아니라
   "이 질의가 해석되는가" 이기 때문이다. 여기서 false 가 나오면 **새로 연 기관**(수업 0개)이
   이행을 걸고도 계속 옛 경로로 돌게 된다 — 새 기관 사고가 그대로 남는다. */
const emptyNew = makeD1(SCHEMA);
ok("빈 표(행 0개)라도 칸이 있으면 true",
  (await hasRecurrenceColumns(tools(emptyNew), "DB_EMPTY_NEW")) === true,
  `행 수=${emptyNew._raw.prepare("SELECT COUNT(*) n FROM classes").all()[0].n}`);
ok("빈 표라도 칸이 없으면 false",
  (await hasRecurrenceColumns(tools(legacyD1()), "DB_EMPTY_OLD")) === false);

/* ★ 이행이 **반만** 걸린 DB — ALTER 두 줄 중 첫 줄만 성공한 상태. 실제로 가능한 사고이고,
   여기서 true 로 읽으면 그 뒤 모든 조회가 anchor_date 에서 500 이 난다(퇴행이 아니라 고장).
   그래서 탐침은 두 칸을 **함께** 부른다. */
const halfD1 = legacyD1();
const recurrenceAlter = MIGRATION.split("\n").find((l) => l.includes("ADD COLUMN recurrence"));
halfD1._raw.exec(recurrenceAlter);
const halfCols = new Set(halfD1._raw.prepare("PRAGMA table_info(classes)").all().map((r) => r.name));
ok("(준비) 정말 recurrence 만 있고 anchor_date 는 없다",
  halfCols.has("recurrence") && !halfCols.has("anchor_date"), [...halfCols].join(","));
ok("이행이 반만 걸린 DB 는 false — 한 칸만 보고 true 라 하지 않는다",
  (await hasRecurrenceColumns(tools(halfD1), "DB_HALF")) === false);

/* ── 로그 소음 — 이행 전 기관은 요청마다 이 경로를 탄다 ──────────────────────
   `no such column` 은 **정상 상태**라 한 줄도 찍으면 안 된다. 찍으면 운영 로그가 오류로
   도배돼 진짜 오류가 그 속에 묻힌다. 반대로 그 밖의 오류는 반드시 남아야 한다. */
const spyErrors = async (fn) => {
  const original = console.error;
  const calls = [];
  console.error = (...a) => { calls.push(a.map((x) => String(x)).join(" ")); };
  try { return { value: await fn(), calls }; } finally { console.error = original; }
};

const quiet = await spyErrors(() => hasRecurrenceColumns(tools(legacyD1()), "DB_QUIET"));
ok("이행 전(no such column)에는 false 이고", quiet.value === false);
ok("★ 로그를 한 줄도 내지 않는다(운영 로그 도배 방지)", quiet.calls.length === 0, quiet.calls.join(" | "));

/* classes 표 **자체가** 없는 DB. 던지면 안 되고, 이건 진짜 이상이므로 로그는 남아야 한다. */
const noTable = await spyErrors(() => hasRecurrenceColumns(tools(makeD1("CREATE TABLE 딴표 (x TEXT);")), "DB_NOTABLE"));
ok("classes 표가 없어도 던지지 않고 false", noTable.value === false);
ok("표가 없는 것은 진짜 이상이라 로그를 남긴다",
  noTable.calls.length === 1 && /스키마 확인 실패/.test(noTable.calls[0]), noTable.calls.join(" | "));
ok("로그에 원인이 실린다(no such table)", /no such table/i.test(noTable.calls[0] || ""), noTable.calls[0]);

const weird = await spyErrors(() => hasRecurrenceColumns(
  { all: async () => { throw new Error("D1_ERROR: 연결이 끊어졌습니다"); } }, "DB_WEIRD"));
ok("예상 못 한 오류도 false", weird.value === false);
ok("예상 못 한 오류는 로그를 남긴다", weird.calls.length === 1, weird.calls.join(" | "));

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
