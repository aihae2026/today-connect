/*
 * [1-2] 강사 출입증 폐기·재발급·기관 중지 즉시 반영 (2026-10-29)
 *
 *   1. 발급 → 명단 200 → DELETE /api/instructor-codes/:classId → 명단·출결 저장 401
 *   2. 재발급(다른 코드) → 이전 출입증 401 · 새 출입증 200 · 같은 코드로 다시 저장해도 이전 출입증 401(2026-11-04)
 *   3. 기관 suspended → 401 · active 로 되돌리면 200 (같은 isolate 캐시 즉시 비움)
 *   4. IP 고정 이행 전 컨트롤 DB 에서도 상태 검사가 작동
 *   5. 코드 exp 가 지나면 401
 *   6. 출입증에 원문 코드가 없다(ch 는 HMAC — 비밀 없이 6자리 대입으로 맞출 수 없음)
 *   7. ch 없는 옛 출입증 401 · 컨트롤 DB 장애는 기존대로 503 CONTROL_DOWN
 *   8. (2026-11-04) 캐시가 따뜻한 isolate 에서도 기관 중지 즉시 401 · 재활성 즉시 200 · 장애 503
 *   9. (2026-11-04) issued_at 이 날짜만인 옛 행은 옛 형식 ch — 배포 순간 기존 출입증 유지
 *
 * 실행: cd backend-base/worker && node test/class-pass-revoke-test.mjs
 */
import crypto from "node:crypto";
import { SignJWT, decodeJwt } from "jose";
import { harness, setup, read, kst } from "./pcsync-helpers.mjs";
import { makeD1 } from "./d1-shim.mjs";

const { ok, section, done } = harness();
const S = await setup();
const { env, app, insts } = S;
const { issueClassPass } = await import("../src/auth.js");
const { setInstitutionStatus } = await import("./impl.mjs");   /* W16: rust 구현이면 Rust IP 정책 캐시도 비운다 */
/* [1-1] 병합 뒤: 비관리자 출결 저장은 회차 번호가 날짜의 회차와 맞아야 한다 — 오늘 회차를 보낸다. */
const { roundNoOfDate } = await import("../src/attendance.js");

await S.seed("sample", { classes: [{ id: "c1", name: "수업1" }, { id: "c2", name: "수업2" }],
  members: [{ no: "M001", name: "가나다" }], enrollments: [{ classId: "c1", no: "M001" }] });

async function req(method, url, { tok, body, e = env, a = app } = {}) {
  const h = {};
  if (tok) h.Authorization = "Bearer " + tok;
  if (body !== undefined) h["Content-Type"] = "application/json";
  const res = await a.request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }, e);
  let json = null; try { json = await res.json(); } catch { /* */ }
  return { status: res.status, json };
}
const adminPut = (body) => req("PUT", "/api/instructor-codes", { tok: insts.sample.adm, body });
const session = (classId, code) => req("POST", "/api/public/sample/instructor-codes/session", { body: { classId, code } });
const roster = (tok, cls = "c1", e, a) => req("GET", `/api/classes/${cls}/roster`, { tok, e, a });
const save = (tok, cls = "c1") => req("PUT", "/api/attendance", { tok, body: { classId: cls, roundNo: roundNoOfDate(kst(0)), sessionDate: kst(0), rows: [{ memberNo: "M001", status: "출석" }] } });

// ── 1 ─────────────────────────────────────────────────────────────────────
section("1. 폐기(DELETE) → 이미 받은 출입증도 즉시 401");
let r = await adminPut({ classId: "c1", code: "135790" });
ok("관리자 코드 발급 200", r.status === 200 && r.json.code === "135790", JSON.stringify(r.json));
r = await session("c1", "135790");
ok("코드 입력 → 출입증 발급", r.status === 200 && !!r.json.token, JSON.stringify(r.json));
const pass1 = r.json.token;
r = await roster(pass1);
ok("발급 직후 명단 200", r.status === 200, JSON.stringify(r.json));
r = await save(pass1);
ok("발급 직후 출결 저장 200", r.status === 200, JSON.stringify(r.json));
r = await req("DELETE", "/api/instructor-codes/c1", { tok: insts.sample.adm });
ok("관리자 폐기 200", r.status === 200);
r = await roster(pass1);
ok("★ 폐기 뒤 명단 GET 401", r.status === 401, JSON.stringify(r.json));
ok("문구는 출입증 체계(코드를 다시/새 코드를 입력)", /코드를 입력해 주세요/.test(r.json?.error || ""), r.json?.error);
r = await save(pass1);
ok("★ 폐기 뒤 출결 저장 401", r.status === 401, JSON.stringify(r.json));

