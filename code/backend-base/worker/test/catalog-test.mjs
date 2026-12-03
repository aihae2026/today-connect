/*
 * 수업·명단 쓰기 검증 — 폴더(엑셀) 되읽기가 서버에 닿는 경로.
 *
 * 여기서 지키려는 것은 "저장이 된다" 가 아니라 **잘못된 파일 하나가 기관 데이터를 무너뜨리지
 * 않는다** 이다. 되읽기의 입력은 사람이 엑셀에서 고친 값이라 무엇이든 들어온다.
 *   · 틀린 줄은 그 줄만 건너뛰고 나머지는 저장된다
 *   · 본문에 없는 수업은 지워지지 않는다(전량 교체가 아니다)
 *   · 명단에서 빠진 사람은 지워지지 않고 inactive 로 내려간다 — 출결이 함께 사라지면 안 된다
 *   · 수업을 지우면 그 수업의 등록·출결·강사코드가 함께 지워진다(주인 없는 행을 남기지 않는다)
 *
 * 실행: cd backend-base/worker && node test/catalog-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeD1 } from "./d1-shim.mjs";
import { normalizeClass, upsertClasses, upsertRoster } from "../src/catalog.js";
import { openName, isSealed } from "../src/namebox.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = fs.readFileSync(path.join(here, "../../sql/schema-d1.sql"), "utf8");

/* db.js 의 wrap() 과 같은 모양의 얇은 도구 — 라우트가 아니라 순수 함수를 직접 부르는 테스트라
   dbFor(env, t) 를 거치지 않는다(그 자리는 라우트가 책임진다). */
function tools(d1) {
  const prep = (sql, binds) => d1.prepare(sql).bind(...binds);
  return {
    stmt: (sql, ...b) => prep(sql, b),
    one: (sql, ...b) => prep(sql, b).first(),
    all: async (sql, ...b) => (await prep(sql, b).all()).results || [],
    run: (sql, ...b) => prep(sql, b).run(),
    batch: (stmts) => d1.batch(stmts),
  };
}

/* ── 이름 봉투 (2026-09-11) ────────────────────────────────────────────────────
   upsertRoster 는 이제 ctx({env, instId}) 를 요구한다 — 이름을 봉투에 넣어 저장하므로
   열쇠 없이는 한 줄도 쓰지 않는다. 테스트에서도 **실제 crypto.subtle** 을 쓴다(Node 20+
   에 있다). 가짜 암호로 바꿔치기하면 "테스트만 통과하는 암호화" 가 되므로 하지 않는다. */
const TEST_KEK = Buffer.from(crypto.getRandomValues(new Uint8Array(32)))
  .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const env = { NAME_KEK: TEST_KEK };
const ctx = (instId = 1) => ({ env, instId });

const d1 = makeD1(schema);
const db = tools(d1);

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

// ── 1. 한 줄 정규화 ────────────────────────────────────────────────────────
section("1. 엑셀에서 온 값을 눕힌다");
ok("요일 표기 '월요일' 을 받아 준다", normalizeClass({ name: "가", day: "월요일", cap: 10 }).value.day === "월");
ok("시간의 물결표를 하이픈으로", normalizeClass({ name: "가", day: "월", cap: 10, time: "10:00~11:00" }).value.time === "10:00-11:00");
ok("정원이 비면 거부", normalizeClass({ name: "가", day: "월", cap: "" }).ok === false);
ok("수업명이 비면 거부", normalizeClass({ name: " ", day: "월", cap: 3 }).ok === false);
ok("모르는 요일은 거부", normalizeClass({ name: "가", day: "무", cap: 3 }).ok === false);
ok("정원의 '명' 같은 꼬리표를 떼고 읽는다", normalizeClass({ name: "가", day: "월", cap: "15명" }).value.cap === 15);

/* R1(2026-09-04 T2 v03) — 엑셀이 "10:00" 을 시간 서식으로 저장하면 되읽기는 0.4166… 을 받는다.
   서버는 되돌리지 않고 **그 줄만 건너뛴다**. 소수 문자열이 D1 에 앉는 것만 막는다. */
