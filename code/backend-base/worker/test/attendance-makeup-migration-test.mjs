/*
 * 이행 SQL 시험 — sql/migrate-d1-attendance-makeup.sql (2026-11-11, 출결 유일 키에 날짜).
 *
 *   옛 스키마(UNIQUE(enrollment_id, round_no)) + 가짜 데이터 → 이행 → 행 수·해시 동일 → 두 번째 적용도 동일
 *   새 키·외래키(ON DELETE CASCADE)·인덱스·칸 모양 = 새 schema-d1.sql
 *   중간에 끊긴 흔적(attendance_makeup_new)이 있으면 첫 줄에서 멈추고 아무것도 안 바뀐다
 *   옛 워커 SQL(ON CONFLICT(enrollment_id, round_no))은 이행 뒤 실패 · 새 워커 SQL 은 이행 전 실패 — 배포를 붙여 해야 하는 이유
 *
 * 실행: cd backend-base/worker && node test/attendance-makeup-migration-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = path.dirname(fileURLToPath(import.meta.url));
const sqlDir = path.join(here, "..", "..", "sql");
const NEW_SCHEMA = fs.readFileSync(path.join(sqlDir, "schema-d1.sql"), "utf8");
const MIG = fs.readFileSync(path.join(sqlDir, "migrate-d1-attendance-makeup.sql"), "utf8");
const NEW_KEY = "UNIQUE (enrollment_id, round_no, session_date)";
const OLD_SCHEMA = NEW_SCHEMA.replace(NEW_KEY, "UNIQUE (enrollment_id, round_no)");

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log("  ✓ " + name); } else { fail++; console.log("  ✗ " + name + (detail ? "  → " + detail : "")); } };
const section = (t) => console.log("\n▌" + t);

const COLS = "id, enrollment_id, round_no, session_date, status, recorded_at, recorded_by, row_version";
const fingerprint = (db) => {
  const rows = db.prepare(`SELECT ${COLS} FROM attendance ORDER BY id`).all();
  return { n: rows.length, hash: crypto.createHash("sha256").update(rows.map((r) => JSON.stringify(r)).join("\n")).digest("hex") };
};
/* 이행 파일 머리말 ① 의 지문 쿼리(PM 이 원격에서 이행 전·후로 돌리는 것) 그대로 */
const PM_FP = `SELECT COUNT(*) n, COALESCE(SUM(id),0) s_id, COALESCE(MAX(id),0) max_id, COALESCE(SUM(enrollment_id),0) s_e, COALESCE(SUM(round_no),0) s_r,
             COALESCE(SUM(row_version),0) s_v, SUM(session_date IS NULL) n_null,
             COALESCE(SUM(length(COALESCE(session_date,''))+length(COALESCE(status,''))+length(COALESCE(recorded_at,''))+length(COALESCE(recorded_by,''))),0) s_len
        FROM attendance`;
const uniqueCols = (db) => db.prepare("SELECT name FROM pragma_index_list('attendance') WHERE \"unique\" = 1 AND origin = 'u'").all()
  .map((i) => db.prepare(`SELECT name FROM pragma_index_info('${i.name}') ORDER BY seqno`).all().map((c) => c.name).join(","));
const shape = (db) => ({
  cols: db.prepare("PRAGMA table_info(attendance)").all().map((c) => `${c.name}:${c.type}:${c.notnull}:${c.dflt_value}:${c.pk}`).join("|"),
  fks: db.prepare("PRAGMA foreign_key_list(attendance)").all().map((f) => `${f.table}.${f.to}<-${f.from}:${f.on_delete}`).join("|"),
  idx: db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attendance' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name).join(","),
  uniq: uniqueCols(db).join(";"),
  check: /CHECK \(status IN \('출석','결석','공결'\) OR status IS NULL\)/.test(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'attendance'").get().sql),
});

function seeded() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(OLD_SCHEMA);
  db.exec("INSERT INTO classes (id, name, day, time, start_time, cap) VALUES ('c1','가짜반','월','10:00','10:00',20),('c2','가짜반2','수','14:00','14:00',20)");
  for (let i = 1; i <= 12; i++) db.prepare("INSERT INTO members (member_no, name) VALUES (?, ?)").run(`T${String(i).padStart(3, "0")}`, `봉투${i}`);
  for (let i = 1; i <= 12; i++) db.prepare("INSERT INTO enrollments (class_id, member_no, status) VALUES (?, ?, ?)").run(i % 2 ? "c1" : "c2", `T${String(i).padStart(3, "0")}`, i % 5 ? "active" : "inactive");
  const ins = db.prepare("INSERT INTO attendance (id, enrollment_id, round_no, session_date, status, recorded_at, recorded_by, row_version) VALUES (?,?,?,?,?,?,?,?)");
  const ST = ["출석", "결석", "공결", null];
  let id = 3;
  for (let e = 1; e <= 12; e++) {
    for (let r = 30; r <= 44; r++) {
      if ((e * r) % 7 === 0) continue;                         /* 빈 칸 */
      const nul = (e + r) % 23 === 0;                          /* 날짜 없는 옛 행 */
      const day = String(((r - 30) % 28) + 1).padStart(2, "0");
      ins.run(id, e, r, nul ? null : `2026-08-${day}`, ST[(e + r) % 4], (e + r) % 9 ? `2026-08-${day}T0${e % 10}:00:00.000Z` : null, (e + r) % 6 ? `staff${e}@test.invalid` : "pc:담당", 1 + ((e * r) % 4));
      id += 1 + ((e + r) % 3);                                 /* id 사이 틈 */
    }
  }
  return db;
}

