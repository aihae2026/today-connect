/*
 * 이행 파일 ↔ 정본 스키마 드리프트 검사 (2026-09-16 신규).
 *
 * 무엇을 막나 — 새 표를 붙일 때 SQL 이 **두 곳**에 적힌다:
 *   · sql/schema-d1.sql        … 새 기관 DB 를 처음 만들 때 쓰는 정본
 *   · sql/migrate-d1-*.sql     … 이미 도는 DB 에 거는 일회성 이행
 * 한쪽만 고치면 **새로 만든 DB 와 이행한 DB 의 모양이 달라진다.** 그 차이는 테스트도 배포도
 * 조용히 지나가고, 운영 중 질의가 없는 컬럼을 찾을 때에야 드러난다. 여기서 먼저 빨개진다.
 *
 * 어떻게 비교하나 — 문자열을 그대로 대조하지 않는다. 두 파일을 각각 **빈 sqlite 에 실제로
 * 실행해** 보고(그 자체로 DDL 이 유효한지도 확인된다), sqlite_master 에 남은 CREATE 문을
 * 꺼내 정규화(주석 제거 · 공백 접기 · 대소문자 무시)한 뒤 대조한다. 주석과 줄바꿈이 달라도
 * 오탐이 나지 않고, 컬럼·타입·제약·인덱스 대상이 달라지면 걸린다.
 *
 * 범위 — 아래 MANIFEST 에 적힌 이행 파일만 본다. 파일 전체를 통째로 비교하지 않는다
 * (정본에는 이행 파일이 모르는 표가 잔뜩 있다). 반대 방향 — 이행 파일이 만드는 객체는
 * **하나도 빠짐없이** 정본에 있어야 한다 — 은 자동이다. 이행 파일에 표를 더 추가해도
 * 여기 손댈 것이 없다.
 *
 * ※ 지금은 CREATE 문만 본다. ALTER TABLE ADD COLUMN 으로 거는 이행
 *   (migrate-d1-add-sms-policy.sql 계열)은 "정본의 CREATE TABLE 안에 그 컬럼이 있는가" 라는
 *   **다른 종류의 대조**가 필요해 이번에 넣지 않았다. 그 파일들을 MANIFEST 에 올리면
 *   지금 코드는 비교할 CREATE 가 없다며 알려 준다(조용히 통과하지 않는다).
 *
 * 실행: cd backend-base/worker && node test/schema-drift-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = path.dirname(fileURLToPath(import.meta.url));
const sqlDir = path.join(here, "..", "..", "sql");
const readSql = (name) => fs.readFileSync(path.join(sqlDir, name), "utf8");

/* ── 무엇을 무엇과 대조하나 ────────────────────────────────────────────────
   이행 파일이 늘면 여기 한 줄을 더한다. expect 는 "이 이행이 만들기로 한 객체" 로,
   이행 파일에서 표가 통째로 사라졌는데 비교할 것이 없어 초록이 되는 일을 막는 못이다. */
