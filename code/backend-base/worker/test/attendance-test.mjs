/*
 * PUT /api/attendance 계약 테스트 — 2026-09-03 묶음 B 변경분.
 *
 * 왜 새 파일인가: control-test.mjs 는 "3모드 접근 판정" 을 보는 파일이고 같은 시각에 다른
 * 작업이 그 기준선을 세고 있다. 출결 저장 계약은 성격도 다르고 기준선도 따로 세는 편이
 * 나중에 무엇이 깨졌는지 읽기 쉽다.
 *
 * 보는 것 네 가지 — 전부 이번에 서버에서 막기로 한 것들이다:
 *   1. sessionDate 형식 방어(배열이 오면 403 이 아니라 400 + 원인)
 *   2. C2 삭제 계약(빈 상태 = 그 회차 행 삭제)
 *   3. 미래 날짜 차단(관리자도 막힌다)
 *   4. skipped 가시화(이 반 등록이 아닌 회원번호가 응답에 남는다)
 *
 * 실행: cd backend-base/worker && node test/attendance-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { registerAttendanceRoutes } from "../src/attendance.js";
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

/* 라우트가 쓰는 KST 날짜와 **같은 방식**으로 계산한다 — 여기서 로컬 날짜를 쓰면
   자정 전후로만 깨지는 테스트가 된다(그런 실패는 아무도 재현하지 못한다). */
const kst = (offsetDays = 0) =>
  new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);

/* C1 회차 계산 — 프론트와 같은 식이어야 한다(계약서의 식을 그대로 옮겼다). */
const roundNoOf = (isoDate) => {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;
};

// ── 환경 만들기: 컨트롤 DB + 기관 DB(DB_SAMPLE) ────────────────────────────────
const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_SAMPLE: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "sample-center.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
};

await registerInstitution(env, "pm@sample-center.example.org", "sample-test.or.kr", "sample");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });

const raw = env.DB_SAMPLE._raw;
raw.exec(`
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c1', '노래교실', '금', '10:00', 20);
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c2', '실버요가', '금', '14:00', 15);
  INSERT INTO members (member_no, name) VALUES ('M001', '가나다');
  INSERT INTO members (member_no, name) VALUES ('M002', '라마바');
  INSERT INTO members (member_no, name) VALUES ('M003', '사아자');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (1, 'c1', 'M001', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (2, 'c1', 'M002', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (3, 'c2', 'M003', 'active');
`);

const partialApp = new Hono();
registerAttendanceRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */

const admToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });
const usrToken = await issueSessionToken(env, { email: "tch@sample-test.or.kr", name: "강사", provider: "test" });

async function put(body, token = admToken) {
  const res = await app.request("/api/attendance", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: JSON.stringify(body),
  }, env);
  return { status: res.status, json: await res.json() };
}
const countAtt = () => raw.prepare("SELECT COUNT(*) AS n FROM attendance").all()[0].n;
const statusOf = (enrollmentId, roundNo) => {
  const r = raw.prepare("SELECT status FROM attendance WHERE enrollment_id = ? AND round_no = ?")
    .all(enrollmentId, roundNo);
  return r.length ? r[0].status : null;
};

const TODAY = kst();
const ROUND = roundNoOf(TODAY);

// ── 0. 준비가 됐는지부터 ──────────────────────────────────────────────────
section("0. 시험 환경");
ok("관리자 토큰이 발급된다", typeof admToken === "string" && admToken.length > 20);
ok("기관 DB 에 수업·명단이 들어갔다", raw.prepare("SELECT COUNT(*) AS n FROM enrollments").all()[0].n === 3);

// ── 1. 정상 저장 ───────────────────────────────────────────────────────────
section("1. 정상 저장 — 관리자가 오늘 회차를 저장한다");
let r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY,
                    rows: [{ memberNo: "M001", status: "출석" }, { memberNo: "M002", status: "결석" }] });
ok("200 이다", r.status === 200, JSON.stringify(r.json));
ok("saved 에 두 명", (r.json.saved || []).length === 2, JSON.stringify(r.json.saved));
ok("D1 에 두 행이 들어갔다", countAtt() === 2, String(countAtt()));
ok("M002 는 결석으로 남았다", statusOf(2, ROUND) === "결석", String(statusOf(2, ROUND)));

// ── 2. 입력 방어 — sessionDate ─────────────────────────────────────────────
section("2. sessionDate 형식 방어 (배열이 403 뒤로 숨지 않는다)");
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: [TODAY, "2026-09-11"],
                rows: [{ memberNo: "M001", status: "출석" }] });