let rt = normalizeClass({ name: "가", day: "월", cap: 10, time: "0.4166666666666667" });
ok("엑셀 시간 일련값(소수 문자열)은 거부", rt.ok === false, JSON.stringify(rt));
ok("거부 이유가 고치는 법을 알려 준다", rt.ok === false && /엑셀 시간값/.test(rt.error) && /10:00-11:00/.test(rt.error), rt.error);
ok("숫자 그대로 와도 거부", normalizeClass({ name: "가", day: "월", cap: 10, time: 0.4166666666666667 }).ok === false);
/* N1(2026-09-04 재검증) — 사람이 점으로 적은 시간은 엑셀 시간값이 아니다. 예전 판정은 "-" 로 나눈 "10.00" 을
   소수로 보아 매 동기화마다 건너뛰었다. 엑셀 시간 일련값은 하루의 비율이라 [0,1) 에만 있다. */
ok("N1 — '10.00-11.00' 은 사람의 표기라 거부하지 않는다", normalizeClass({ name: "가", day: "월", cap: 10, time: "10.00-11.00" }).ok === true);
ok("N1 — '10.30' 도 거부하지 않는다", normalizeClass({ name: "가", day: "월", cap: 10, time: "10.30" }).ok === true);
ok("N1 — 1 이상의 소수(1.5)는 시간 일련값이 아니다", normalizeClass({ name: "가", day: "월", cap: 10, time: "1.5" }).ok === true);
ok("N1 — 0 이상 1 미만만 시간 일련값으로 거부(0.9999)", normalizeClass({ name: "가", day: "월", cap: 10, time: "0.9999" }).ok === false);
ok("한쪽만 소수여도 거부('10:00-0.4583')", normalizeClass({ name: "가", day: "월", cap: 10, time: "10:00-0.4583333333333333" }).ok === false);
ok("'.5' 처럼 앞 0 이 없는 소수도 거부", normalizeClass({ name: "가", day: "월", cap: 10, time: ".5" }).ok === false);
ok("정상 시간 '10:00-11:00' 은 그대로", normalizeClass({ name: "가", day: "월", cap: 10, time: "10:00-11:00" }).value.time === "10:00-11:00");
ok("빈 시간은 허용(형식 강제 없음 유지)", normalizeClass({ name: "가", day: "월", cap: 10, time: "" }).ok === true);
ok("'오전 10시' 같은 자유 표기는 그대로 허용", normalizeClass({ name: "가", day: "월", cap: 10, time: "오전 10시" }).ok === true);

/* #2 — 선택 문자열 열은 "안 줌(undefined)" 과 "빈 것("")" 을 구분해 돌려준다. */
let rv = normalizeClass({ name: "가", day: "월", cap: 10 }).value;
ok("term 키가 없으면 undefined(건드리지 마라)", rv.term === undefined);
ok("place·tch·mgr 도 키가 없으면 undefined", rv.place === undefined && rv.tch === undefined && rv.mgr === undefined);
rv = normalizeClass({ name: "가", day: "월", cap: 10, term: "", place: "  " }).value;
ok("빈 문자열·공백만이면 \"\"(지워라)", rv.term === "" && rv.place === "");
rv = normalizeClass({ name: "가", day: "월", cap: 10, term: null }).value;
ok("JSON null 은 안 줌으로 본다(화면이 GET 값을 되보내는 경우)", rv.term === undefined);
rv = normalizeClass({ name: "가", day: "월", cap: 10, term: " 2026-2학기 " }).value;
ok("값이 오면 다듬어서 그대로", rv.term === "2026-2학기");