const MANIFEST = [
  {
    migration: "migrate-d1-terms.sql",
    canonical: "schema-d1.sql",
    expect: ["terms", "class_terms", "term_breaks", "ix_terms_sort", "ix_term_breaks_owner"],
  },
  {
    /* ★ 2026-10-13 PC 원본 전환(sync-server). */
    migration: "migrate-d1-pc-sync.sql",
    canonical: "schema-d1.sql",
    expect: ["pc_outbox", "pc_sync_state", "pc_applied_ops", "pc_queries", "class_handover", "retention_runs", "ix_pc_outbox_acked", "ix_pc_applied_ops_at"],
  },
  {
    /* ★ 2026-10-14 통합 — 학기 정리 제안(server-retention). */
    migration: "migrate-d1-retention.sql",
    canonical: "schema-d1.sql",
    expect: ["retention_proposals", "ix_retention_proposals_exp"],
  },
  {
    /* ★ 2026-10-14 통합 — 연결 분석 v2 결과 1행·피드백·대처·쿼터·예정일(analysis-adapt). 옛 표 DROP 은 주석이라 대조 대상 아님. */
    migration: "migrate-d1-analysis-v2.sql",
    canonical: "schema-d1.sql",
    /* 옛 결과를 옮기는 INSERT 가 옛 표(analysis_runs·recommendation_feedback)를 읽으므로, 빈 DB 가 아니라
       옛 이행(migrate-d1-analysis.sql)에서 **그 두 표만** 먼저 만든 DB 에 실행한다. 그 두 표는 대조에서 뺀다. */
    prelude: { file: "migrate-d1-analysis.sql", tables: ["analysis_runs", "recommendation_feedback"] },
    expect: ["analysis_results", "analysis_feedback", "analysis_actions", "ix_analysis_actions_member", "analysis_quota", "connection_schedule_windows", "connection_expected_sessions"],
  },
];

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "\n      → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/**
 * 대조용 정규화. 뜻이 같은데 모양만 다른 것을 지운다:
 *   · `--` 줄 주석과 블록 주석 제거   · 공백·줄바꿈 접기   · 괄호·쉼표 둘레 공백 제거
 *   · 대소문자 무시(sqlite 는 식별자·키워드의 대소문자를 구분하지 않는다)
 * 따옴표 안은 건드리지 않는다 — 문자열 속 `--` 를 주석으로 오해하면 엉뚱한 곳이 잘린다.
 * (마지막의 toLowerCase 는 문자열 리터럴에도 닿지만 **양쪽에 똑같이** 닿으므로 대조는 성립한다.
 *  화면에 찍는 값은 원문이다.)
 */
export function normalizeDdl(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch && sql[j + 1] === ch) { j += 2; continue; }
        if (sql[j] === ch) { j++; break; }
        j++;
      }
      out += sql.slice(i, j); i = j; continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " "; continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2; out += " "; continue;
    }
    out += ch; i++;
  }
  return out
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1")
    .trim()
    .replace(/;+$/, "")
    .toLowerCase();
}

/** SQL 파일을 빈 메모리 DB 에 실제로 실행하고, 그 결과 생긴 객체를 이름→CREATE문 으로 돌려준다.
 *  prelude {file, tables} 가 있으면 그 파일에서 지정한 표만 먼저 만들고, 그 표들은 결과에서 뺀다. */
function objectsOf(sqlText, label, prelude = null) {
  const db = new DatabaseSync(":memory:");
  const list = (d = db) => d.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all();
  let before = new Set();
  try {
    if (prelude) {
      const scratch = new DatabaseSync(":memory:");
      scratch.exec(readSql(prelude.file));
      for (const r of list(scratch).filter((r) => r.type === "table" && prelude.tables.includes(r.name))) db.exec(r.sql);
      scratch.close();
      before = new Set(list().map((r) => r.name));
      if (before.size !== prelude.tables.length) throw new Error(`선행 표 ${prelude.tables.join(", ")} 를 ${prelude.file} 에서 다 찾지 못했습니다`);
    }
    db.exec(sqlText);
  } catch (e) {
    throw new Error(`${label} 을 sqlite 에 실행하지 못했습니다(DDL 자체가 깨졌을 수 있습니다): ${e.message}`);
  }
  const rows = list().filter((r) => !before.has(r.name));
  db.close();
  const map = new Map();
  for (const r of rows) map.set(r.name, { type: r.type, sql: r.sql });
  return map;
}

