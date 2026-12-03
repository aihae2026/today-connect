/*
 * 기관별 **화면 설정** — 이행 전 퇴행 · 값 검증 · 기관 격리 검사
 *   1~10절 : institutions.text_size  강사 화면 글씨 크기 기본값   (2026-09-16 신규)
 *   11~15절: institutions.app_ratio  앱 화면의 세로:가로 비율 상한 (2026-09-17 추가)
 *
 * ★ 왜 파일을 가르지 않았나 — 두 칸은 control.js 에서 **뼈대(instSetting)를 공유한다.**
 *   그 뼈대가 깨지면 둘이 함께 깨지므로 같은 자리에서 함께 봐야 한다. 특히 "탐침이
 *   설정마다 따로 도는가"(13절)는 두 칸을 나란히 놓지 않으면 아예 쓸 수 없는 검사다 —
 *   text_size 는 이행됐는데 app_ratio 는 아직인 **중간 상태**가 실제로 존재하기 때문이다.
 *
 * 무엇을 지키나 —
 *   ★★ 이 파일에서 제일 중요한 것은 3절이다. **컨트롤 DB 는 로그인 경로다.**
 *      워커 배포와 이행 SQL 은 다른 명령이라 반드시 어긋나는 창이 생기는데, 그때
 *      `SELECT … text_size` 가 죽으면 **모든 기관의 로그인이 한꺼번에 막힌다**(기관 DB 와
 *      달리 컨트롤 DB 는 한 곳이라 한 기관이 아니라 전부가 막힌다). 그래서 칸이 없으면
 *      던지지 않고 'normal' — 도입 전과 똑같은 값 — 으로 떨어져야 한다.
 *      class-schema-fallback-test.mjs 가 기관 DB 쪽에서 같은 일을 하고 있다.
 *   · 이행 SQL 이 **1회성**이다(두 번 걸면 duplicate column 으로 죽는다). 그 사실을 값으로 못박는다.
 *   · 정본(schema-control.sql)으로 새로 만든 DB 와 이행을 건 옛 DB 의 institutions 컬럼이 같다.
 *     schema-drift-test.mjs 가 CREATE 문끼리 하는 일을, 여기서는 ALTER 이행이라 PRAGMA 로 한다
 *     (그 파일 머리말이 "ALTER 이행은 다른 종류의 대조가 필요하다" 고 적어 둔 그 대조다).
 *   · 값 검증이 **앱에서** 난다(400). DB CHECK 에만 맡기면 500 이 나고, 500 화면은 이유를 못 말한다.
 *   · 한 기관의 값이 다른 기관에 새지 않는다.
 *
 * 실행: cd backend-base/worker && node test/institution-text-size-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { openInstitution, tenantFromSlug } from "../src/tenant.js";
import { registerAttendanceRoutes } from "../src/attendance.js";
import { registerControlRoutes } from "../src/institutions.js";
import {
  TEXT_SIZES, TEXT_SIZE_DEFAULT, normalizeTextSize, validateTextSize,
  hasTextSizeColumn, withInstDefaults,
  APP_RATIOS, APP_RATIO_DEFAULT, normalizeAppRatio, validateAppRatio, hasAppRatioColumn,
  getInstitution, getInstitutionBySlug, getInstitutionById,
  updateInstitution, publicInstitution, resolveAccess, MODE,
} from "../src/control.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const sqlDir = path.join(here, "..", "..", "sql");
const readSql = (n) => fs.readFileSync(path.join(sqlDir, n), "utf8");

const SCHEMA = readSql("schema-control.sql");
const MIGRATION = readSql("migrate-control-add-text-size.sql");
const MIGRATION_RATIO = readSql("migrate-control-add-app-ratio.sql");
/* ★ 2026-09-18 — 'half' 를 값 목록에 넣는 **두 번째** 비율 이행. 앞의 것이 칸을 붙이는 ALTER
   라면, 이쪽은 CHECK 을 바꾸려고 institutions 표를 **재생성**한다(SQLite 는 CHECK 을 ALTER 로
   못 바꾼다). 운영 컨트롤 DB 는 둘을 **차례로** 지나간다. */
const MIGRATION_HALF = readSql("migrate-control-app-ratio-half.sql");

/* 이행 **전**의 컨트롤 DB 를 만든다 — 정본에서 text_size 정의만 도려낸다.
   옛 파일 사본을 떠 두지 않는 이유: 사본은 정본이 움직여도 따라오지 않아, 언젠가
   "지금은 존재한 적 없는 스키마" 를 상대로 초록이 된다. 도려내기에 실패하면 즉시 죽는다.
   ★ 2026-09-17 — 정본에 app_ratio 가 붙으면서 text_size 뒤가 `);` 가 아니라 `,` 가 되었다.
     그래서 "앞의 쉼표 + 주석 + 정의" 만 통째로 지운다(뒤의 쉼표는 남겨 다음 칸이 이어받는다). */
const SCHEMA_BEFORE = (() => {
  const cut = SCHEMA.replace(/,\n(?:\s*--[^\n]*\n)*\s*text_size\s+TEXT\s+NOT NULL DEFAULT 'normal'\s*\n\s*CHECK \(text_size IN \('normal','large','xlarge'\)\)/, "");
  /* ★ "text_size 라는 글자가 남았는가" 가 아니라 **컬럼 정의 줄이 남았는가**로 본다.
     app_ratio 쪽 주석이 text_size 를 언급하기 때문이다(두 이행의 차이를 거기 적어 두었다). */
  if (cut === SCHEMA || /^\s*text_size\s+TEXT/m.test(cut.split("CREATE TABLE IF NOT EXISTS institution_slugs")[0])) {
    throw new Error("schema-control.sql 에서 text_size 정의를 도려내지 못했습니다 — 컬럼 정의의 모양이 바뀌었다면 이 정규식도 함께 고치십시오.");
  }
  return cut;
})();

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "\n      → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

/** 기관 두 곳이 들어 있는 컨트롤 DB 한 벌. before=true 면 text_size 칸이 없다. */
function makeEnv({ before = false } = {}) {
  const d1 = makeD1(before ? SCHEMA_BEFORE : SCHEMA);
  const t = "2026-09-16T00:00:00.000Z";
  for (const [dom, slug, name] of [["sample.or.kr", "sample", "샘플기관"], ["demo.or.kr", "demo", "엠브이피기관"]]) {
    d1._raw.prepare(
      `INSERT INTO institutions (domain, slug, name, status, registered_by, named_by, created_at, updated_at, row_version)
       VALUES (?, ?, ?, 'active', 'pm@dev.example', ?, ?, ?, 1)`,
    ).run(dom, slug, name, "adm@" + dom, t, t);
  }
  return { CONTROL: d1, DEV_EMAIL_DOMAIN: "dev.example", DEV_ENTRA_TENANT_ID: "x" };
}

// ── 1. 값의 목록과 정규화 ──────────────────────────────────────────────────
section("1. 세 값과 기본값 — 화면 세 단계와 한 벌이다");
ok("값은 정확히 세 개다", TEXT_SIZES.length === 3, JSON.stringify(TEXT_SIZES));
ok("★ 순서가 화면 단계(0·1·2)와 같다 — deploy/index.html 의 TEXT_SIZE_VALUES 와 한 벌",
  JSON.stringify(TEXT_SIZES) === JSON.stringify(["normal", "large", "xlarge"]), JSON.stringify(TEXT_SIZES));
ok("기본값은 normal — 이행 SQL 의 DEFAULT 와 같다", TEXT_SIZE_DEFAULT === "normal");
ok("이행 SQL 의 DEFAULT 도 정말 'normal' 이다(문장에서 확인)",
  /DEFAULT\s+'normal'/.test(MIGRATION), "이행 파일에서 DEFAULT 'normal' 을 찾지 못했다");
ok("정본 스키마의 DEFAULT 도 'normal' 이다",
  /text_size\s+TEXT\s+NOT NULL DEFAULT 'normal'/.test(SCHEMA));
for (const bad of ["", null, undefined, "huge", "large;DROP", 3])
  ok(`읽기는 관대하다 — ${JSON.stringify(bad)} 는 normal 로 접는다`,
    normalizeTextSize(bad) === "normal", normalizeTextSize(bad));
ok("대소문자·공백은 접어 준다(large)", normalizeTextSize(" Large ") === "large");
ok("대소문자·공백은 접어 준다(xlarge)", normalizeTextSize("\tXLARGE\n") === "xlarge");