// ── 2 ─────────────────────────────────────────────────────────────────────
section("2. 재발급(다른 코드) → 이전 출입증 401 · 새 출입증 200");
await adminPut({ classId: "c1", code: "111111" });
const old = (await session("c1", "111111")).json.token;
ok("이전 출입증 200", (await roster(old)).status === 200);
r = await adminPut({ classId: "c1", code: "222222" });
ok("다른 코드로 재발급 200", r.status === 200 && r.json.code === "222222");
r = await roster(old);
ok("★ 이전 출입증 401", r.status === 401, JSON.stringify(r.json));
const fresh = (await session("c1", "222222")).json.token;
r = await roster(fresh);
ok("★ 새 출입증 200", r.status === 200, JSON.stringify(r.json));
r = await adminPut({ classId: "c1", code: "222222" });
ok("같은 코드로 다시 저장 200", r.status === 200 && r.json.code === "222222");
r = await roster(fresh);
ok("★ 같은 코드로 다시 저장하면 이전 출입증 401(옛 한계 해소)", r.status === 401 && /바뀌었거나 폐기/.test(r.json?.error || ""), JSON.stringify(r.json));
const fresh2 = (await session("c1", "222222")).json.token;
ok("★ 같은 코드 재저장 뒤 새로 받은 출입증 200", (await roster(fresh2)).status === 200);
ok("목록의 issuedAt 은 날짜(YYYY-MM-DD)만 — 화면 표시 유지", /^\d{4}-\d{2}-\d{2}$/.test(r = (await req("GET", "/api/instructor-codes", { tok: insts.sample.adm })).json?.codes?.find((x) => x.classId === "c1")?.issuedAt || ""), JSON.stringify(r));
{
  /* 같은 밀리초에 두 번 저장돼도 세대가 갈린다(직전 값 +1ms) */
  const at1 = insts.sample.db._raw.prepare("SELECT issued_at FROM instructor_codes WHERE class_id = 'c1'").get().issued_at;
  const future = new Date(Date.now() + 9 * 3600e3 + 5000).toISOString().replace("Z", "+09:00");
  insts.sample.db._raw.prepare("UPDATE instructor_codes SET issued_at = ? WHERE class_id = 'c1'").run(future);
  await adminPut({ classId: "c1", code: "222222" });
  const at2 = insts.sample.db._raw.prepare("SELECT issued_at FROM instructor_codes WHERE class_id = 'c1'").get().issued_at;
  ok("issued_at 은 밀리초 KST 시각이고 저장마다 커진다", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+09:00$/.test(at1) && at2 > future, `${at1} → ${at2}`);
}
r = await adminPut({ classId: "c1" });
ok("임의 재발급(코드 미지정)도 이전 출입증 401", r.status === 200 && r.json.code !== "222222" && (await roster(fresh2)).status === 401);
const randomCode = r.json.code;
ok("다른 수업 출입증은 영향 없음", await (async () => {
  await adminPut({ classId: "c2", code: "333333" });
  const p2 = (await session("c2", "333333")).json.token;
  await adminPut({ classId: "c1", code: "444444" });
  return (await roster(p2, "c2")).status === 200;
})());