ok("배열은 400 이다(403 아님)", r.status === 400, `${r.status} ${r.json.error}`);
ok("배열이라고 말해 준다", /배열/.test(r.json.error || ""), r.json.error);
ok("sessionDate 가 원인임을 밝힌다", /sessionDate/.test(r.json.error || ""), r.json.error);

r = await put({ classId: "c1", roundNo: ROUND, sessionDate: "2026/09/03",
                rows: [{ memberNo: "M001", status: "출석" }] });
ok("구분자가 다른 날짜도 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: "2026-02-31",
                rows: [{ memberNo: "M001", status: "출석" }] });
ok("없는 날짜(2026-02-31)도 400", r.status === 400, `${r.status} ${r.json.error}`);
r = await put({ classId: "c1", roundNo: "회차아님", sessionDate: TODAY,
                rows: [{ memberNo: "M001", status: "출석" }] });
ok("roundNo 가 숫자가 아니면 400", r.status === 400 && /roundNo/.test(r.json.error || ""), `${r.status} ${r.json.error}`);
ok("여기까지 D1 은 그대로다", countAtt() === 2, String(countAtt()));

// ── 3. C2 삭제 계약 ────────────────────────────────────────────────────────
section("3. C2 — 빈 상태는 그 회차 기록 삭제");
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: "" }] });
ok("200 이다", r.status === 200, JSON.stringify(r.json));
ok("deleted 에 M002", (r.json.deleted || []).includes("M002"), JSON.stringify(r.json.deleted));
ok("saved 에는 넣지 않는다", !(r.json.saved || []).includes("M002"), JSON.stringify(r.json.saved));
ok("잘못 찍은 결석이 실제로 지워졌다", statusOf(2, ROUND) === null);
ok("옆 사람 기록은 그대로다", statusOf(1, ROUND) === "출석");

r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002", status: null }] });
ok("null 도 삭제로 받는다(200)", r.status === 200 && (r.json.deleted || []).includes("M002"), JSON.stringify(r.json));
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M002" }] });
ok("status 키가 아예 없으면 400 (오타로 지워지지 않게)", r.status === 400, `${r.status} ${r.json.error}`);
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "지각" }] });
ok("모르는 상태는 그대로 400", r.status === 400 && /허용값/.test(r.json.error || ""), r.json.error);

// ── 4. 미래 날짜 차단 ──────────────────────────────────────────────────────
section("4. 미래 날짜는 관리자도 저장할 수 없다");
const TOMORROW = kst(1);
/* M002 로 시험한다 — 바로 위에서 지워 둬서 지금은 행이 없다. 행이 생기는지만 보면
   "미래 결석이 D1 에 흘러 들어갔는가" 를 그대로 확인할 수 있다.
   (주 1회 계약상 내일은 오늘과 같은 주차일 수도, 다음 주차일 수도 있다 — 둘 다 봐야 한다.) */
const beforeFuture = countAtt();
r = await put({ classId: "c1", roundNo: roundNoOf(TOMORROW), sessionDate: TOMORROW,
                rows: [{ memberNo: "M002", status: "결석" }] });
ok("내일은 400 이다", r.status === 400, `${r.status} ${r.json.error}`);
ok("오늘 날짜를 알려 준다", (r.json.error || "").includes(TODAY), r.json.error);
ok("미래 결석이 D1 에 남지 않았다",
  statusOf(2, roundNoOf(TOMORROW)) === null && statusOf(2, ROUND) === null && countAtt() === beforeFuture,
  `${statusOf(2, roundNoOf(TOMORROW))} / ${beforeFuture} → ${countAtt()}`);

const YESTERDAY = kst(-1);
// 지난 회차는 7일 전 — 회차는 목~수 7일 단위라 어제는 요일에 따라 오늘과 같은 회차일 수 있다(그러면 아래 5절의
// 강사 '오늘 저장'이 같은 회차·다른 날짜 규칙에 걸려 403 이 된다. 시험이 목요일에만 통과하던 원인).
const LAST_ROUND_DAY = kst(-7);
r = await put({ classId: "c1", roundNo: roundNoOf(LAST_ROUND_DAY), sessionDate: LAST_ROUND_DAY,
                rows: [{ memberNo: "M001", status: "공결" }] });
ok("지난 회차 정정은 관리자에게 그대로 열려 있다", r.status === 200, `${r.status} ${r.json.error}`);

// ── 5. 사용자(강사) 모드 ───────────────────────────────────────────────────
section("5. 사용자 모드는 당일만");
r = await put({ classId: "c1", roundNo: roundNoOf(YESTERDAY), sessionDate: YESTERDAY,
                rows: [{ memberNo: "M001", status: "출석" }] }, usrToken);