// ── 2. 쓰기 검증은 엄격하다 ────────────────────────────────────────────────
section("2. 값 검증 — 모르는 값은 400 (DB CHECK 에 맡겨 500 이 나면 화면이 이유를 못 말한다)");
for (const v of TEXT_SIZES) ok(`${v} 는 통과`, validateTextSize(v).ok === true && validateTextSize(v).value === v);
for (const bad of ["huge", "", null, undefined, "2", "xlarge2", "'normal'"]) {
  const r = validateTextSize(bad);
  ok(`${JSON.stringify(bad)} 는 거절되고 400 이다`, r.ok === false && r.status === 400, JSON.stringify(r));
}
ok("거절 문구가 고를 수 있는 값을 알려 준다",
  /보통|크게/.test(validateTextSize("huge").error || ""), validateTextSize("huge").error);

// ── 3. ★★ 이행 전 배포 — 로그인이 막히지 않는다 ────────────────────────────
section("3. ★★ 칸이 없는 컨트롤 DB — 던지지 않고 normal 로 퇴행한다(여기가 로그인 경로다)");
{
  const env = makeEnv({ before: true });
  /* 탐침 자체가 던지면 여기서 프로세스가 죽어 아래 검사가 아예 안 돈다 — 그러면 "무엇이
     깨졌는지" 가 안 보인다. 감싸서 ✗ 한 줄로 만든다(변이 검사에서 실제로 걸린 자리다). */
  let probe = null, probeThrew = null;
  try { probe = await hasTextSizeColumn(env); } catch (e) { probeThrew = e; }
  ok("★ 탐침이 던지지 않고 false 를 돌려준다", probeThrew === null && probe === false,
    probeThrew ? `던졌다: ${probeThrew.message}` : `돌려준 값: ${probe}`);

  let inst = null, threw = null;
  try { inst = await getInstitution(env, "sample.or.kr"); } catch (e) { threw = e; }
  ok("★ getInstitution 이 던지지 않는다", threw === null, threw && threw.message);
  ok("기관 행은 정상적으로 읽힌다", !!inst && inst.name === "샘플기관", JSON.stringify(inst));
  ok("★ text_size 가 normal 로 채워져 있다", inst && inst.text_size === "normal", JSON.stringify(inst && inst.text_size));
  ok("★ publicInstitution 이 textSize:'normal' 을 내려보낸다 — 도입 전과 같은 화면",
    publicInstitution(inst).textSize === "normal", JSON.stringify(publicInstitution(inst)));

  const bySlug = await getInstitutionBySlug(env, "sample");
  ok("공개 경로(슬러그 조회)도 던지지 않는다", bySlug && bySlug.text_size === "normal");
  const byId = await getInstitutionById(env, inst.id);
  ok("기관ID 조회도 던지지 않는다", byId && byId.text_size === "normal");
  const withLogo = await getInstitution(env, "sample.or.kr", { withLogo: true });
  ok("로고까지 읽는 질의도 던지지 않는다", !!withLogo && "logo_data" in withLogo);

  /* ★ 로그인 경로 전체 — resolveAccess 가 통과해야 사람이 들어온다 */
  const a = await resolveAccess(env, { email: "teacher@sample.or.kr", name: "강사" });
  ok("★★ 로그인 판정이 통과한다(이행 전에도 로그인이 막히지 않는다)", a.ok === true, JSON.stringify(a));
  ok("모드 판정도 그대로", a.mode === MODE.USER, a.mode);
  ok("★★ 로그인 응답에 실리는 기관 정보도 normal", publicInstitution(a.institution).textSize === "normal");

  /* 저장은 조용히 무시하지 않는다 — 무시하면 관리자는 저장됐다고 믿고 나간다 */
  const r = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: "large" });
  ok("★ 이행 전 저장은 409 로 거절한다(조용히 삼키지 않는다)", r.ok === false && r.status === 409, JSON.stringify(r));
  ok("무엇을 해야 하는지(이행 파일 이름) 알려 준다",
    /migrate-control-add-text-size\.sql/.test(r.error || ""), r.error);
  ok("그동안의 대안(강사가 기기에서 키운다)도 말해 준다", /기기/.test(r.error || ""), r.error);

  /* 값이 틀리면 이행 여부보다 먼저 값 얘기를 한다 — "오타를 냈는데 이행 안내가 뜨는" 일 방지 */
  const bad = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: "huge" });
  ok("이행 전이라도 틀린 값은 400(409 가 아니다)", bad.ok === false && bad.status === 400, JSON.stringify(bad));

  /* 글씨 크기와 무관한 저장은 이행 전에도 그대로 된다 */
  const keep = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { name: "샘플기관2" });
  ok("★ 기관명만 고치는 저장은 이행 전에도 성공한다", keep.ok === true && keep.institution.name === "샘플기관2", JSON.stringify(keep));
}

// ── 4. 탐침 캐시 — true 만 기억한다 ────────────────────────────────────────
section("4. 탐침 캐시 — 이행을 건 뒤 재시작 없이 새 경로로 바뀐다");
{
  const env = makeEnv({ before: true });
  ok("이행 전에는 false", (await hasTextSizeColumn(env)) === false);
  ok("★ false 는 캐시하지 않는다 — 다시 물어도 false", (await hasTextSizeColumn(env)) === false);

  env.CONTROL._raw.exec(MIGRATION);          /* 담당자가 이행 SQL 을 건 순간 */
  ok("★ 워커 재시작 없이 곧바로 true 가 된다", (await hasTextSizeColumn(env)) === true);
  ok("true 는 캐시된다", (await hasTextSizeColumn(env)) === true);
  const inst = await getInstitution(env, "sample.or.kr");
  ok("이행 직후 첫 조회부터 실제 칸을 읽는다", inst.text_size === "normal", JSON.stringify(inst.text_size));

  /* ★ 캐시가 **바인딩별**이어야 한다. 전역 불리언이면 여기서 true 가 새어 나간다. */
  const other = makeEnv({ before: true });
  ok("★★ 이행한 DB 의 true 가 칸 없는 다른 컨트롤 DB 로 새지 않는다",
    (await hasTextSizeColumn(other)) === false);
  let threw = null;
  try { await getInstitution(other, "sample.or.kr"); } catch (e) { threw = e; }
  ok("그래서 그쪽도 여전히 던지지 않는다", threw === null, threw && threw.message);
}

// ── 5. 이행 뒤 — 값이 실제로 오간다 ────────────────────────────────────────
section("5. 이행 뒤 — 관리자가 정하면 로그인 응답에 실려 내려온다");
{
  const env = makeEnv();
  ok("탐침이 true", (await hasTextSizeColumn(env)) === true);
  ok("DEFAULT 덕에 기존 기관 행은 normal 로 시작한다",
    (await getInstitution(env, "sample.or.kr")).text_size === "normal");

  for (const v of TEXT_SIZES) {
    const r = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: v });
    ok(`${v} 로 저장된다`, r.ok === true && r.institution.text_size === v, JSON.stringify(r));
    ok(`  → 로그인 응답 모양(textSize)에도 ${v} 로 실린다`, publicInstitution(r.institution).textSize === v);
  }
  const bad = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: "huge" });
  ok("★ 모르는 값은 400 — DB 까지 가지 않는다", bad.ok === false && bad.status === 400, JSON.stringify(bad));
  ok("  → 거절돼도 저장된 값은 그대로다",
    (await getInstitution(env, "sample.or.kr")).text_size === "xlarge");

  /* 키를 아예 안 보내면 손대지 않는다 — 기관명만 고치는 저장이 크기를 초기화하면 안 된다 */
  const nameOnly = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { name: "샘플기관3" });
  ok("★ textSize 키가 없는 저장은 기존 값을 보존한다",
    nameOnly.ok === true && nameOnly.institution.text_size === "xlarge", JSON.stringify(nameOnly.institution));
  ok("row_version 도 그대로 오른다", nameOnly.institution.row_version > 1);

  /* ── 기관 격리 ── */
  ok("★★ 옆 기관(demo)은 손대지 않은 normal 그대로다 — 값이 새지 않는다",
    (await getInstitution(env, "demo.or.kr")).text_size === "normal");
  await updateInstitution(env, "adm@demo.or.kr", "demo.or.kr", { textSize: "large" });
  ok("demo 를 large 로 바꿔도 sample 는 xlarge 그대로",
    (await getInstitution(env, "sample.or.kr")).text_size === "xlarge");
  ok("★ 로그인 판정도 자기 기관 값을 가져온다(sample)",
    publicInstitution((await resolveAccess(env, { email: "t@sample.or.kr" })).institution).textSize === "xlarge");
  ok("★ 로그인 판정도 자기 기관 값을 가져온다(demo)",
    publicInstitution((await resolveAccess(env, { email: "t@demo.or.kr" })).institution).textSize === "large");
  ok("공개 슬러그 조회도 기관마다 자기 값",
    (await getInstitutionBySlug(env, "sample")).text_size === "xlarge"
    && (await getInstitutionBySlug(env, "demo")).text_size === "large");

  /* 감사에 남는가 — 되돌리기 어려운 조작은 control_audit 로 간다 */
  const { results } = await env.CONTROL.prepare(
    "SELECT detail FROM control_audit WHERE action = 'institution.update' AND target = 'demo.or.kr'").all();
  ok("★ 누가 기본값을 바꿨는지 이력에 남는다",
    (results || []).some((r) => /글씨 크기 기본값/.test(r.detail || "")), JSON.stringify(results));
}