// ── 2. 신규 저장 ───────────────────────────────────────────────────────────
section("2. 처음 저장하면 id 가 생긴다");
let r = await upsertClasses(db, {
  classes: [
    { name: "노래교실", day: "월", time: "10:00-11:00", cap: 15, place: "3층" },
    { name: "체조교실", day: "화", time: "14:00-15:00", cap: 12 },
    { name: "잘못된 줄", day: "무", cap: 5 },
  ],
});
ok("2건 저장", r.created.length === 2, JSON.stringify(r.created));
ok("틀린 줄 1건만 건너뛴다", r.skipped.length === 1, JSON.stringify(r.skipped));
ok("건너뛴 이유를 알려 준다", /요일/.test(r.skipped[0].reason), r.skipped[0].reason);
let rows = await db.all("SELECT id, name, day, cap, enr FROM classes ORDER BY name");
ok("DB 에 2행", rows.length === 2, JSON.stringify(rows));
ok("등록 인원은 0 으로 시작", rows.every((x) => x.enr === 0));
const 노래 = rows.find((x) => x.name === "노래교실");
const 체조 = rows.find((x) => x.name === "체조교실");

// ── 3. 같은 id 로 다시 보내면 고쳐진다 ─────────────────────────────────────
section("3. 같은 수업ID 로 다시 보내면 덮어쓴다(새로 만들지 않는다)");
r = await upsertClasses(db, { classes: [{ id: 노래.id, name: "노래교실(변경)", day: "수", time: "09:00-10:00", cap: 20 }] });
ok("갱신으로 잡힌다", r.updated.length === 1 && r.created.length === 0, JSON.stringify(r));
let one = await db.one("SELECT name, day, cap FROM classes WHERE id = ?1", 노래.id);
ok("이름·요일·정원이 바뀐다", one.name === "노래교실(변경)" && one.day === "수" && one.cap === 20, JSON.stringify(one));
ok("행이 늘지 않는다", (await db.all("SELECT id FROM classes")).length === 2);

// ── 4. 본문에 없는 수업은 남는다 ───────────────────────────────────────────
section("4. 전량 교체가 아니다 — 본문에 없는 수업은 지워지지 않는다");
r = await upsertClasses(db, { classes: [{ id: 노래.id, name: "노래교실(변경)", day: "수", time: "09:00-10:00", cap: 20 }] });
ok("체조교실이 그대로 있다", !!(await db.one("SELECT id FROM classes WHERE id = ?1", 체조.id)));
rows = await db.all("SELECT id, name, day, cap FROM classes ORDER BY name");
one = rows.find((x) => x.id === 체조.id);
ok("수업 1건 수정 payload 가 다른 수업 수를 줄이지 않는다", rows.length === 2, JSON.stringify(rows));
ok("수업 1건 수정 payload 가 다른 수업 내용을 건드리지 않는다", one && one.name === "체조교실" && one.day === "화" && one.cap === 12, JSON.stringify(one));

// ── 5. 모르는 id 는 새 수업이 된다 ─────────────────────────────────────────
section("5. 이 기관에 없는 수업ID 가 오면 그 문자열을 PK 로 받지 않는다");
r = await upsertClasses(db, { classes: [{ id: "남의기관-id-1", name: "미술교실", day: "목", cap: 8 }] });
ok("새로 만든 것으로 잡힌다", r.created.length === 1, JSON.stringify(r));
ok("받은 id 를 그대로 쓰지 않는다", r.created[0].id !== "남의기관-id-1", r.created[0].id);
const 미술 = r.created[0];

// ── 6. 명단 ────────────────────────────────────────────────────────────────
section("6. 명단 — 회원번호가 없으면 서버가 준다");
let m = await upsertRoster(db, 노래.id, {
  members: [
    { memberNo: "2026001", name: "김OO" },
    { name: "이OO" },          /* 엑셀에서 이름만 적어 넣은 새 참여자 */
    { name: "" },              /* 빈 줄 */
  ],
}, ctx());
ok("2명 연결", m.linked.length === 2, JSON.stringify(m.linked));
ok("빈 줄은 건너뛴다", m.skipped.length === 1, JSON.stringify(m.skipped));
ok("번호를 새로 준 사람이 보고된다", m.assigned.length === 1 && m.assigned[0].name === "이OO", JSON.stringify(m.assigned));
ok("기존 번호(2026001) 다음으로 이어진다", Number(m.assigned[0].memberNo) === 2026002, m.assigned[0].memberNo);
one = await db.one("SELECT enr FROM classes WHERE id = ?1", 노래.id);
ok("classes.enr 을 다시 센다", one.enr === 2, JSON.stringify(one));