// ── 3 ─────────────────────────────────────────────────────────────────────
section("3. 기관 suspended → 401 · active 로 되돌리면 200");
const pass3 = (await session("c1", "444444")).json.token;
ok("중지 전 200", (await roster(pass3)).status === 200);
r = await setInstitutionStatus(env, "pm@dev.example.org", insts.sample.domain, "suspended");
ok("setInstitutionStatus suspended", r.ok);
r = await roster(pass3);
ok("★ 중지 즉시 401(같은 isolate 30초 캐시를 비웠다)", r.status === 401, JSON.stringify(r.json));
ok("문구 — 기관 중지 안내", /중지/.test(r.json?.error || ""), r.json?.error);
ok("중지 중 출결 저장도 401", (await save(pass3)).status === 401);
await setInstitutionStatus(env, "pm@dev.example.org", insts.sample.domain, "pending");
ok("pending 도 401", (await roster(pass3)).status === 401);
await setInstitutionStatus(env, "pm@dev.example.org", insts.sample.domain, "active");
r = await roster(pass3);
ok("★ active 로 되돌리면 200", r.status === 200, JSON.stringify(r.json));
ok("다른 기관(demo)은 무관", env.CONTROL._raw.prepare("SELECT status FROM institutions WHERE id = ?").get(insts.demo.id).status === "active");

// ── 4 ─────────────────────────────────────────────────────────────────────
section("4. IP 고정 이행 전 컨트롤 DB 에서도 상태 검사");
{
  const oldSql = read("../../sql/schema-control.sql").replace(/,\s*-- ★ 2026-10-14 — 기관별 접속 IP 고정[\s\S]*?ip_lock_changed_by\s+TEXT NULL\n\);/, "\n);");
  ok("시험 전제 — 옛 스키마에 ip_lock 칸 없음", !/^\s*ip_lock\s+INTEGER/m.test(oldSql));
  const S2 = await setup();
  const ctl2 = makeD1(oldSql);
  const cols = "id, domain, slug, name, status, registered_by, named_by, created_at, updated_at, row_version, entra_tenant_id, text_size, app_ratio, data_mode, pc_install_id, pc_mode_changed_at";
  for (const row of S2.env.CONTROL._raw.prepare(`SELECT ${cols} FROM institutions`).all()) {
    ctl2._raw.prepare(`INSERT INTO institutions (${cols}) VALUES (${cols.split(",").map(() => "?").join(",")})`).run(...Object.values(row));
  }
  for (const t of ["institution_admins", "institution_slugs", "sync_keys"]) {
    for (const row of S2.env.CONTROL._raw.prepare(`SELECT * FROM ${t}`).all()) {
      const k = Object.keys(row);
      ctl2._raw.prepare(`INSERT INTO ${t} (${k.join(",")}) VALUES (${k.map(() => "?").join(",")})`).run(...Object.values(row));
    }
  }
  const env2 = { ...S2.env, CONTROL: ctl2 };
  await S2.seed("sample", { classes: [{ id: "c1", name: "수업1" }] });
  S2.insts.sample.db._raw.prepare("INSERT INTO instructor_codes (class_id, code) VALUES ('c1', '555555')").run();
  const p = await issueClassPass(env2, { instId: S2.insts.sample.id, slug: "sample", classId: "c1", className: "수업1", tch: "강사", by: "", code: "555555" });
  r = await roster(p, "c1", env2, S2.app);
  ok("이행 전 — 활성 기관 출입증 200", r.status === 200, JSON.stringify(r.json));
  r = await setInstitutionStatus(env2, "pm@dev.example.org", S2.insts.sample.domain, "suspended");
  ok("이행 전 DB 에서 상태 변경", r.ok, JSON.stringify(r));
  r = await roster(p, "c1", env2, S2.app);
  ok("★ 이행 전 DB 에서도 중지 → 401", r.status === 401, JSON.stringify(r.json));
  await setInstitutionStatus(env2, "pm@dev.example.org", S2.insts.sample.domain, "active");
  ok("이행 전 — 되돌리면 200", (await roster(p, "c1", env2, S2.app)).status === 200);
  /* 다른 isolate 처럼(캐시 비우기 없이) 직접 고쳐도 status 를 읽는다 — 캐시 TTL(30초) 이후 반영 */
  const { ipLockRowForInst } = await import("../src/control.js");
  const row = await ipLockRowForInst(env2, S2.insts.sample.id, { nowMs: Date.now() + 60_000 });
  ok("이행 전 ipLockRowForInst 가 status 를 담은 행을 준다(ip 칸 없음)", row && row.status === "active" && row.ip_lock === undefined, JSON.stringify(row));
}