// ── 6. DB CHECK 은 마지막 그물로 남아 있다 ─────────────────────────────────
section("6. 앱 검증을 지나쳐도 DB 가 한 번 더 막는다");
{
  const env = makeEnv();
  let threw = null;
  try { env.CONTROL._raw.exec("UPDATE institutions SET text_size = 'huge'"); } catch (e) { threw = e; }
  ok("★ CHECK 제약이 실제로 문다(앱 검증을 지운 판에서도 쓰레기 값이 안 들어간다)",
    threw !== null && /CHECK/i.test(String(threw.message)), String(threw && threw.message));
}

// ── 7. 이행 SQL 자체 — 1회성이고, 정본과 같은 모양을 만든다 ────────────────
section("7. 이행 SQL — 딱 한 번만 걸린다 · 정본과 같은 컬럼 집합");
{
  /* ★ 2026-09-17 — **정렬해서** 견준다(순서까지 같은지는 보지 않는다). 컨트롤 DB 에 붙는
     ALTER 이행이 둘이 되면서(text_size · app_ratio) 칸이 붙는 순서가 DB 마다 달라질 수 있기
     때문이다 — 여기 SCHEMA_BEFORE 는 text_size 만 도려낸 판이라 app_ratio 가 먼저 와 있다.
     지켜야 하는 것은 "칸의 **집합**과 타입·NOT NULL·DEFAULT 가 정본과 같다" 이지 물리적
     순서가 아니다(SELECT 는 전부 이름으로 고른다). 순서까지 묶으면 이행 순서가 다른 운영
     DB 에서 거짓 실패가 난다. */
  const colsOf = (db) => db.prepare("PRAGMA table_info(institutions)").all()
    .map((r) => `${r.name}|${r.type}|notnull=${r.notnull}|default=${r.dflt_value}`).sort();

  const fresh = new DatabaseSync(":memory:"); fresh.exec(SCHEMA);
  const old = new DatabaseSync(":memory:"); old.exec(SCHEMA_BEFORE);
  ok("(준비) 옛 DB 에는 text_size 가 없다", !colsOf(old).some((c) => c.startsWith("text_size|")));

  old.exec(MIGRATION);
  ok("★ 이행을 걸면 칸이 생긴다", colsOf(old).some((c) => c.startsWith("text_size|")));
  ok("★★ 정본으로 새로 만든 DB 와 이행을 건 옛 DB 의 institutions 컬럼이 **완전히 같다**",
    JSON.stringify(colsOf(fresh)) === JSON.stringify(colsOf(old)),
    `정본:\n        ${colsOf(fresh).join("\n        ")}\n      이행:\n        ${colsOf(old).join("\n        ")}`);

  let twice = null;
  try { old.exec(MIGRATION); } catch (e) { twice = e; }
  ok("★ 두 번 걸면 duplicate column 으로 죽는다 — 이 파일은 1회성이다",
    twice !== null && /duplicate column/i.test(String(twice.message)), String(twice && twice.message));
  ok("★ 그 사실이 이행 파일 머리말에 적혀 있다(사람이 두 번 걸기 전에 읽는다)",
    /두 번 걸면 죽는다/.test(MIGRATION) && /1회성|딱 한 번/.test(MIGRATION));
  ok("★ 기존 행이 자동으로 normal 이 된다(=지금 동작과 같다)는 것도 적혀 있다",
    /DEFAULT 'normal'/.test(MIGRATION) && /지금 동작과 똑같다|지금 동작과 같다/.test(MIGRATION));

  /* 이행 전에 이미 들어 있던 행이 정말 normal 로 채워지는가 — 주석의 약속을 값으로 확인 */
  const seeded = new DatabaseSync(":memory:"); seeded.exec(SCHEMA_BEFORE);
  seeded.prepare("INSERT INTO institutions (domain, status, registered_by) VALUES ('old.or.kr','active','pm@dev')").run();
  seeded.exec(MIGRATION);
  ok("★ 이행 전부터 있던 기관 행은 normal 이 된다",
    seeded.prepare("SELECT text_size FROM institutions").all()[0].text_size === "normal");

  fresh.close(); old.close(); seeded.close();
}

// ── 8. withInstDefaults ────────────────────────────────────────────────────
section("8. 퇴행 헬퍼 — 호출부가 이행 전후를 구분할 필요가 없다");
ok("null 행은 그대로 null", withInstDefaults(null) === null);
ok("칸이 없는 행은 normal 로 채운다", withInstDefaults({ id: 1 }).text_size === "normal");
ok("있는 값은 보존한다", withInstDefaults({ text_size: "xlarge" }).text_size === "xlarge");
ok("쓰레기 값은 normal 로 접는다", withInstDefaults({ text_size: "huge" }).text_size === "normal");
ok("다른 칸은 건드리지 않는다", withInstDefaults({ id: 7, name: "가" }).name === "가");
/* ★ 두 설정이 같은 헬퍼를 탄다 — 한쪽만 채워지는 일이 없어야 한다(자세한 것은 아래 11절부터). */
/* ★ 2026-09-18 — 기본값이 '5:3' → 'half' 로 바뀌었다(서버·DB·셀렉터 세 곳을 함께 올렸다). */
ok("★ 같은 헬퍼가 화면 비율도 함께 채운다", withInstDefaults({ id: 1 }).app_ratio === "half");

// ── 9. 로그인 전 공개 모양(tenant.js 의 openInstitution) ────────────────────
section("9. 로그인 전 공개 응답 — 화면 설정(글씨 크기·화면 비율)은 싣고, 기관 운영 정보는 싣지 않는다");
{
  /* ★ 노출 계약을 키 집합으로 못박는다. 여기가 인증 없는 사람이 보는 응답이라, 나중에 누가
     "필요하니까" 한 칸 더 얹는 일을 값으로 막는다. domain·status·id·entra_tenant_id 가
     새어 나가면 주소만 바꿔 가며 기관을 훑을 수 있다(tenant.js 머리말). */
  /* ★ 2026-09-17 — 다섯 → **여섯**. 늘어난 것은 appRatio 하나이고, 그 근거는 tenant.js
     머리말에 textSize 와 나란히 적혀 있다(화면을 연 사람이 이미 눈으로 보는 값이고,
     로그인 전 표지가 그 폭으로 떠야 한다). 아래 "새어 나가면 안 되는 키" 목록은
     **하나도 줄이지 않았다** — 늘어난 것은 화면 설정뿐이고 운영 정보는 여전히 안 나간다. */
  const EXPECTED_KEYS = ["slug", "name", "hasLogo", "logoMime", "textSize", "appRatio"];

  const envBefore = makeEnv({ before: true });
  let t = null, threw = null;
  try { t = await tenantFromSlug(envBefore, "sample"); } catch (e) { threw = e; }
  ok("★★ 이행 전에도 주소 조회가 던지지 않고 통과한다", threw === null && t && t.ok === true,
    threw ? threw.message : JSON.stringify(t));

  let open = null; threw = null;
  try { open = openInstitution(t.inst); } catch (e) { threw = e; }
  ok("★★ openInstitution 이 던지지 않는다 — 여기가 죽으면 공개 표지가 통째로 깨진다",
    threw === null, threw && threw.message);
  ok("★ 이행 전에는 textSize:'normal' 로 내려간다", open && open.textSize === "normal", JSON.stringify(open));
  ok("★ 내보내는 키가 정확히 여섯 개다(늘리려면 tenant.js 머리말의 기준을 통과해야 한다)",
    JSON.stringify(Object.keys(open).sort()) === JSON.stringify([...EXPECTED_KEYS].sort()),
    JSON.stringify(Object.keys(open)));
  for (const leak of ["domain", "status", "id", "registered_by", "named_by", "entra_tenant_id", "row_version", "logo_data"])
    ok(`★ ${leak} 은 로그인 전 응답에 실리지 않는다`, !(leak in open), JSON.stringify(open));
  ok("빈 입력은 그대로 null", openInstitution(null) === null);

  /* 이행 뒤 — 관리자가 정한 값이 로그인 전 화면까지 내려간다 */
  const envAfter = makeEnv();
  await updateInstitution(envAfter, "adm@sample.or.kr", "sample.or.kr", { textSize: "large" });
  const after = openInstitution((await tenantFromSlug(envAfter, "sample")).inst);
  ok("★★ 이행 뒤에는 관리자가 정한 값이 로그인 전 응답에 실린다", after.textSize === "large", JSON.stringify(after));
  ok("키 집합은 이행 뒤에도 그대로 여섯 개",
    JSON.stringify(Object.keys(after).sort()) === JSON.stringify([...EXPECTED_KEYS].sort()),
    JSON.stringify(Object.keys(after)));
  /* 기관 격리 — 옆 기관 주소는 자기 값을 본다 */
  ok("★ 옆 기관 주소(/demo)는 손대지 않은 normal 그대로",
    openInstitution((await tenantFromSlug(envAfter, "demo")).inst).textSize === "normal");
}