// ── 7. 명단에서 빠진 사람 ──────────────────────────────────────────────────
section("7. 명단에서 빠진 사람은 지우지 않고 inactive 로 내린다");
/* 출결을 한 칸 남겨 두고 뺀다 — 등록을 지우면 이 기록이 함께 사라진다. */
const enr1 = await db.one("SELECT id FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026001");
await db.run("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?1, 1, '2026-09-01', '출석')", enr1.id);
m = await upsertRoster(db, 노래.id, { members: [{ memberNo: "2026002", name: "이OO" }], removes: ["2026001"] }, ctx());
one = await db.one("SELECT status FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026001");
ok("등록 행이 남아 있다", !!one, "행이 사라졌다");
ok("상태만 inactive", one && one.status === "inactive", JSON.stringify(one));
ok("출결 기록이 살아 있다", (await db.all("SELECT id FROM attendance WHERE enrollment_id = ?1", enr1.id)).length === 1);
one = await db.one("SELECT enr FROM classes WHERE id = ?1", 노래.id);
ok("enr 이 1 로 줄어든다", one.enr === 1, JSON.stringify(one));

// ── 8. 다시 넣으면 살아난다 ────────────────────────────────────────────────
section("8. 실수로 지운 사람을 다시 넣으면 그대로 살아난다");
m = await upsertRoster(db, 노래.id, { members: [{ memberNo: "2026001", name: "김OO" }, { memberNo: "2026002", name: "이OO" }] }, ctx());
one = await db.one("SELECT status FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026001");
ok("active 로 돌아온다", one.status === "active", JSON.stringify(one));
ok("출결도 그대로", (await db.all("SELECT id FROM attendance WHERE enrollment_id = ?1", enr1.id)).length === 1);

// ── 8-1. 작은 payload 도 같은 upsertRoster 계약을 쓴다 ─────────────────────
section("8-1. 작은 명단 payload — 이름 수정과 퇴록이 기존 행을 보존한다");
const enr2 = await db.one("SELECT id FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026002");
await db.run("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?1, 2, '2026-09-08', '출석')", enr2.id);

m = await upsertRoster(db, 노래.id, { members: [{ memberNo: "2026002", name: "이OO(수정)" }] }, ctx());
ok("회원 1명 이름 수정도 같은 저장 경로로 처리된다", m.ok === true && m.linked.length === 1 && m.linked[0].memberNo === "2026002", JSON.stringify(m));
let savedName = await db.one("SELECT name FROM members WHERE member_no = '2026002'");
ok("수정된 이름은 DB 에 봉투로 저장된다", isSealed(savedName.name), JSON.stringify(savedName));
let openedName = await openName(env, savedName.name, 1, "2026002");
ok("수정된 이름은 같은 기관·회원번호로 조회된다", openedName.name === "이OO(수정)" && openedName.sealed && !openedName.broken, JSON.stringify(openedName));
one = await db.one("SELECT status FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026001");
ok("이름 1명 수정 payload 가 다른 등록 상태를 건드리지 않는다", one.status === "active", JSON.stringify(one));
ok("이름 1명 수정 payload 가 다른 출결을 건드리지 않는다", (await db.all("SELECT id FROM attendance WHERE enrollment_id = ?1", enr1.id)).length === 1);

m = await upsertRoster(db, 노래.id, { removes: ["2026001"] }, ctx());
one = await db.one("SELECT status FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026001");
ok("removes 1명만 보내도 inactive 처리된다", m.ok === true && one.status === "inactive", JSON.stringify({ m, one }));
one = await db.one("SELECT status FROM enrollments WHERE class_id = ?1 AND member_no = ?2", 노래.id, "2026002");
ok("removes 1명 payload 가 다른 등록을 건드리지 않는다", one.status === "active", JSON.stringify(one));
ok("removes 1명 payload 가 뺀 사람의 출결을 지우지 않는다", (await db.all("SELECT id FROM attendance WHERE enrollment_id = ?1", enr1.id)).length === 1);
ok("removes 1명 payload 가 다른 사람의 출결도 건드리지 않는다", (await db.all("SELECT id FROM attendance WHERE enrollment_id = ?1", enr2.id)).length === 1);
one = await db.one("SELECT enr FROM classes WHERE id = ?1", 노래.id);
ok("removes 1명 payload 뒤 enr 은 active 만 센다", one.enr === 1, JSON.stringify(one));