/* ════════════════════════════════════════════════════════════════════════ */
section("0. 준비 — 옛 스키마는 지금 정본에서 키만 되돌린 것");
ok("정본 schema-d1.sql 에 새 키가 있다", NEW_SCHEMA.includes(NEW_KEY));
ok("옛 스키마를 만들었다(키 한 줄만 다름)", OLD_SCHEMA !== NEW_SCHEMA && OLD_SCHEMA.includes("UNIQUE (enrollment_id, round_no)\n"));

/* ════════════════════════════════════════════════════════════════════════ */
section("1. 이행 — 행 수·내용 동일, 새 키");
const db = seeded();
const before = fingerprint(db), pmBefore = JSON.stringify(db.prepare(PM_FP).get());
ok(`가짜 데이터 ${before.n}행(NULL 날짜 ${db.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date IS NULL").get().n}행 포함)`, before.n > 100 && db.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date IS NULL").get().n > 0);
ok("이행 전 키 = (enrollment_id, round_no)", uniqueCols(db).join(";") === "enrollment_id,round_no", uniqueCols(db).join(";"));
let threw = null;
try { db.exec(MIG); } catch (e) { threw = e; }
ok("이행 성공", !threw, threw?.message);
const after = fingerprint(db);
ok(`행 수 동일 (${before.n} → ${after.n})`, after.n === before.n);
ok("전체 행 해시 동일(id·row_version 포함 8칸)", after.hash === before.hash, `${before.hash.slice(0, 12)} → ${after.hash.slice(0, 12)}`);
ok("PM 지문 쿼리 결과 동일", JSON.stringify(db.prepare(PM_FP).get()) === pmBefore, JSON.stringify(db.prepare(PM_FP).get()));
const fresh = new DatabaseSync(":memory:"); fresh.exec(NEW_SCHEMA);
const sA = shape(db), sF = shape(fresh);
ok("새 키 = (enrollment_id, round_no, session_date)", sA.uniq === "enrollment_id,round_no,session_date", sA.uniq);
ok("칸 이름·형·NOT NULL·기본값·PK = 새 정본", sA.cols === sF.cols, `${sA.cols}\n≠ ${sF.cols}`);
ok("외래키 enrollments(id) ON DELETE CASCADE = 새 정본", sA.fks === sF.fks && /CASCADE/.test(sA.fks), sA.fks);
ok("인덱스 ix_attendance_recorded_at = 새 정본", sA.idx === sF.idx && sA.idx.includes("ix_attendance_recorded_at"), sA.idx);
ok("CHECK(상태) 유지", sA.check && sF.check);
ok("임시표가 남지 않았다", !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'attendance_makeup_new'").get());
ok("외래키 검사 위반 0", db.prepare("PRAGMA foreign_key_check").all().length === 0);

/* ════════════════════════════════════════════════════════════════════════ */
section("2. 두 번째 적용 — 안전(결과 동일)");
threw = null;
try { db.exec(MIG); } catch (e) { threw = e; }
ok("두 번째 이행도 성공", !threw, threw?.message);
const again = fingerprint(db);
ok("행 수·해시 그대로", again.n === before.n && again.hash === before.hash);
ok("모양 그대로", JSON.stringify(shape(db)) === JSON.stringify(sA));

/* ════════════════════════════════════════════════════════════════════════ */
section("3. 이행 뒤 동작 — 같은 회차 다른 날짜는 따로, 같은 날짜는 한 행");
{
  const e = db.prepare("SELECT enrollment_id, round_no, session_date FROM attendance WHERE session_date IS NOT NULL ORDER BY id LIMIT 1").get();
  const up = `INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at, recorded_by) VALUES (?,?,?,?,?,?)
              ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET status = excluded.status, row_version = row_version + 1`;
  const n0 = fingerprint(db).n;
  db.prepare(up).run(e.enrollment_id, e.round_no, "2026-09-30", "출석", "x", "t");
  ok("같은 회차 다른 날짜 → 새 행", fingerprint(db).n === n0 + 1);
  db.prepare(up).run(e.enrollment_id, e.round_no, e.session_date, "공결", "x", "t");
  ok("같은 회차 같은 날짜 → 그 행 갱신(행 수 그대로)", fingerprint(db).n === n0 + 1 && db.prepare("SELECT status FROM attendance WHERE enrollment_id=? AND round_no=? AND session_date=?").get(e.enrollment_id, e.round_no, e.session_date).status === "공결");
  let t = null;
  try { db.prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?,?,?,?)").run(e.enrollment_id, e.round_no, e.session_date, "출석"); } catch (x) { t = x; }
  ok("같은 (등록, 회차, 날짜) 두 번째 INSERT 는 UNIQUE 로 거절", !!t && /UNIQUE/.test(t.message), t?.message);
  let old = null;
  try { db.prepare(`INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (?,?,?,?) ON CONFLICT(enrollment_id, round_no) DO UPDATE SET status = excluded.status`).run(e.enrollment_id, e.round_no, e.session_date, "출석"); } catch (x) { old = x; }
  ok("옛 워커 SQL(ON CONFLICT(enrollment_id, round_no))은 이행 뒤 실패 — 이행과 워커 배포를 붙여야 한다", !!old, old?.message);
  const eid = db.prepare("SELECT enrollment_id FROM attendance GROUP BY enrollment_id ORDER BY COUNT(*) DESC LIMIT 1").get().enrollment_id;
  const had = db.prepare("SELECT COUNT(*) n FROM attendance WHERE enrollment_id = ?").get(eid).n;
  db.prepare("DELETE FROM enrollments WHERE id = ?").run(eid);
  ok(`ON DELETE CASCADE 유지 — 등록 삭제로 출결 ${had}행이 함께 지워짐`, had > 0 && db.prepare("SELECT COUNT(*) n FROM attendance WHERE enrollment_id = ?").get(eid).n === 0);
}
{
  const o = seeded();
  let nw = null;
  try { o.prepare(`INSERT INTO attendance (enrollment_id, round_no, session_date, status) VALUES (1, 30, '2026-08-01', '출석') ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET status = excluded.status`).run(); } catch (x) { nw = x; }
  ok("새 워커 SQL 은 이행 전 DB 에서 실패 — deploy-worker.sh 1b 가 이행 전 배포를 막는 이유", !!nw, nw?.message);
}

/* ════════════════════════════════════════════════════════════════════════ */
section("4. 중간에 끊긴 흔적이 있으면 첫 줄에서 멈추고 아무것도 바꾸지 않는다");
{
  const d2 = seeded();
  const fp = fingerprint(d2);
  d2.exec("CREATE TABLE attendance_makeup_new (x INTEGER)");
  let t = null;
  try { d2.exec(MIG); } catch (x) { t = x; }
  ok("이행이 멈춘다(already exists)", !!t && /already exists/.test(t.message), t?.message);
  ok("attendance 그대로(행·해시·옛 키)", JSON.stringify(fingerprint(d2)) === JSON.stringify(fp) && uniqueCols(d2).join(";") === "enrollment_id,round_no");
}

/* ════════════════════════════════════════════════════════════════════════ */
section("5. 빈 DB·새로 만든 DB 에도 안전");
{
  const d3 = new DatabaseSync(":memory:"); d3.exec(NEW_SCHEMA);
  let t = null;
  try { d3.exec(MIG); } catch (x) { t = x; }
  ok("새 정본으로 만든 빈 DB 에 걸어도 성공 · 모양 동일", !t && JSON.stringify(shape(d3)) === JSON.stringify(sF), t?.message);
}

console.log(`\n${fail ? "✗" : "✓"} attendance-makeup-migration: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