// ── 10. 공개 슬러그 라우트 전체 — 이행 전에도 200 ───────────────────────────
/* ★ 회귀 검사다. 컨트롤 DB 에 없는 칸을 부르면 이 두 경로가 통째로 500 이 나고, 그러면
   **로그인하지 않은 교실 태블릿의 첫 화면이 깨진다.** 함수 단위로만 보면 라우트 조립이
   틀렸을 때를 못 잡으므로 여기서는 실제 app.request 로 상태코드를 본다. */
section("10. 공개 라우트 — 칸 없는 컨트롤 DB 에서도 200 (로그아웃 상태의 첫 화면)");
{
  const d1Schema = fs.readFileSync(path.join(sqlDir, "schema-d1.sql"), "utf8");
  for (const before of [true, false]) {
    const env = makeEnv({ before });
    env.DB_SAMPLE = makeD1(d1Schema);
    if (!before) await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: "xlarge" });

    const partialApp = new Hono();
    registerAttendanceRoutes(partialApp);
    registerControlRoutes(partialApp);
    const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
    const call = async (url) => {
      const res = await app.request(url, {}, env);
      let json = null; try { json = await res.json(); } catch { json = null; }
      return { status: res.status, json };
    };
    const 라벨 = before ? "이행 전" : "이행 후";
    const want = before ? "normal" : "xlarge";

    const cls = await call("/api/public/sample/classes");
    ok(`★★ [${라벨}] GET /api/public/:slug/classes 가 200`, cls.status === 200, JSON.stringify(cls.json));
    ok(`[${라벨}] 그 응답의 institution.textSize 가 ${want}`,
      cls.json?.institution?.textSize === want, JSON.stringify(cls.json?.institution));

    const inst = await call("/api/public/sample/institution");
    ok(`★★ [${라벨}] GET /api/public/:slug/institution 이 200`, inst.status === 200, JSON.stringify(inst.json));
    ok(`[${라벨}] 그 응답의 institution.textSize 가 ${want}`,
      inst.json?.institution?.textSize === want, JSON.stringify(inst.json?.institution));
    ok(`[${라벨}] 없는 주소는 그대로 404 다(퇴행이 방어를 무르게 하지 않았다)`,
      (await call("/api/public/nosuch/institution")).status === 404);
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
   11~15절 — institutions.app_ratio (앱 화면의 세로:가로 비율 상한 · 2026-09-17)

   ★★ 이 절들이 가장 조심하는 것은 10절까지와 **똑같다**: 컨트롤 DB 는 로그인 경로다.
      칸이 없는데 SELECT app_ratio 를 하면 전 기관 로그인이 막힌다.
   ★  다만 **한 가지가 정반대다.** text_size 의 기본값 'normal' 은 "도입 전과 같은 화면"
      이었지만, app_ratio 의 기본값 '5:3' 은 **도입 전과 다른 화면**이다(도입 전에는 폭
      상한이라는 것이 아예 없었다). 그래서 이행 파일이 그 사실을 경고하는지까지 검사한다 —
      사람이 읽고 기관에 미리 알려야 하는 문장이라 값으로 못박아 둔다(14절).
   ═══════════════════════════════════════════════════════════════════════════ */

/* 비율 칸만 없는 정본 — text_size 는 그대로 있다. 두 이행이 **따로** 걸린다는 사실을
   그대로 흉내 낸 판이다(실제 운영 DB 가 지나갈 중간 상태다). */
/* ★ 2026-09-18 — 정본의 DEFAULT 가 '5:3' → 'half' 로, CHECK 목록이 넷 → 다섯으로 바뀌었다.
   이 정규식이 안 맞으면 아래 cutRatio 가 **throw 로 스위트를 통째로 죽인다**(실패 한 줄이
   아니다). 컬럼 정의의 모양을 바꿀 때는 여기부터 고칠 것. */
const CUT_RATIO = /,\n(?:\s*--[^\n]*\n)*\s*app_ratio\s+TEXT\s+NOT NULL DEFAULT 'half'\s*\n\s*CHECK \(app_ratio IN \('half','5:3','4:3','3:2','none'\)\)/;
const cutRatio = (src, 뭐) => {
  const cut = src.replace(CUT_RATIO, "");
  if (cut === src || /^\s*app_ratio\s+TEXT/m.test(cut.split("CREATE TABLE IF NOT EXISTS institution_slugs")[0])) {
    throw new Error(`${뭐} 에서 app_ratio 정의를 도려내지 못했습니다 — 컬럼 정의의 모양이 바뀌었다면 이 정규식도 함께 고치십시오.`);
  }
  return cut;
};
const SCHEMA_NO_RATIO = cutRatio(SCHEMA, "schema-control.sql");
/* 두 칸이 **모두** 없는 판 — 두 이행을 차례로 걸어 온 실제 운영 DB 의 출발점이다. */
const SCHEMA_NEITHER = cutRatio(SCHEMA_BEFORE, "text_size 를 도려낸 판");

/** 11~15절용 env. ratio=false 면 app_ratio 칸이 없다(text_size 는 있다). */
function makeRatioEnv({ ratio = true } = {}) {
  const d1 = makeD1(ratio ? SCHEMA : SCHEMA_NO_RATIO);
  const t = "2026-09-17T00:00:00.000Z";
  for (const [dom, slug, name] of [["sample.or.kr", "sample", "샘플기관"], ["demo.or.kr", "demo", "엠브이피기관"]]) {
    d1._raw.prepare(
      `INSERT INTO institutions (domain, slug, name, status, registered_by, named_by, created_at, updated_at, row_version)
       VALUES (?, ?, ?, 'active', 'pm@dev.example', ?, ?, ?, 1)`,
    ).run(dom, slug, name, "adm@" + dom, t, t);
  }
  return { CONTROL: d1, DEV_EMAIL_DOMAIN: "dev.example", DEV_ENTRA_TENANT_ID: "x" };
}

// ── 11. 값의 목록 · 정규화 · 검증 ──────────────────────────────────────────
/* ★★ 2026-09-18 — **값이 다섯으로 늘고 기본값이 'half' 가 되었다.**
   'half' 는 "본문 폭 = 창 폭의 절반(50vw) · 가운데 · 1025px 이상에서만" 이다. 어제까지는
   deploy/index.html 안에만 있던 토큰이라 서버가 모르는 값이었는데, 서버가 값을 내려보내는
   순간 화면 기본값이 밀려나 **어느 기관에도 걸리지 않았다**(라이브 실측 /sample → '4:3' ·
   /demo → 'none'). 그래서 서버·컨트롤 DB·셀렉터 세 곳에 정식 값으로 올렸다. */