for (const entry of MANIFEST) {
  section(`${entry.migration} ↔ ${entry.canonical}`);

  const mig = objectsOf(readSql(entry.migration), entry.migration, entry.prelude);
  const canon = objectsOf(readSql(entry.canonical), entry.canonical);

  /* ① 이행 파일이 만들기로 한 것을 정말 만드는가 — 표가 통째로 빠져 "비교할 것이 없어 초록" 이 되는 것을 막는다 */
  const missing = entry.expect.filter((n) => !mig.has(n));
  ok(`이행 파일이 약속한 객체 ${entry.expect.length}개를 모두 만든다`,
    missing.length === 0, missing.length ? `이행 파일에 없다: ${missing.join(", ")}` : "");

  /* ② 이행 파일이 만드는 객체는 **하나도 빠짐없이** 정본에도 있어야 한다 */
  if (mig.size === 0) {
    ok(`${entry.migration} 에 비교할 CREATE 문이 있다`, false,
      "CREATE 문이 하나도 없다 — ALTER 로만 이뤄진 이행이면 이 검사로는 대조할 수 없다(파일 머리말 참고).");
  }
  for (const [name, m] of mig) {
    const c = canon.get(name);
    if (!c) {
      ok(`정본에 ${m.type} ${name} 가 있다`, false,
        `${entry.migration} 은 만드는데 ${entry.canonical} 에는 없다 — 새 기관 DB 에는 이 객체가 생기지 않는다.`);
      continue;
    }
    const a = normalizeDdl(m.sql), b = normalizeDdl(c.sql);
    ok(`${m.type} ${name} 의 정의가 두 파일에서 같다`, a === b,
      a === b ? "" : `${entry.migration}:\n        ${a}\n      ${entry.canonical}:\n        ${b}`);
  }
}

/* ── ALTER 로만 이뤄진 이행 ↔ 정본 (2026-10-14 · 접속 IP 고정 때 추가) ───────────────────────
   위 CREATE 대조는 ALTER 이행을 볼 수 없다(머리말 ※). 그래서 다른 방법으로 본다:
     정본을 빈 sqlite 에 만든 뒤 → 이행이 붙이는 칸을 DROP COLUMN 으로 떼어 "이행 전 모양" 을 만들고 →
     이행 파일을 실제로 건 다음 → 그 칸들의 형·NOT NULL·기본값이 정본과 같은지, CHECK 가 같은 값을 막는지 본다.
   또 ① 이행 파일이 붙이는 칸 목록 = 약속한 목록(빠짐·덤 없음) ② 두 번 걸면 duplicate column 으로 죽는다(1회성 관례 —
   운영 절차가 "확인 쿼리 먼저" 인 이유) 를 못 박는다. */