ok("어제 저장은 403", r.status === 403, `${r.status} ${r.json.error}`);
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY,
                rows: [{ memberNo: "M001", status: "출석" }] }, usrToken);
ok("오늘 저장은 200", r.status === 200, `${r.status} ${r.json.error}`);
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: [TODAY],
                rows: [{ memberNo: "M001", status: "출석" }] }, usrToken);
ok("사용자 모드에서도 형식 오류가 400 으로 먼저 잡힌다", r.status === 400, `${r.status} ${r.json.error}`);

// ── 6. skipped 가시화 ──────────────────────────────────────────────────────
section("6. 이 반 등록이 아닌 회원번호는 응답에 남는다");
r = await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY,
                rows: [{ memberNo: "M001", status: "출석" }, { memberNo: "M003", status: "출석" }] });
ok("200 이다", r.status === 200, JSON.stringify(r.json));
ok("M003 은 skipped 로 떨어진다", (r.json.skipped || []).some((x) => x.memberNo === "M003"), JSON.stringify(r.json.skipped));
ok("건너뛴 이유가 붙는다", /등록/.test((r.json.skipped || [])[0]?.reason || ""), JSON.stringify(r.json.skipped));
ok("회원번호만 뽑은 목록도 준다", (r.json.skippedMemberNos || []).includes("M003"), JSON.stringify(r.json.skippedMemberNos));
ok("남의 반(c2) 행은 건드리지 않았다", statusOf(3, ROUND) === null);

// ── 7. C1 전제 — 같은 날은 몇 번을 저장해도 한 행 ──────────────────────────
section("7. C1 — 같은 날짜는 회차 번호가 같아 한 행으로 모인다");
const before = countAtt();
await put({ classId: "c1", roundNo: ROUND, sessionDate: TODAY, rows: [{ memberNo: "M001", status: "결석" }] });
await put({ classId: "c1", roundNo: roundNoOf(TODAY), sessionDate: TODAY, rows: [{ memberNo: "M001", status: "공결" }] });
ok("행이 늘지 않는다", countAtt() === before, `${before} → ${countAtt()}`);
ok("마지막 값으로 덮인다", statusOf(1, ROUND) === "공결", String(statusOf(1, ROUND)));
ok("서로 다른 날은 회차가 갈린다", roundNoOf(TODAY) !== roundNoOf(kst(7)));

section("8. 매일 수업 — 같은 주의 서로 다른 날짜를 보존한다");
raw.exec("DELETE FROM attendance WHERE enrollment_id=3; UPDATE classes SET recurrence='daily' WHERE id='c2'");
const yesterday=kst(-1);
await put({classId:'c2',roundNo:1,sessionDate:yesterday,rows:[{memberNo:'M003',status:'출석'}]});
await put({classId:'c2',roundNo:1,sessionDate:TODAY,rows:[{memberNo:'M003',status:'결석'}]});
ok('매일 출석은 서로 다른 날짜를 덮어쓰지 않는다',raw.prepare("SELECT COUNT(*) n FROM attendance WHERE enrollment_id=3 AND session_date IN (?,?)").get(yesterday,TODAY).n===2);
await put({classId:'c2',roundNo:1,sessionDate:yesterday,rows:[{memberNo:'M003',status:''}]});
ok('매일 출석 초기화도 해당 날짜만 삭제한다',raw.prepare("SELECT COUNT(*) n FROM attendance WHERE enrollment_id=3 AND session_date=?").get(TODAY).n===1);
raw.prepare("UPDATE classes SET recurrence='biweekly',anchor_date=? WHERE id='c2'").run(TODAY);
ok('격주의 예정일이 아닌 날에는 저장을 막는다',(await put({classId:'c2',roundNo:1,sessionDate:yesterday,rows:[{memberNo:'M003',status:'출석'}]})).status===400);

raw.exec("UPDATE classes SET recurrence='daily' WHERE id='c2'");
let publicClasses=await (await app.request('/api/public/sample/classes',{},env)).json();
ok('공개 수업 목록에 매일 수업과 반복 정보가 나온다',publicClasses.classes.some(c=>c.id==='c2'&&c.recurrence==='daily'));
raw.prepare("UPDATE classes SET recurrence='biweekly',anchor_date=? WHERE id='c2'").run(yesterday);
publicClasses=await (await app.request('/api/public/sample/classes',{},env)).json();
ok('격주 수업의 쉬는 날에는 오늘의 수업 목록에서 제외된다',!publicClasses.classes.some(c=>c.id==='c2'));

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
