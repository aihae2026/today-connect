/*
 * PC 원본 전환 — 이행 파일 ↔ 정본 스키마 드리프트 (schema-drift-test.mjs 와 같은 방식).
 *   · migrate-d1-pc-sync.sql 이 만드는 객체는 전부 schema-d1.sql 에 같은 모양으로 있어야 한다
 *   · migrate-control-add-data-mode.sql 을 옛 컨트롤 스키마에 걸면 schema-control.sql 과 같은 칸이 생겨야 한다
 *   · pc_outbox.seq 는 AUTOINCREMENT(ack 로 지운 뒤 번호 재사용 금지 — PC 커서가 어긋나지 않게)
 * 실행: cd backend-base/worker && node test/pcsync-schema-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { harness } from "./pcsync-helpers.mjs";

const { ok, section, done } = harness();
const here = path.dirname(fileURLToPath(import.meta.url));
const sqlDir = path.join(here, "..", "..", "sql");
const readSql = (n) => fs.readFileSync(path.join(sqlDir, n), "utf8");

const norm = (s) => String(s || "").replace(/--[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ")
  .replace(/\s*([(),])\s*/g, "$1").trim().toLowerCase();
const objects = (sql) => {
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  const out = new Map();
  for (const r of db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all()) out.set(r.name, norm(r.sql));
  return out;
};

section("1. 기관 DB 이행 ↔ 정본");
{
  const mig = objects(readSql("migrate-d1-pc-sync.sql"));
  const canon = objects(readSql("schema-d1.sql"));
  const expect = ["pc_outbox", "pc_sync_state", "pc_applied_ops", "pc_queries", "class_handover", "retention_runs", "ix_pc_outbox_acked", "ix_pc_applied_ops_at"];
  for (const name of expect) ok(`이행이 ${name} 을 만든다`, mig.has(name));
  for (const [name, sql] of mig) ok(`정본에 ${name} 이 같은 모양으로 있다`, canon.get(name) === sql, canon.get(name) ? "모양 다름" : "정본에 없음");
  ok("★ pc_outbox.seq 는 AUTOINCREMENT 다", /seq integer primary key autoincrement/.test(mig.get("pc_outbox") || ""), mig.get("pc_outbox"));
  const db = new DatabaseSync(":memory:"); db.exec(readSql("migrate-d1-pc-sync.sql"));
  ok("pc_sync_state 한 행이 미리 들어간다(id=1)", db.prepare("SELECT COUNT(*) AS n FROM pc_sync_state WHERE id = 1").get().n === 1);
  db.exec(readSql("migrate-d1-pc-sync.sql"));
  ok("두 번 걸어도 죽지 않는다(재적용 안전)", db.prepare("SELECT COUNT(*) AS n FROM pc_sync_state").get().n === 1);
  /* ★ 2026-10-14 — bootstrap_iv_max 칸: 그 칸이 없던 옛 pc-sync 이행 DB 에 ALTER 를 걸면 정본과 같은 칸이 생긴다 */
  const old = new DatabaseSync(":memory:");
  old.exec(readSql("migrate-d1-pc-sync.sql").replace(/,\s*bootstrap_iv_max INTEGER NULL[^\n]*\n/, "\n"));
  const cols = d => d.prepare("SELECT name, type, \"notnull\" AS nn, dflt_value AS dv FROM pragma_table_info('pc_sync_state') ORDER BY name").all().map(r => JSON.stringify({ ...r }));
  ok("옛 모양에는 bootstrap_iv_max 가 없다(시험 전제)", !cols(old).some(c => c.includes("bootstrap_iv_max")));
  old.exec(readSql("migrate-d1-pc-sync-iv-max.sql"));
  ok("ALTER 이행 뒤 칸 모양 = 정본", JSON.stringify(cols(old)) === JSON.stringify(cols(db)), cols(old).join() + " vs " + cols(db).join());
}

section("2. 컨트롤 DB 이행(ALTER) ↔ 정본");
{
  /* 정본에서 세 칸을 뺀 '옛 스키마' 를 만들어 거기에 ALTER 를 건다 — 칸 이름·타입·기본값·CHECK 가 정본과 같아야 한다. */
  const canonSql = readSql("schema-control.sql");
  /* ★ 2026-10-14 — 정본에 접속 IP 고정 네 칸(migrate-control-add-ip-lock.sql)이 뒤에 붙었다. 옛 스키마는 그 네 칸까지
     빼고 만들고, 이행은 운영 순서대로(data-mode → ip-lock) 건다. ip-lock 단독 대조는 schema-drift-test 3절. */
  const oldSql = canonSql.replace(/,\s*-- ★ 2026-10-13 — PC 원본 전환 상태[\s\S]*?ip_lock_changed_by\s+TEXT NULL\n\);/, "\n);");
  ok("옛 스키마 재구성에 성공했다(정본에서 세 칸 + IP 네 칸 제거)", oldSql !== canonSql && !/^\s*data_mode\s+TEXT/m.test(oldSql) && !/^\s*ip_lock\s+INTEGER/m.test(oldSql));
  const old = new DatabaseSync(":memory:"); old.exec(oldSql); old.exec(readSql("migrate-control-add-data-mode.sql")); old.exec(readSql("migrate-control-add-ip-lock.sql"));
  const cur = new DatabaseSync(":memory:"); cur.exec(canonSql);
  const cols = (db) => db.prepare("PRAGMA table_info(institutions)").all().map((r) => `${r.name}:${r.type}:${r.notnull}:${r.dflt_value}`).sort().join(",");
  ok("★ ALTER 를 건 옛 DB 와 정본의 institutions 칸이 같다", cols(old) === cols(cur), cols(old) + "\n   vs " + cols(cur));
  const id = old.prepare("INSERT INTO institutions (domain, registered_by) VALUES ('a.or.kr','x') RETURNING id, data_mode").get();
  ok("기존 기관 행은 자동으로 'server'", id.data_mode === "server");
  let threw = false; try { old.prepare("UPDATE institutions SET data_mode = 'cloud' WHERE id = ?").run(id.id); } catch { threw = true; }
  ok("CHECK 가 모르는 모드를 막는다", threw);
  let twice = null; try { old.exec(readSql("migrate-control-add-data-mode.sql")); } catch (e) { twice = e; }
  ok("두 번 걸면 죽는다(1회성 — duplicate column)", twice !== null && /duplicate column/.test(String(twice.message)));
  /* half 재생성 이행이 세 칸을 이름으로 복사한다 — 정본 위에 걸어도 칸이 하나도 안 빠진다 */
  const half = new DatabaseSync(":memory:"); half.exec(canonSql); half.exec(readSql("migrate-control-app-ratio-half.sql"));
  ok("★ app-ratio-half 재생성 뒤에도 세 칸이 남는다", cols(half) === cols(cur), cols(half));
}

done("pcsync-schema");