// ── 9. 수업 삭제 ───────────────────────────────────────────────────────────
section("9. 수업을 지우면 그 수업의 등록·출결·강사코드가 함께 지워진다");
await db.run("INSERT INTO instructor_codes (class_id, code) VALUES (?1, '123456')", 노래.id);
r = await upsertClasses(db, { deletes: [노래.id] });
ok("삭제 1건", r.deleted.length === 1, JSON.stringify(r));
ok("수업이 없다", !(await db.one("SELECT id FROM classes WHERE id = ?1", 노래.id)));
ok("등록도 없다", (await db.all("SELECT id FROM enrollments WHERE class_id = ?1", 노래.id)).length === 0);
ok("출결도 없다", (await db.all("SELECT id FROM attendance WHERE enrollment_id = ?1", enr1.id)).length === 0);
ok("강사코드도 없다", !(await db.one("SELECT code FROM instructor_codes WHERE class_id = ?1", 노래.id)));
ok("회원 자체는 남는다(다른 수업에서 쓸 수 있다)", !!(await db.one("SELECT member_no FROM members WHERE member_no = '2026001'")));

// ── 10. 없는 것을 지우라고 하면 ───────────────────────────────────────────
section("10. 없는 수업을 지우라고 하면 조용히 넘기지 않고 알려 준다");
r = await upsertClasses(db, { deletes: ["없는id"] });
ok("삭제 0건", r.deleted.length === 0);
ok("건너뛴 이유가 있다", r.skipped.length === 1 && /없습니다/.test(r.skipped[0].reason), JSON.stringify(r.skipped));

// ── 11. 같은 요청에서 저장과 삭제를 함께 ──────────────────────────────────
section("11. 같은 수업을 저장하면서 동시에 지우라고 하면 삭제를 무시한다");
r = await upsertClasses(db, { classes: [{ id: 체조.id, name: "체조교실", day: "화", cap: 12 }], deletes: [체조.id] });
ok("삭제되지 않는다", !!(await db.one("SELECT id FROM classes WHERE id = ?1", 체조.id)));
ok("이유를 알려 준다", r.skipped.some((x) => /저장과 삭제/.test(x.reason)), JSON.stringify(r.skipped));

// ── 12. 없는 수업의 명단 ──────────────────────────────────────────────────
section("12. 없는 수업의 명단은 404");
m = await upsertRoster(db, "없는id", { members: [{ name: "박OO" }] }, ctx());
ok("거부된다", m.ok === false && m.status === 404, JSON.stringify(m));

// ── 13. term — 본문에 없는 열은 지워지지 않는다 ───────────────────────────
section("13. 시트에 없는 열(term)을 빼고 보내도 D1 의 학기가 NULL 로 지워지지 않는다");
/* 2026-09-04 T3 실측 — [수업] 시트에 학기 열이 없어 fsApplyPlan PUT 본문에 term 이 없다. 그 한 번의
   동기화로 '2026-2학기' 가 null 이 됐다. enr·wait 과 같은 COALESCE 규칙을 term·place·tch·mgr 에도 건다. */