section("11. 다섯 값과 기본값 — 'half' 가 기본이고 '제한 없음' 이 되돌리기 버튼이다");
ok("값은 정확히 다섯 개다", APP_RATIOS.length === 5, JSON.stringify(APP_RATIOS));
ok("★ 목록이 화면(deploy/index.html 의 <select id=\"instAppRatio\"> 옵션)과 **순서까지** 같다",
  JSON.stringify(APP_RATIOS) === JSON.stringify(["half", "5:3", "4:3", "3:2", "none"]), JSON.stringify(APP_RATIOS));
ok("★ 기본값 'half' 가 목록 맨 앞에 있다", APP_RATIOS[0] === "half", JSON.stringify(APP_RATIOS));
ok("★ 되돌리기 값 'none' 이 목록에 있다 — 관리자가 스스로 도입 전 화면으로 돌아갈 수 있다",
  APP_RATIOS.includes("none"));
ok("★★ 기본값은 half — 새 이행 SQL 의 DEFAULT 와 같다", APP_RATIO_DEFAULT === "half", APP_RATIO_DEFAULT);
ok("새 이행 SQL 의 DEFAULT 도 정말 'half' 다(문장에서 확인)",
  /DEFAULT 'half'/.test(MIGRATION_HALF), "이행 파일에서 DEFAULT 'half' 를 찾지 못했다");
ok("정본 스키마의 DEFAULT 도 'half' 다",
  /app_ratio\s+TEXT\s+NOT NULL DEFAULT 'half'/.test(SCHEMA));
ok("정본 스키마의 CHECK 도 다섯 값이다",
  /CHECK \(app_ratio IN \('half','5:3','4:3','3:2','none'\)\)/.test(SCHEMA));
/* ★ 앞선 이행(칸을 붙이는 ALTER)은 그대로 '5:3' 이다 — 과거 기록이라 고치지 않는다.
   그 파일을 고치면 이미 그것을 건 DB 의 이력과 어긋난다. */
ok("★ 앞선 이행(add-app-ratio)은 여전히 DEFAULT '5:3' 이다 — 지나간 기록은 고치지 않는다",
  /DEFAULT\s+'5:3'/.test(MIGRATION_RATIO));
for (const bad of ["", null, undefined, "9:9", "5:3;DROP", 3, "0.6"])
  ok(`읽기는 관대하다 — ${JSON.stringify(bad)} 는 half 로 접는다`,
    normalizeAppRatio(bad) === "half", normalizeAppRatio(bad));
ok("★ 'half' 자체도 그대로 통과한다(정식 값이다)", normalizeAppRatio("half") === "half");
ok("★ 'half' 는 쓰기 검증도 통과한다 — 셀렉터에서 골라 저장할 수 있다",
  validateAppRatio("half").ok === true && validateAppRatio("half").value === "half",
  JSON.stringify(validateAppRatio("half")));
ok("★ 'none' 은 접지 않는다 — 모르는 값이 아니라 관리자가 고른 값이다", normalizeAppRatio("none") === "none");
ok("대소문자·공백은 접어 준다", normalizeAppRatio("  NONE \n") === "none");
for (const v of APP_RATIOS) ok(`${v} 는 통과`, validateAppRatio(v).ok === true && validateAppRatio(v).value === v);
for (const bad of ["9:9", "", null, undefined, "5:3 ", "0.6", "'none'"]) {
  const r = validateAppRatio(bad);
  const should = String(bad ?? "").trim().toLowerCase();
  if (APP_RATIOS.includes(should)) continue;   /* "5:3 " 은 공백만 다르므로 통과가 맞다 */
  ok(`${JSON.stringify(bad)} 는 거절되고 400 이다`, r.ok === false && r.status === 400, JSON.stringify(r));
}
ok("거절 문구가 고를 수 있는 값을 알려 준다",
  /5:3/.test(validateAppRatio("9:9").error || "") && /제한 없음/.test(validateAppRatio("9:9").error || ""),
  validateAppRatio("9:9").error);
ok("★ 거절 문구에 새 값(화면 절반)도 들어 있다",
  /화면 절반\(half\)/.test(validateAppRatio("9:9").error || ""), validateAppRatio("9:9").error);

// ── 12. ★★ 이행 전 배포 — 로그인이 막히지 않는다 ───────────────────────────
section("12. ★★ app_ratio 칸이 없는 컨트롤 DB — 던지지 않고 half 로 퇴행한다(로그인 경로)");
{
  const env = makeRatioEnv({ ratio: false });
  let probe = null, probeThrew = null;
  try { probe = await hasAppRatioColumn(env); } catch (e) { probeThrew = e; }
  ok("★ 탐침이 던지지 않고 false 를 돌려준다", probeThrew === null && probe === false,
    probeThrew ? `던졌다: ${probeThrew.message}` : `돌려준 값: ${probe}`);

  let inst = null, threw = null;
  try { inst = await getInstitution(env, "sample.or.kr"); } catch (e) { threw = e; }
  ok("★ getInstitution 이 던지지 않는다", threw === null, threw && threw.message);
  ok("★ app_ratio 가 half 로 채워져 있다", inst && inst.app_ratio === "half", JSON.stringify(inst && inst.app_ratio));
  ok("★ 같은 판에서 text_size 는 실제 칸을 읽는다(한쪽만 이행된 중간 상태가 정상 동작한다)",
    inst && inst.text_size === "normal", JSON.stringify(inst && inst.text_size));
  ok("★ publicInstitution 이 appRatio:'half' 를 내려보낸다",
    publicInstitution(inst).appRatio === "half", JSON.stringify(publicInstitution(inst)));
  ok("슬러그 조회도 던지지 않는다", (await getInstitutionBySlug(env, "sample")).app_ratio === "half");
  ok("기관ID 조회도 던지지 않는다", (await getInstitutionById(env, inst.id)).app_ratio === "half");
  ok("로고까지 읽는 질의도 던지지 않는다", "logo_data" in (await getInstitution(env, "sample.or.kr", { withLogo: true })));

  const a = await resolveAccess(env, { email: "teacher@sample.or.kr", name: "강사" });
  ok("★★ 로그인 판정이 통과한다(이행 전에도 로그인이 막히지 않는다)", a.ok === true, JSON.stringify(a));
  ok("★★ 로그인 응답에 실리는 기관 정보도 half", publicInstitution(a.institution).appRatio === "half");

  const r = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { appRatio: "none" });
  ok("★ 이행 전 저장은 409 로 거절한다(조용히 삼키지 않는다)", r.ok === false && r.status === 409, JSON.stringify(r));
  /* ★ 2026-09-18 — 안내하는 파일 이름이 새 이행으로 바뀌었다. 칸 자체가 없는 아주 옛 DB 라면
     add-app-ratio 를 먼저 걸어야 하는데, 그 사실은 control.js 의 migration 옆 주석과
     이행 파일 머리말 양쪽에 적어 두었다. */
  ok("무엇을 해야 하는지(이행 파일 이름) 알려 준다",
    /migrate-control-app-ratio-half\.sql/.test(r.error || ""), r.error);
  ok("그동안 화면이 어떻게 보이는지도 말해 준다", /창 폭의 절반/.test(r.error || ""), r.error);

  const bad = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { appRatio: "9:9" });
  ok("이행 전이라도 틀린 값은 400(409 가 아니다)", bad.ok === false && bad.status === 400, JSON.stringify(bad));

  /* ★ 한쪽만 이행된 판에서 **다른 쪽 저장은 막히면 안 된다** — 409 가 설정마다 따로 나야 한다 */
  const ts = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: "large" });
  ok("★★ app_ratio 만 없는 판에서 글씨 크기 저장은 그대로 성공한다",
    ts.ok === true && ts.institution.text_size === "large", JSON.stringify(ts));
  const keep = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { name: "샘플기관2" });
  ok("★ 기관명만 고치는 저장도 이행 전에 성공한다", keep.ok === true && keep.institution.name === "샘플기관2");
}

// ── 13. 탐침이 설정마다 따로 돈다 ──────────────────────────────────────────
section("13. ★ 탐침은 설정마다 따로다 — 한쪽 true 가 다른 쪽으로 새지 않는다");
{
  const env = makeRatioEnv({ ratio: false });
  ok("text_size 는 true(정본에 있다)", (await hasTextSizeColumn(env)) === true);
  ok("★★ 그런데 app_ratio 는 false 다 — WeakSet 이 설정마다 따로여야 나오는 답이다",
    (await hasAppRatioColumn(env)) === false);
  ok("false 는 캐시하지 않는다 — 다시 물어도 false", (await hasAppRatioColumn(env)) === false);

  env.CONTROL._raw.exec(MIGRATION_RATIO);   /* 담당자가 두 번째 이행 SQL 을 건 순간 */
  ok("★ 워커 재시작 없이 곧바로 true 가 된다", (await hasAppRatioColumn(env)) === true);
  const inst = await getInstitution(env, "sample.or.kr");
  ok("이행 직후 첫 조회부터 실제 칸을 읽는다", inst.app_ratio === "5:3", JSON.stringify(inst.app_ratio));

  const other = makeRatioEnv({ ratio: false });
  ok("★★ 이행한 DB 의 true 가 칸 없는 다른 컨트롤 DB 로 새지 않는다",
    (await hasAppRatioColumn(other)) === false);
}