const ALTER_MANIFEST = [
  { migration: "migrate-control-add-ip-lock.sql", canonical: "schema-control.sql", table: "institutions",
    columns: ["ip_lock", "ip_allow", "ip_lock_changed_at", "ip_lock_changed_by"],
    rejects: ["UPDATE institutions SET ip_lock = 2"] },
  { migration: "migrate-control-add-data-mode.sql", canonical: "schema-control.sql", table: "institutions",
    columns: ["data_mode", "pc_install_id", "pc_mode_changed_at"],
    rejects: ["UPDATE institutions SET data_mode = 'cloud'"] },
];
for (const entry of ALTER_MANIFEST) {
  section(`${entry.migration} ↔ ${entry.canonical} (ALTER 칸 대조)`);
  const migSql = readSql(entry.migration);
  const body = migSql.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
  const added = [...body.matchAll(/ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)/gi)].map((m) => ({ table: m[1], col: m[2] }));
  ok("이행이 붙이는 칸 = 약속한 칸(빠짐·덤 없음)",
    JSON.stringify(added.map((a) => a.col).sort()) === JSON.stringify([...entry.columns].sort()) && added.every((a) => a.table === entry.table),
    JSON.stringify(added));
  const info = (db) => Object.fromEntries(db.prepare(`PRAGMA table_info(${entry.table})`).all().map((r) => [r.name, `${r.type}:${r.notnull}:${r.dflt_value}`]));
  const canon = new DatabaseSync(":memory:"); canon.exec(readSql(entry.canonical));
  canon.exec(`INSERT INTO ${entry.table} (domain, registered_by) VALUES ('pre.or.kr', 'x')`);   /* CHECK 대조용 행 */
  const want = info(canon);
  ok("정본에 약속한 칸이 다 있다", entry.columns.every((c) => c in want), entry.columns.filter((c) => !(c in want)).join(", "));
  const old = new DatabaseSync(":memory:"); old.exec(readSql(entry.canonical));
  let dropped = true;
  try { for (const c of [...entry.columns].reverse()) old.exec(`ALTER TABLE ${entry.table} DROP COLUMN ${c}`); }
  catch (e) { dropped = false; ok("이행 전 모양을 만들 수 있다(DROP COLUMN)", false, e.message); }
  if (!dropped) continue;
  old.exec(`INSERT INTO ${entry.table} (domain, registered_by) VALUES ('pre.or.kr', 'x')`);   /* 이행 전부터 있던 기관 행 */
  let err = null; try { old.exec(migSql); } catch (e) { err = e; }
  ok("이행 전 모양에 이행이 걸린다", !err, err?.message);
  const got = info(old);
  for (const c of entry.columns) ok(`칸 ${c} — 형·NOT NULL·기본값이 정본과 같다`, got[c] === want[c], `이행 ${got[c]} vs 정본 ${want[c]}`);
  ok("칸 전체 집합이 정본과 같다", JSON.stringify(Object.keys(got).sort()) === JSON.stringify(Object.keys(want).sort()));
  for (const sql of entry.rejects || []) {
    const t = (db) => { try { db.exec(sql); return false; } catch { return true; } };
    ok(`CHECK 가 같은 값을 막는다(${sql})`, t(old) === true && t(canon) === true);
  }
  let twice = null; try { old.exec(migSql); } catch (e) { twice = e; }
  ok("두 번 걸면 duplicate column 으로 죽는다(1회성 — 운영 절차는 확인 쿼리 먼저)", !!twice && /duplicate column/i.test(twice.message), twice?.message);
}

/* ── 정규화 함수 자체가 무엇을 지우고 무엇을 남기는지 — 오탐·미탐의 경계를 값으로 못 박는다 ── */
section("정규화 규칙 — 주석·공백은 지우고 뜻은 남긴다");
{
  const A = `CREATE TABLE IF NOT EXISTS t (
     a TEXT NOT NULL,   -- 설명
     b INTEGER DEFAULT 0
   );`;
  const B = `create table if not exists t (/* 다른 주석 */ a text not null, b integer default 0);`;
  ok("주석·공백·대소문자만 다르면 같다고 본다", normalizeDdl(A) === normalizeDdl(B),
    `${normalizeDdl(A)}\n      ${normalizeDdl(B)}`);

  const C = `CREATE TABLE t (a TEXT NOT NULL, b INTEGER DEFAULT 0);`;
  const D = `CREATE TABLE t (a TEXT, b INTEGER DEFAULT 0);`;
  ok("제약(NOT NULL)이 빠지면 다르다고 본다", normalizeDdl(C) !== normalizeDdl(D));

  const E = `CREATE TABLE t (a TEXT, b INTEGER);`;
  const F = `CREATE TABLE t (a TEXT, c INTEGER);`;
  ok("컬럼 이름이 다르면 다르다고 본다", normalizeDdl(E) !== normalizeDdl(F));

  ok("문자열 안의 `--` 를 주석으로 오해하지 않는다",
    normalizeDdl(`CREATE TABLE t (a TEXT DEFAULT '--x');`).includes("'--x'"),
    normalizeDdl(`CREATE TABLE t (a TEXT DEFAULT '--x');`));

  ok("인덱스의 대상 컬럼이 다르면 다르다고 본다",
    normalizeDdl("CREATE INDEX ix ON t(a, b);") !== normalizeDdl("CREATE INDEX ix ON t(b, a);"));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