r = await upsertClasses(db, { classes: [{ name: "학기수업", day: "금", time: "10:00-11:00", cap: 20, term: "2026-2학기", place: "2층 강당", tch: "이강사", mgr: "이과장" }] });
const 학기 = r.created[0];
one = await db.one("SELECT term, place, tch, mgr FROM classes WHERE id = ?1", 학기.id);
ok("처음 저장에서 term·place·tch·mgr 가 들어간다", one.term === "2026-2학기" && one.place === "2층 강당" && one.tch === "이강사" && one.mgr === "이과장", JSON.stringify(one));
/* 시트 되읽기 모양 그대로 — term 키 없음, 나머지는 있음 */
r = await upsertClasses(db, { classes: [{ id: 학기.id, name: "학기수업", day: "금", time: "10:00-11:30", cap: 25, place: "2층 강당", tch: "김강사", mgr: "이과장" }] });
one = await db.one("SELECT term, time, cap, tch FROM classes WHERE id = ?1", 학기.id);
ok("term 키 없이 보내도 학기가 그대로", one.term === "2026-2학기", JSON.stringify(one));
ok("보낸 열(시간·정원·강사)은 바뀐다", one.time === "10:00-11:30" && one.cap === 25 && one.tch === "김강사", JSON.stringify(one));
/* 일괄 업로드가 보내는 모양 — place·tch·mgr 키 자체가 없는 경우(앞으로 열이 빠질 때) */
r = await upsertClasses(db, { classes: [{ id: 학기.id, name: "학기수업", day: "금", time: "10:00-11:30", cap: 25 }] });
one = await db.one("SELECT term, place, tch, mgr FROM classes WHERE id = ?1", 학기.id);
ok("place·tch·mgr 키 없이 보내도 그대로", one.place === "2층 강당" && one.tch === "김강사" && one.mgr === "이과장", JSON.stringify(one));
ok("term 도 여전히 그대로", one.term === "2026-2학기", JSON.stringify(one));
/* JSON null — 화면이 GET 으로 받은 빈 열(null)을 그대로 되보낼 때. 지우는 뜻이 아니다. */
r = await upsertClasses(db, { classes: [{ id: 학기.id, name: "학기수업", day: "금", time: "10:00-11:30", cap: 25, term: null, place: null }] });
one = await db.one("SELECT term, place FROM classes WHERE id = ?1", 학기.id);
ok("null 로 보내도 지워지지 않는다", one.term === "2026-2학기" && one.place === "2층 강당", JSON.stringify(one));
/* "" 는 명시적으로 비운 것 — 지운다(사람이 셀을 비운 뜻을 존중). */
r = await upsertClasses(db, { classes: [{ id: 학기.id, name: "학기수업", day: "금", time: "10:00-11:30", cap: 25, place: "", term: "" }] });
one = await db.one("SELECT term, place, tch FROM classes WHERE id = ?1", 학기.id);
ok("빈 문자열을 명시하면 NULL 로 지워진다", one.term === null && one.place === null, JSON.stringify(one));
ok("같은 요청에서 안 보낸 열(tch)은 남는다", one.tch === "김강사", JSON.stringify(one));
/* 새 수업을 "" 로 만들면 빈 문자열이 아니라 NULL 로 앉는다(예전 s()||null 과 같은 결과) */
r = await upsertClasses(db, { classes: [{ name: "빈열수업", day: "토", cap: 5, place: "", term: "" }] });
one = await db.one("SELECT term, place FROM classes WHERE id = ?1", r.created[0].id);
ok("새 수업의 빈 열은 NULL(빈 문자열 아님)", one.term === null && one.place === null, JSON.stringify(one));

// ── 14. R1 — 엑셀 시간값은 D1 에 앉지 않는다 ─────────────────────────────
section("14. 엑셀 시간 일련값이 실린 줄은 건너뛰고, 나머지 줄과 기존 값은 그대로다");
const 시간전 = await db.one("SELECT time, start_time FROM classes WHERE id = ?1", 학기.id);
r = await upsertClasses(db, {
  classes: [
    { id: 학기.id, name: "학기수업", day: "금", time: "0.4166666666666667", cap: 25 },   /* 엑셀이 바꿔 놓은 셀 */
    { id: 체조.id, name: "체조교실", day: "화", time: "14:00-15:00", cap: 12 },
  ],
});
ok("소수 시간 줄만 건너뛴다", r.skipped.length === 1 && r.skipped[0].name === "학기수업", JSON.stringify(r.skipped));
ok("이유에 '엑셀 시간값' 이 있다", /엑셀 시간값/.test(r.skipped[0].reason), r.skipped[0].reason);
ok("정상 줄은 저장된다", r.updated.length === 1 && r.updated[0].id === 체조.id, JSON.stringify(r.updated));
one = await db.one("SELECT time, start_time FROM classes WHERE id = ?1", 학기.id);
ok("건너뛴 수업의 time·start_time 은 이전 값 그대로", one.time === 시간전.time && one.start_time === 시간전.start_time, JSON.stringify(one));
rows = await db.all("SELECT id, time, start_time FROM classes WHERE time LIKE '0.%' OR start_time LIKE '0.%' OR time LIKE '.%'");
ok("D1 어디에도 소수 시간이 없다", rows.length === 0, JSON.stringify(rows));

