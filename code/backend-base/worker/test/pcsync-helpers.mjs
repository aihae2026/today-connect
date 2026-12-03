/*
 * PC 원본 전환 테스트 공용 — 기관 둘(sample · demo), 동기화 키, 관리자 토큰, 모드 전환, 요청 도우미.
 * 전부 D1 로컬 스텁(d1-shim.mjs · node:sqlite) 위에서 돈다. 라우트는 **실제 index.js 의 app** 을 쓴다.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { makeD1 } from "./d1-shim.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

export function harness() {
  let pass = 0, fail = 0;
  const ok = (label, cond, detail = "") => {
    if (cond) { pass++; console.log("  ✓ " + label); }
    else { fail++; console.log("  ✗ " + label + (detail ? "  → " + String(detail).slice(0, 300) : "")); }
  };
  const section = (t) => console.log("\n▌" + t);
  const done = (name) => {
    console.log(`\n${fail ? "✗" : "✓"} ${name}: ${pass} 통과 · ${fail} 실패`);
    process.exit(fail ? 1 : 0);
  };
  return { ok, section, done };
}

export const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
export const TODAY = kst(0);

/** D1 스텁에 읽기/쓰기 횟수 계수기를 붙인다(롱폴 "읽기 ≤ 11행" 검사용). */
function counted(d1) {
  const stats = { prepare: 0 };
  const orig = d1.prepare;
  d1.prepare = (sql) => { stats.prepare++; return orig(sql); };
  d1._stats = stats;
  return d1;
}

export async function setup({ kek = true } = {}) {
  const { registerInstitution, setupInstitution, saveSyncKey } = await import("../src/control.js");
  const { issueSessionToken } = await import("../src/auth.js");
  const app = await (await import("./impl.mjs")).loadWorker();   /* W16: TC_WORKER_IMPL 로 JS·Rust 선택 */

  const env = {
    CONTROL: makeD1(read("../../sql/schema-control.sql")),
    DB_SAMPLE: counted(makeD1(read("../../sql/schema-d1.sql"))),
    DB_DEMO: counted(makeD1(read("../../sql/schema-d1.sql"))),
    DEV_EMAIL_DOMAIN: "dev.example.org",
    SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
    /* 실제 crypto.subtle 로 봉투를 씌운다(catalog-test 와 같은 원칙 — 가짜 암호 금지). */
    ...(kek ? { NAME_KEK: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url") } : {}),
  };
  const insts = {};
  for (const [slug, domain] of [["sample", "sample-test.or.kr"], ["demo", "demo-test.or.kr"]]) {
    await registerInstitution(env, "pm@dev.example.org", domain, slug);
    await setupInstitution(env, `adm@${domain}`, domain, { name: slug + " 테스트기관" });
    const row = env.CONTROL._raw.prepare("SELECT id FROM institutions WHERE domain = ?").get(domain);
    const key = "tcsync_" + crypto.randomBytes(24).toString("base64url");
    await saveSyncKey(env, row.id, crypto.createHash("sha256").update(key).digest("hex"), `adm@${domain}`);
    const adm = await issueSessionToken(env, { email: `adm@${domain}`, name: "관리자", provider: "test" });
    insts[slug] = { id: row.id, slug, domain, key, adm, db: env["DB_" + slug.toUpperCase()] };
  }

  const setMode = (slug, mode, pcInstallId = undefined) => {
    env.CONTROL._raw.prepare("UPDATE institutions SET data_mode = ? WHERE id = ?").run(mode, insts[slug].id);
    if (pcInstallId !== undefined) env.CONTROL._raw.prepare("UPDATE institutions SET pc_install_id = ? WHERE id = ?").run(pcInstallId, insts[slug].id);
  };
  const getMode = (slug) => env.CONTROL._raw.prepare("SELECT data_mode, pc_install_id FROM institutions WHERE id = ?").get(insts[slug].id);

  /** 요청 도우미. auth: 'adm:sample' | 'pc:sample' | null. install: X-PC-Install 값(기본 'inst-<slug>'). */
  async function call(method, url, { auth = null, body, install, headers = {} } = {}) {
    const h = {};
    if (auth) {
      const [kind, slug] = auth.split(":");
      h.Authorization = "Bearer " + (kind === "pc" ? insts[slug].key : insts[slug].adm);
      if (kind === "pc") h["X-PC-Install"] = install === null ? undefined : (install || `inst-${slug}`);
      if (h["X-PC-Install"] === undefined) delete h["X-PC-Install"];
    }
    Object.assign(h, headers);   /* 명시 헤더가 마지막에 이긴다(틀린 키 시험용) */
    if (body !== undefined) h["Content-Type"] = "application/json";
    const res = await app.request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }, env);
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    return { status: res.status, json, headers: res.headers };
  }

  /** 기관 D1 에 수업·회원·등록을 심는다. 이름은 **봉투**로 넣는다(평문 금지). */
  async function seed(slug, { classes = [], members = [], enrollments = [] } = {}) {
    const { sealName } = await import("../src/namebox.js");
    const raw = insts[slug].db._raw;
    for (const c of classes) raw.prepare("INSERT INTO classes (id, name, day, time, start_time, cap) VALUES (?,?,?,?,?,?)").run(c.id, c.name, c.day || "금", c.time || "10:00", c.time || "10:00", c.cap ?? 20);
    for (const m of members) {
      const sealed = await sealName(env, m.name, insts[slug].id, m.no);
      raw.prepare("INSERT INTO members (member_no, name) VALUES (?,?)").run(m.no, sealed.sealed);
    }
    for (const e of enrollments) raw.prepare("INSERT INTO enrollments (class_id, member_no, status) VALUES (?,?,?)").run(e.classId, e.no, e.status || "active");
  }

  const outbox = (slug) => insts[slug].db._raw.prepare("SELECT seq, op_id, kind, key, payload, origin, acked_at, purge_policy FROM pc_outbox ORDER BY seq").all();
  const state = (slug) => insts[slug].db._raw.prepare("SELECT * FROM pc_sync_state WHERE id = 1").get();
  const count = (slug, table, where = "1=1") => insts[slug].db._raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;

  return { env, app, insts, setMode, getMode, call, seed, outbox, state, count };
}