// ── 14. 이행 SQL ① 칸 붙이기 ───────────────────────────────────────────────
/* ★★ 2026-09-18 — 비율 이행이 **둘**이 되었다. 운영 컨트롤 DB 는 이 순서로 지나간다:
     ① migrate-control-add-app-ratio.sql   ALTER 로 칸을 붙인다(DEFAULT '5:3', CHECK 네 값)
     ② migrate-control-app-ratio-half.sql  표를 재생성해 CHECK 에 'half' 를 넣고
                                           DEFAULT 를 'half' 로, 기존 행도 'half' 로 바꾼다
   ②가 ALTER 가 아닌 이유는 하나뿐이다 — **SQLite 는 CHECK 을 ALTER 로 못 바꾼다.** */
section("14. 이행 SQL ① 칸 붙이기 — 1회성 · ★ '화면이 좁아진다' 경고");
{
  const colsOf = (db) => db.prepare("PRAGMA table_info(institutions)").all()
    .map((r) => `${r.name}|${r.type}|notnull=${r.notnull}|default=${r.dflt_value}`).sort();

  const fresh = new DatabaseSync(":memory:"); fresh.exec(SCHEMA);
  const old = new DatabaseSync(":memory:"); old.exec(SCHEMA_NO_RATIO);
  ok("(준비) 옛 DB 에는 app_ratio 가 없다", !colsOf(old).some((c) => c.startsWith("app_ratio|")));

  old.exec(MIGRATION_RATIO);
  ok("★ 이행을 걸면 칸이 생긴다", colsOf(old).some((c) => c.startsWith("app_ratio|")));
  /* ★ 2026-09-18 — 이 이행 **하나만으로는** 정본과 같아지지 않는다. DEFAULT 가 '5:3' 이고
     CHECK 이 네 값이라, 정본('half' · 다섯 값)이 되려면 두 번째 이행이 더 필요하다. */
  ok("★ 이 이행만으로는 아직 정본과 다르다(DEFAULT 가 '5:3')",
    JSON.stringify(colsOf(fresh)) !== JSON.stringify(colsOf(old)),
    `정본:\n        ${colsOf(fresh).join("\n        ")}\n      이행:\n        ${colsOf(old).join("\n        ")}`);
  old.exec(MIGRATION_HALF);
  ok("★★ 두 번째 이행까지 걸면 정본으로 새로 만든 DB 와 컬럼 집합이 **완전히 같다**",
    JSON.stringify(colsOf(fresh)) === JSON.stringify(colsOf(old)),
    `정본:\n        ${colsOf(fresh).join("\n        ")}\n      이행:\n        ${colsOf(old).join("\n        ")}`);

  /* ★ 세 이행을 **차례로** 건 DB 도 정본과 같아야 한다 — 실제 운영 컨트롤 DB 가 지나갈 길이다 */
  const both = new DatabaseSync(":memory:"); both.exec(SCHEMA_NEITHER);
  both.exec(MIGRATION); both.exec(MIGRATION_RATIO); both.exec(MIGRATION_HALF);
  ok("★★ 세 이행을 차례로 건 옛 DB 도 정본과 같은 컬럼 집합이 된다",
    JSON.stringify(colsOf(fresh)) === JSON.stringify(colsOf(both)),
    `정본:\n        ${colsOf(fresh).join("\n        ")}\n      이행3회:\n        ${colsOf(both).join("\n        ")}`);

  let twice = null;
  try { old.exec(MIGRATION_RATIO); } catch (e) { twice = e; }
  ok("★ 두 번 걸면 duplicate column 으로 죽는다 — 이 파일은 1회성이다",
    twice !== null && /duplicate column/i.test(String(twice.message)), String(twice && twice.message));
  ok("★ 그 사실이 이행 파일 머리말에 적혀 있다", /두 번 걸면 죽는다/.test(MIGRATION_RATIO));

  /* ★★ 여기가 text_size 이행과 **정반대**인 지점이다. 그쪽 파일은 "이 이행만으로는 어느
     화면도 달라지지 않는다" 고 적었다. 이쪽은 실제로 달라지므로 그렇게 적으면 안 되고,
     반대로 "달라진다" 를 분명히 적어야 한다. 사람이 기관에 미리 알려야 하는 문장이다. */
  ok("★★ 이행 파일이 '화면이 실제로 좁아진다' 고 경고한다",
    /실제로 좁아진다/.test(MIGRATION_RATIO), "경고 문장을 찾지 못했다");
  ok("★★ text_size 이행의 '어느 화면도 달라지지 않는다' 를 여기 베껴 오지 않았다",
    !/어느 기관의\s*\n?--\s*화면도 달라지지 않는다|이 이행 하나만으로는/.test(MIGRATION_RATIO));
  ok("★ 되돌리는 방법(관리자가 '제한 없음' 을 고른다)도 적혀 있다",
    /제한 없음/.test(MIGRATION_RATIO), "되돌리기 안내를 찾지 못했다");
  ok("★ 적용·확인 명령이 적혀 있다",
    /wrangler d1 execute CONTROL --remote --file=\.\.\/sql\/migrate-control-add-app-ratio\.sql/.test(MIGRATION_RATIO)
    && /SELECT domain, text_size, app_ratio FROM institutions/.test(MIGRATION_RATIO));

  const seeded = new DatabaseSync(":memory:"); seeded.exec(SCHEMA_NO_RATIO);
  seeded.prepare("INSERT INTO institutions (domain, status, registered_by) VALUES ('old.or.kr','active','pm@dev')").run();
  seeded.exec(MIGRATION_RATIO);
  ok("★★ 이행 전부터 있던 기관 행은 5:3 이 된다 — **그 순간 그 기관 화면이 좁아진다**",
    seeded.prepare("SELECT app_ratio FROM institutions").all()[0].app_ratio === "5:3");

  fresh.close(); old.close(); both.close(); seeded.close();
}

// ── 14-half. 이행 SQL ② 'half' 를 값 목록에 넣는 **표 재생성** ─────────────
/* ★★ 여기가 이 판에서 제일 위험한 파일이다. institutions 는 **전 기관 로그인이 지나가는
   자리**이고, 재생성하면서 컬럼·인덱스를 하나라도 빠뜨리면 그 순간 전부가 막힌다.
   그래서 "파일에 무슨 글자가 적혀 있는가" 만 보지 않고 **실제로 걸어 보고 결과를 견준다.** */