// ── 5 ─────────────────────────────────────────────────────────────────────
section("5. 코드 exp 가 지나면 401");
{
  const tomorrow = kst(1);
  await adminPut({ classId: "c1", code: "666666", exp: tomorrow });
  const p = (await session("c1", "666666")).json.token;
  ok("유효기간 안 200", (await roster(p)).status === 200);
  insts.sample.db._raw.prepare("UPDATE instructor_codes SET exp = ? WHERE class_id = 'c1'").run(kst(-1));
  r = await roster(p);
  ok("★ exp 지난 코드의 출입증 401", r.status === 401, JSON.stringify(r.json));
  ok("문구 — 유효기간", /유효기간/.test(r.json?.error || ""), r.json?.error);
  insts.sample.db._raw.prepare("UPDATE instructor_codes SET exp = ? WHERE class_id = 'c1'").run(kst(0));
  ok("exp 가 오늘이면 아직 200", (await roster(p)).status === 200);
}

// ── 6 ─────────────────────────────────────────────────────────────────────
section("6. 출입증에 원문 코드가 없다");
{
  await adminPut({ classId: "c1", code: "777777" });
  const tok = (await session("c1", "777777")).json.token;
  const body = Buffer.from(tok.split(".")[1], "base64url").toString("utf8");
  const pl = decodeJwt(tok);
  ok("★ JWT 본문에 '777777' 이 없다", !body.includes("777777"), body);
  ok("ch 는 16자 16진수", /^[0-9a-f]{16}$/.test(pl.ch || ""), String(pl.ch));
  const plainSha = crypto.createHash("sha256").update("c1:777777").digest("hex").slice(0, 16);
  ok("ch 는 그냥 SHA-256 이 아니다(비밀 없이 대조표로 역산 불가)", pl.ch !== plainSha);
  const at = insts.sample.db._raw.prepare("SELECT issued_at FROM instructor_codes WHERE class_id = 'c1'").get().issued_at;
  const hmac = crypto.createHmac("sha256", env.SESSION_JWT_SECRET).update(`c1:777777:${at}`).digest("hex").slice(0, 16);
  ok("ch = HMAC-SHA256(SESSION_JWT_SECRET, classId:code:issued_at) 앞 16자", pl.ch === hmac, at);
  let threw = false;
  try { await issueClassPass(env, { instId: insts.sample.id, slug: "sample", classId: "c1", className: "x", tch: "", by: "" }); } catch { threw = true; }
  ok("코드 없이 출입증을 만들지 않는다(던짐)", threw);
}

// ── 7 ─────────────────────────────────────────────────────────────────────
section("7. 옛 출입증(ch 없음) 401 · 컨트롤 장애 503 유지");
{
  const key = new TextEncoder().encode(env.SESSION_JWT_SECRET);
  const legacy = await new SignJWT({ inst: insts.sample.id, sl: "sample", cls: "수업1", tch: "강사", date: kst(0), by: "" })
    .setProtectedHeader({ alg: "HS256" }).setIssuer("todaysconnection/class").setSubject("c1")
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 3600).sign(key);
  r = await roster(legacy);
  ok("★ ch 없는 옛 출입증 401", r.status === 401 && /코드를 다시 입력/.test(r.json?.error || ""), JSON.stringify(r.json));

  const p = (await session("c1", "777777")).json.token;
  const { forgetIpPolicy } = await import("./impl.mjs");   /* W16: JS 캐시 + Rust __tc_test_forget_ip_policy */
  await forgetIpPolicy(env, insts.sample.id);
  const orig = env.CONTROL.prepare;
  env.CONTROL.prepare = (sql) => { if (/FROM institutions WHERE id = \?1/.test(sql)) throw new Error("D1_ERROR: down"); return orig(sql); };
  r = await roster(p);
  env.CONTROL.prepare = orig;
  ok("★ 컨트롤 DB 장애 → 503 CONTROL_DOWN(기존 동작 유지)", r.status === 503, JSON.stringify(r.json));

  /* 기관 D1 읽기 수 — 출입증 요청마다 instructor_codes 를 캐시 없이 1번 읽는다 */
  let n = 0; const raw = insts.sample.db; const op = raw.prepare;
  raw.prepare = (sql) => { if (/FROM instructor_codes WHERE class_id/.test(sql)) n++; return op.call(raw, sql); };
  await roster(p); await roster(p);
  raw.prepare = op;
  ok("코드 행은 캐시하지 않는다(요청 2번 → 조회 2번)", n === 2, String(n));
}