// ── 15. 회원번호 접두어 ────────────────────────────────────────────────────
section("15. 기존 회원번호가 전부 같은 접두어(M100001~)면 새 번호도 그 접두어를 잇는다");
/* 새 DB — 위 6절의 2026001 이 섞이면 '접두어 혼재' 가 되어 이 규칙이 발동하지 않는다(그것도 아래서 확인). */
{
  const db2 = tools(makeD1(schema));
  const c2 = (await upsertClasses(db2, { classes: [{ name: "실버요가", day: "금", cap: 15 }] })).created[0];
  let m2 = await upsertRoster(db2, c2.id, {
    members: [
      { memberNo: "M100001", name: "김샘플" }, { memberNo: "M100002", name: "박샘플" },
      { memberNo: "M100003", name: "이시연" }, { memberNo: "M100004", name: "최다정" },
      { memberNo: "M100005", name: "정온유" },
      { name: "신규참여자" },
    ],
  }, ctx(2));
  ok("접두어 M 을 이어 M100006", m2.assigned.length === 1 && m2.assigned[0].memberNo === "M100006", JSON.stringify(m2.assigned));
  m2 = await upsertRoster(db2, c2.id, { members: [{ name: "또한사람" }] }, ctx(2));
  ok("DB 에 있는 번호만으로도 접두어를 읽는다(M100007)", m2.assigned[0].memberNo === "M100007", JSON.stringify(m2.assigned));
  ok("명단에 M100006·M100007 이 실제로 있다",
     (await db2.all("SELECT member_no FROM members WHERE member_no IN ('M100006','M100007')")).length === 2);

  /* 접두어가 섞이면 예전 규칙(숫자 최댓값+1, 6자리 0패딩) */
  const db3 = tools(makeD1(schema));
  const c3 = (await upsertClasses(db3, { classes: [{ name: "혼재", day: "월", cap: 5 }] })).created[0];
  const m3 = await upsertRoster(db3, c3.id, { members: [{ memberNo: "M100001", name: "가" }, { memberNo: "N200001", name: "나" }, { name: "다" }] }, ctx(3));
  ok("접두어가 섞이면 접두어 없이 숫자 최댓값+1", m3.assigned[0].memberNo === "200002", JSON.stringify(m3.assigned));

  /* 순수 숫자 번호만 있으면 예전 규칙 그대로(6절과 같음) · 하나도 없으면 000001 */
  const db4 = tools(makeD1(schema));
  const c4 = (await upsertClasses(db4, { classes: [{ name: "빈기관", day: "월", cap: 5 }] })).created[0];
  const m4 = await upsertRoster(db4, c4.id, { members: [{ name: "첫사람" }] }, ctx(4));
  ok("기존 번호가 없으면 000001(0패딩 — 설계 결정, 에이전트가 정규화 매칭으로 방어)", m4.assigned[0].memberNo === "000001", JSON.stringify(m4.assigned));
  const m4b = await upsertRoster(db4, c4.id, { members: [{ memberNo: "2026001", name: "가" }, { name: "나" }] }, ctx(4));
  ok("순수 숫자 체계는 그대로 이어진다(2026002)", m4b.assigned[0].memberNo === "2026002", JSON.stringify(m4b.assigned));
}

console.log(`\n${fail === 0 ? "✅" : "❌"}  통과 ${pass} · 실패 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