section("14-half. 이행 SQL ② — 표 재생성 · 컬럼/인덱스 전수 보존 · 되돌리기·검증 안내");
{
  const colsOf = (db) => db.prepare("PRAGMA table_info(institutions)").all()
    .map((r) => `${r.name}|${r.type}|notnull=${r.notnull}|default=${r.dflt_value}|pk=${r.pk}`).sort();
  const idxOf = (db) => db.prepare(
    "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='institutions'").all()
    .map((r) => r.name).sort();

  /* 옛 판: 칸은 있으나 CHECK 이 네 값이고 DEFAULT 가 '5:3' — 곧 지금의 원격 컨트롤 DB 다. */
  const live = new DatabaseSync(":memory:"); live.exec(SCHEMA_NO_RATIO); live.exec(MIGRATION_RATIO);
  const ins = live.prepare(
    `INSERT INTO institutions (domain, slug, name, status, registered_by, named_by,
       created_at, updated_at, row_version, entra_tenant_id, text_size)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  ins.run("sample-center.example.org", "sample", "샘플기관", "active", "pm@dev.example", "adm@sample", "2026-01-01", "2026-01-02", 7, "tid-1", "xlarge");
  ins.run("demo.or.kr", "demo", null, "pending", "pm@dev.example", null, "2026-02-01", "2026-02-02", 1, null, "normal");
  live.prepare("UPDATE institutions SET app_ratio = ? WHERE slug = ?").run("4:3", "sample");
  live.prepare("UPDATE institutions SET app_ratio = ? WHERE slug = ?").run("none", "demo");
  const before = live.prepare("SELECT * FROM institutions ORDER BY id").all();

  live.exec(MIGRATION_HALF);
  const after = live.prepare("SELECT * FROM institutions ORDER BY id").all();

  /* ── ① 한 행도 잃지 않는다 ── */
  ok("★★ 행 수가 그대로다 — 재생성에서 한 기관도 잃지 않았다",
    before.length === 2 && after.length === 2, `${before.length} → ${after.length}`);

  /* ── ② app_ratio 말고는 **한 칸도** 달라지지 않는다 ── */
  const changed = [];
  for (let k = 0; k < before.length; k++) {
    for (const col of Object.keys(before[k])) {
      if (col === "app_ratio") continue;
      if (before[k][col] !== after[k][col]) changed.push(`${before[k].domain}.${col}: ${before[k][col]} → ${after[k][col]}`);
    }
  }
  ok("★★ app_ratio 를 뺀 모든 컬럼이 값까지 그대로다(id·slug·로고·row_version·시각 전부)",
    changed.length === 0, changed.join(" / "));

  /* ── ③ 사용자 결정: 두 기관 모두 half ── */
  ok("★★ sample 의 '4:3' 이 'half' 로 바뀐다(화면이 실제로 바뀐다)",
    before[0].app_ratio === "4:3" && after[0].app_ratio === "half",
    JSON.stringify([before[0].app_ratio, after[0].app_ratio]));
  ok("★★ demo 의 'none' 도 'half' 로 바뀐다",
    before[1].app_ratio === "none" && after[1].app_ratio === "half",
    JSON.stringify([before[1].app_ratio, after[1].app_ratio]));

  /* ── ④ 스키마가 정본과 같아진다 ── */
  const fresh2 = new DatabaseSync(":memory:"); fresh2.exec(SCHEMA);
  ok("★★ 재생성 결과의 컬럼 집합이 정본(schema-control.sql)과 완전히 같다",
    JSON.stringify(colsOf(fresh2)) === JSON.stringify(colsOf(live)),
    `정본:\n        ${colsOf(fresh2).join("\n        ")}\n      재생성:\n        ${colsOf(live).join("\n        ")}`);
  ok("★★ 인덱스 세 개가 그대로 돌아온다(ux_domain · ix_status · ux_slug)",
    JSON.stringify(idxOf(live)) === JSON.stringify(["ix_institutions_status", "ux_institutions_domain", "ux_institutions_slug"]),
    JSON.stringify(idxOf(live)));
  ok("★ 그 인덱스 목록이 정본과도 같다", JSON.stringify(idxOf(fresh2)) === JSON.stringify(idxOf(live)));
  ok("★ institutions_new 라는 임시 표가 남아 있지 않다",
    live.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'institutions_new'").get().n === 0);

  /* ── ⑤ UNIQUE 인덱스가 **실제로** 문다(이름만 돌아온 것이 아니다) ── */
  let dup = null;
  try { live.prepare("INSERT INTO institutions (domain, slug, status, registered_by) VALUES (?,?,?,?)").run("sample-center.example.org", "zz", "active", "x"); } catch (e) { dup = e; }
  ok("★★ domain UNIQUE 가 살아 있다 — 같은 도메인이 둘 생기지 않는다", dup !== null, String(dup && dup.message));
  let dup2 = null;
  try { live.prepare("INSERT INTO institutions (domain, slug, status, registered_by) VALUES (?,?,?,?)").run("new.or.kr", "sample", "active", "x"); } catch (e) { dup2 = e; }
  ok("★★ slug UNIQUE 가 살아 있다 — 같은 주소가 둘 생기면 B 기관이 A 기관 DB 를 읽는다", dup2 !== null, String(dup2 && dup2.message));

  /* ── ⑥ 새 CHECK 이 실제로 문다 · 옛 값은 그대로 통과한다 ── */
  let bad = null;
  try { live.prepare("UPDATE institutions SET app_ratio = ?").run("9:9"); } catch (e) { bad = e; }
  ok("★ 새 CHECK 이 모르는 값을 문다", bad !== null && /CHECK/i.test(String(bad.message)), String(bad && bad.message));
  let old4 = null;
  try { live.prepare("UPDATE institutions SET app_ratio = ?").run("4:3"); } catch (e) { old4 = e; }
  ok("★★ 옛 네 값은 그대로 통과한다 — 새 목록은 옛 목록의 **상위 집합**이다(되돌리기가 쉽다)",
    old4 === null, String(old4 && old4.message));

  /* ── ⑦ 파일 머리말이 사람에게 말해 주어야 하는 것들 ── */
  ok("★ 왜 재생성인가 — CHECK 은 ALTER 로 못 바꾼다고 적혀 있다",
    /CHECK 제약을 ALTER TABLE 로 바꾸지 못한다/.test(MIGRATION_HALF));
  ok("★★ 이 이행이 화면을 실제로 바꾼다고 경고한다(sample 4:3 · demo 제한없음 → 절반)",
    /화면을 실제로 바꾼다/.test(MIGRATION_HALF)
    && /app_ratio = .4:3./.test(MIGRATION_HALF) && /app_ratio = .none./.test(MIGRATION_HALF),
    "경고 문장을 찾지 못했다");
  ok("★★ 실행 **전** 백업 확인 쿼리가 있다(사람이 눈으로 보고 값을 적어 둔다)",
    /SELECT id,domain,name,status,app_ratio FROM institutions;/.test(MIGRATION_HALF));
  ok("★★ 실행 **후** 검증 쿼리가 있다 — 행 수 · app_ratio 값 · sqlite_master 의 새 CHECK",
    /SELECT COUNT\(\*\) AS n FROM institutions;/.test(MIGRATION_HALF)
    && /sqlite_master WHERE tbl_name=.institutions.;/.test(MIGRATION_HALF));
  ok("★★ 되돌리기 절차가 적혀 있다",
    /되돌리기 절차/.test(MIGRATION_HALF) && /UPDATE institutions SET app_ratio=.4:3./.test(MIGRATION_HALF));
  ok("★★ 1회성이라는 사실과, 두 번 걸면 어떻게 되는지가 적혀 있다",
    /1회성이다\. 두 번 걸지 마라/.test(MIGRATION_HALF) && /두 번 걸면 무슨 일이 일어나는가/.test(MIGRATION_HALF));
  ok("★★ 배포 순서(이행 → 워커 → 프런트)가 적혀 있다",
    /배포 순서/.test(MIGRATION_HALF) && /이 이행 SQL 먼저/.test(MIGRATION_HALF)
    && /그 다음 워커 배포/.test(MIGRATION_HALF) && /마지막에 프런트/.test(MIGRATION_HALF));
  /* ★ 2026-09-18 — 여기는 '확인 필요' 였다가 **실측으로 확정**됐다. D1 은 SQL 의
     BEGIN TRANSACTION 을 거부하고(오류 전문이 파일에 적혀 있다), --file 의 여러 문장은
     이미 원자적이다. 그래서 이 파일에는 BEGIN·COMMIT·PRAGMA 가 **없어야 한다** —
     있으면 실행 자체가 실패한다. 그것을 값으로 못박는다. */
  ok("★★ BEGIN/COMMIT 이 없다 — D1 이 SQL 트랜잭션을 거부한다(있으면 실행이 실패한다)",
    !/^\s*(BEGIN|COMMIT)\s*;/m.test(MIGRATION_HALF));
  ok("★★ PRAGMA 실행문이 없다 — 외래키가 하나도 없고 D1 에서 무의미하다",
    !/^\s*PRAGMA\s+\w+\s*=/m.test(MIGRATION_HALF));
  /* ★★ 2026-09-18 실측 — wrangler 는 **주석 안에 적힌 그 단어까지 세어서** 파일을 거부한다
     ("as it contains several transactions"). 그래서 실행문뿐 아니라 **파일 전체**에 그 두
     단어가 없어야 한다. 이 단언이 그것을 지킨다 — 다음 사람이 설명을 보태다 되살리면 여기서
     걸린다(안 걸리면 이행이 현장에서 실패한다). */
  ok("★★ 파일 어디에도 트랜잭션 키워드가 없다 — 주석에 적어도 wrangler 가 파일을 거부한다",
    !/\bBEGIN\b/.test(MIGRATION_HALF) && !/\bCOMMIT\b/.test(MIGRATION_HALF));
  ok("★ 그 거동이 실측으로 확정돼 파일에 적혀 있다(추측이 아니라 근거가 남아 있다)",
    /실측/.test(MIGRATION_HALF) && /several\s+transactions/.test(MIGRATION_HALF)
    && /원자적/.test(MIGRATION_HALF));
  ok("★ 적용 명령이 적혀 있다",
    /wrangler d1 execute CONTROL --remote --file=\.\.\/sql\/migrate-control-app-ratio-half\.sql/.test(MIGRATION_HALF));

  /* ── ⑧ 재생성 절차의 뼈대가 파일에 들어 있는가 ── */
  for (const [무엇, re] of [
    ["새 표 생성", /CREATE TABLE institutions_new \(/],
    ["옛 표 DROP", /DROP TABLE institutions;/],
    ["이름 바꾸기", /ALTER TABLE institutions_new RENAME TO institutions;/],
    ["인덱스 재생성 3개", /ux_institutions_domain[\s\S]*ix_institutions_status[\s\S]*ux_institutions_slug/],
  ]) ok(`★ 재생성 절차에 ${무엇} 이(가) 있다`, re.test(MIGRATION_HALF));

  /* ★★ SELECT * 금지 — 두 표의 물리적 컬럼 순서가 다를 수 있어 조용히 어긋난다.
     정본의 모든 컬럼(2026-10-13 부터 18개 — data_mode 세 칸 포함)을 **이름으로 명시**했는지 값으로 확인한다. */
  ok("★★ SELECT * 를 쓰지 않았다", !/SELECT\s+\*\s+FROM institutions/i.test(MIGRATION_HALF));
  const copy = (MIGRATION_HALF.match(/INSERT INTO institutions_new \(([\s\S]*?)\)\s*\nSELECT([\s\S]*?)FROM institutions;/) || []);
  const named = (copy[1] || "").split(",").map((x) => x.trim()).filter(Boolean);
  const picked = (copy[2] || "").split(",").map((x) => x.trim()).filter(Boolean);
  /* ★ colsOf 는 "이름|타입|…" 전체 문자열로 정렬하므로 name 이 named_by 뒤로 간다.
     여기서는 **이름만** 떼어 다시 정렬해야 아래 집합 비교가 성립한다. */
  const SCHEMA_COLS = colsOf(fresh2).map((c) => c.split("|")[0]).sort();
  ok("★★ INSERT 가 컬럼을 이름으로 명시했고, 그 집합이 정본 컬럼(18칸)과 정확히 같다",
    named.length === SCHEMA_COLS.length && JSON.stringify([...named].sort()) === JSON.stringify(SCHEMA_COLS),
    `${named.length}칸: ${named.join(",")}`);
  ok("★★ SELECT 쪽 컬럼 목록이 INSERT 쪽과 **순서까지** 같다(어긋나면 slug 칸에 기관명이 들어간다)",
    JSON.stringify(named) === JSON.stringify(picked), `${named.join(",")}\n      / ${picked.join(",")}`);
  ok("★★ UPDATE 가 app_ratio 컬럼 하나만 건드린다",
    /UPDATE institutions_new SET app_ratio = 'half';/.test(MIGRATION_HALF)
    && (MIGRATION_HALF.match(/^UPDATE /gm) || []).length === 1,
    JSON.stringify(MIGRATION_HALF.match(/^UPDATE .*/gm)));

  /* ── ⑨ 두 번 걸면? 죽지 않는다 — 조용히 값을 덮는다. 그 사실을 값으로 못박는다 ── */
  live.prepare("UPDATE institutions SET app_ratio = ? WHERE slug = ?").run("none", "demo");
  let twice = null;
  try { live.exec(MIGRATION_HALF); } catch (e) { twice = e; }
  ok("★★ 두 번 걸어도 오류로 막히지 않는다 — 안전한 실패가 없다는 뜻이다",
    twice === null, String(twice && twice.message));
  ok("★★ 그래서 두 번째 실행이 관리자가 고른 값('none')을 조용히 'half' 로 덮는다 — 파일이 그렇게 경고한다",
    live.prepare("SELECT app_ratio FROM institutions WHERE slug = 'demo'").get().app_ratio === "half"
    && /조용히 성공한다/.test(MIGRATION_HALF) && /아무 경고 없이 .half. 로 덮인다/.test(MIGRATION_HALF));

  live.close(); fresh2.close();
}

// ── 15. 이행 뒤 — 값이 오간다 · 기관 격리 · 공개 응답 ──────────────────────
/* ★ 아래 for 루프는 APP_RATIOS 를 돈다 — 2026-09-18 부터 'half' 도 그 안에 있으므로
   "half 를 골라 저장하면 로그인 응답과 로그인 전 공개 응답에 그대로 실린다" 가 함께 검사된다. */
section("15. 이행 뒤 — 관리자가 정하면 로그인 전 화면까지 그 폭으로 뜬다");
{
  const env = makeRatioEnv();
  /* ★ 2026-09-18 — 정본 DEFAULT 가 'half' 가 되었으므로 새로 만든 행도 half 로 시작한다. */
  ok("DEFAULT 덕에 기존 기관 행은 half 로 시작한다",
    (await getInstitution(env, "sample.or.kr")).app_ratio === "half");

  for (const v of APP_RATIOS) {
    const r = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { appRatio: v });
    ok(`${v} 로 저장된다`, r.ok === true && r.institution.app_ratio === v, JSON.stringify(r));
    ok(`  → 로그인 응답 모양(appRatio)에도 ${v} 로 실린다`, publicInstitution(r.institution).appRatio === v);
    ok(`  → 로그인 **전** 공개 응답에도 ${v} 로 실린다`,
      openInstitution((await tenantFromSlug(env, "sample")).inst).appRatio === v);
  }
  const bad = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { appRatio: "9:9" });
  ok("★ 모르는 값은 400 — DB 까지 가지 않는다", bad.ok === false && bad.status === 400, JSON.stringify(bad));
  ok("  → 거절돼도 저장된 값은 그대로다", (await getInstitution(env, "sample.or.kr")).app_ratio === "none");

  const nameOnly = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { name: "샘플기관3" });
  ok("★ appRatio 키가 없는 저장은 기존 값을 보존한다",
    nameOnly.ok === true && nameOnly.institution.app_ratio === "none", JSON.stringify(nameOnly.institution));

  /* ★ 두 설정을 한 번에 보낸다 — 화면의 [저장] 버튼 하나가 실제로 하는 일이다 */
  const both = await updateInstitution(env, "adm@sample.or.kr", "sample.or.kr", { textSize: "xlarge", appRatio: "4:3" });
  ok("★★ 글씨 크기와 비율이 **한 번의 저장**으로 함께 바뀐다",
    both.ok === true && both.institution.text_size === "xlarge" && both.institution.app_ratio === "4:3",
    JSON.stringify(both.institution));

  /* ── 기관 격리 ── */
  ok("★★ 옆 기관(demo)은 손대지 않은 half 그대로다", (await getInstitution(env, "demo.or.kr")).app_ratio === "half");
  await updateInstitution(env, "adm@demo.or.kr", "demo.or.kr", { appRatio: "3:2" });
  ok("demo 를 3:2 로 바꿔도 sample 는 4:3 그대로", (await getInstitution(env, "sample.or.kr")).app_ratio === "4:3");
  ok("★ 로그인 판정도 자기 기관 값을 가져온다(sample)",
    publicInstitution((await resolveAccess(env, { email: "t@sample.or.kr" })).institution).appRatio === "4:3");
  ok("★ 로그인 전 공개 조회도 기관마다 자기 값",
    openInstitution((await tenantFromSlug(env, "demo")).inst).appRatio === "3:2");

  const { results } = await env.CONTROL.prepare(
    "SELECT detail FROM control_audit WHERE action = 'institution.update' AND target = 'demo.or.kr'").all();
  ok("★ 누가 비율을 바꿨는지 이력에 남는다",
    (results || []).some((r) => /화면 비율/.test(r.detail || "")), JSON.stringify(results));

  /* DB CHECK 은 여기서도 마지막 그물이다 */
  let threw = null;
  try { env.CONTROL._raw.exec("UPDATE institutions SET app_ratio = '9:9'"); } catch (e) { threw = e; }
  ok("★ CHECK 제약이 실제로 문다", threw !== null && /CHECK/i.test(String(threw.message)), String(threw && threw.message));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail ? 1 : 0);