// ── 8 ─────────────────────────────────────────────────────────────────────
section("8. 캐시가 따뜻한 isolate 에서도 기관 중지·재활성 즉시 반영");
{
  await adminPut({ classId: "c1", code: "888888" });
  const p = (await session("c1", "888888")).json.token;
  ok("중지 전 200(IP 정책 캐시를 데운다)", (await roster(p)).status === 200);
  /* 다른 isolate 에서 중지한 것처럼 — forgetIpPolicy 없이 컨트롤 DB 만 고친다 */
  env.CONTROL._raw.prepare("UPDATE institutions SET status = 'suspended' WHERE id = ?").run(insts.sample.id);
  r = await roster(p);
  ok("★ 캐시가 따뜻해도 중지 직후 첫 요청 401", r.status === 401 && /중지/.test(r.json?.error || ""), JSON.stringify(r.json));
  env.CONTROL._raw.prepare("UPDATE institutions SET status = 'active' WHERE id = ?").run(insts.sample.id);
  r = await roster(p);
  ok("★ 재활성 직후 첫 요청 200", r.status === 200, JSON.stringify(r.json));
  const orig = env.CONTROL.prepare;
  env.CONTROL.prepare = (sql) => { if (/FROM institutions WHERE id = \?1/.test(sql)) throw new Error("D1_ERROR: down"); return orig(sql); };
  r = await roster(p);
  env.CONTROL.prepare = orig;
  ok("★ 캐시가 따뜻해도 컨트롤 장애 → 503 CONTROL_DOWN", r.status === 503, JSON.stringify(r.json));
  let n = 0; const o2 = env.CONTROL.prepare;
  env.CONTROL.prepare = (sql) => { if (/FROM institutions WHERE id = \?1/.test(sql)) n++; return o2(sql); };
  await roster(p); await roster(p);
  env.CONTROL.prepare = o2;
  ok("컨트롤 D1 기관 행 읽기 — 요청당 1회(요청 2번 → 2번)", n === 2, String(n));
}

// ── 9 ─────────────────────────────────────────────────────────────────────
section("9. issued_at 이 날짜만인 옛 행 — 옛 형식 ch(배포 순간 기존 출입증 유지)");
{
  insts.sample.db._raw.prepare("UPDATE instructor_codes SET code = '999000', issued_at = ? WHERE class_id = 'c1'").run(kst(0));
  const key = new TextEncoder().encode(env.SESSION_JWT_SECRET);
  const oldCh = crypto.createHmac("sha256", env.SESSION_JWT_SECRET).update("c1:999000").digest("hex").slice(0, 16);
  const prePatch = await new SignJWT({ inst: insts.sample.id, sl: "sample", cls: "수업1", tch: "강사", date: kst(0), by: "", ch: oldCh })
    .setProtectedHeader({ alg: "HS256" }).setIssuer("todaysconnection/class").setSubject("c1")
    .setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + 3600).sign(key);
  ok("★ 패치 전에 발급된 출입증(옛 ch) — 날짜만인 행이면 200", (await roster(prePatch)).status === 200);
  const viaNew = (await session("c1", "999000")).json.token;
  ok("새 판이 옛 행으로 발급한 출입증도 옛 형식 ch", decodeJwt(viaNew).ch === oldCh);
  await adminPut({ classId: "c1", code: "999000" });
  ok("★ 같은 코드로 다시 저장하면 옛 출입증도 401", (await roster(prePatch)).status === 401 && (await roster(viaNew)).status === 401);
}

void randomCode;
done("class-pass-revoke");
