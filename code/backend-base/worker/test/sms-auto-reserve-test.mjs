/**
 * POST /api/sms/send-auto — 예약 후 발송 시험 (외부 보안검토 [1-3], 2026-10-29)
 *
 *   1. 같은 결석 건 50개 → 1건 발송 · 1건 집계
 *   2. 한도 1 · 동시 요청 2개(Promise.all) → 합계 1건 발송
 *   3. SENS 시간 초과(·5xx) → 예약 유지 · 한도에 포함 · 재요청은 "이미 발송" 으로 제외
 *   4. SENS 4xx → 예약 삭제 · 다시 시도하면 나간다
 *   5. 예약 기록 실패 → 보내지 않는다(503)
 *
 * ★ SENS 를 실제로 부르지 않는다. globalThis.fetch 를 갈아 끼운다.
 */
/* ★ 2026-10-29 D7 — 바깥 호출 차단을 **맨 앞**에 둔다. 예전에는 아래 registerInstitution 이 가짜 fetch 를
   끼우기 전에 돌아 login.microsoftonline.com 으로 실제 요청을 냈다. 이 시험은 외부 요청 0 이어야 한다. */
const externalCalls = [];
globalThis.fetch = async (url) => {
  externalCalls.push(String(url?.url || url));
  if (String(url).startsWith("https://login.microsoftonline.com/")) return new Response("{}", { status: 404 });
  throw new Error("시험 중 외부 호출 차단: " + url);
};
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { registerPolicyRoutes } from "../src/policy.js";
import { registerSmsRoutes } from "../src/sms.js";
import { registerInstitution, setupInstitution, saveSyncKey, saveSmsConf } from "../src/control.js";
import { issueSessionToken } from "../src/auth.js";
import { sealSecret } from "../src/secretbox.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const sha256hex = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

// ── 환경 ────────────────────────────────────────────────────────────────────
const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_YH: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "sample-center.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
  SENS_KEK: "dGVzdC1rZWstMzJieXRlcy0wMTIzNDU2Nzg5YWJjZGU",
};
await registerInstitution(env, "pm@sample-center.example.org", "sample-test.or.kr", "yh");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });
const INST_ID = 1;
const SYNC_KEY = "tcsync_" + "r".repeat(43);
await saveSyncKey(env, INST_ID, await sha256hex(SYNC_KEY), "adm@sample-test.or.kr");
const seal = async (plain, field) => {
  const r = await sealSecret(env, plain, INST_ID, field);
  if (!r.ok) throw new Error("봉인 실패: " + r.error);
  return r.sealed;
};
await saveSmsConf(env, INST_ID, {
  serviceId: "ncp:sms:kr:000000000:test",
  accessKeySealed: await seal("ACCESSKEY0000", "access_key"),
  secretKeySealed: await seal("SECRETKEY0000", "secret_key"),
  fromNumber: "0212345678",
  updatedBy: "adm@sample-test.or.kr",
});

const raw = env.DB_YH._raw;
const TODAY = kst();
const longAgo = new Date(Date.now() - 3 * 3600e3).toISOString();
raw.exec(`INSERT INTO classes (id, name, day, time, cap, mgr) VALUES ('c1', '노래교실', '금', '10:00', 20, '김담당');`);
for (let i = 1; i <= 4; i++) {
  raw.exec(`
    INSERT INTO members (member_no, name) VALUES ('M00${i}', '회원${i}');
    INSERT INTO enrollments (id, class_id, member_no, status) VALUES (${i}, 'c1', 'M00${i}', 'active');
    INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at)
      VALUES (${i}, 1, '${TODAY}', '결석', '${longAgo}');`);
}

const partialApp = new Hono();
registerPolicyRoutes(partialApp);
registerSmsRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
const admToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });
const setPolicy = async (body) => {
  const res = await app.request("/api/sms/policy", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + admToken },
    body: JSON.stringify(body),
  }, env);
  if (res.status !== 200) throw new Error("정책 저장 실패: " + (await res.text()));
};
{
  /* 발송금지시간을 지금이 아닌 창으로 둔다(시각에 따라 흔들리지 않게). */
  const h = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }));
  await setPolicy({ auto_on: true, delay_min: 90, daily_max: 50, quiet_from: (h + 2) % 24, quiet_to: (h + 3) % 24 });
}

// ── 가짜 SENS ───────────────────────────────────────────────────────────────
const sensCalls = [];
let mode = "ok";              // ok | timeout | 5xx | 4xx
let delayMs = 0;
const entraBlocked = externalCalls.filter((u) => u.startsWith("https://login.microsoftonline.com/")).length;
globalThis.fetch = async (url, init) => {
  if (!String(url).includes("sens.apigw")) { externalCalls.push(String(url)); throw new Error("예상 밖 외부 호출: " + url); }
  sensCalls.push(JSON.parse(init.body));
  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  if (mode === "timeout") {
    const e = new Error("The operation was aborted due to timeout");
    e.name = "TimeoutError";
    throw e;
  }
  if (mode === "5xx") return new Response(JSON.stringify({ error: "gateway" }), { status: 503 });
  if (mode === "4xx") return new Response(JSON.stringify({ error: { errorCode: "200", message: "Authentication Failed" } }), { status: 401 });
  return new Response(JSON.stringify({ requestId: "req-" + sensCalls.length, statusName: "success" }), { status: 202 });
};
const sentMessages = () => sensCalls.reduce((n, b) => n + (b.messages?.length || 0), 0);
const reset = () => { sensCalls.length = 0; mode = "ok"; delayMs = 0; raw.exec("DELETE FROM auto_sent_log"); };
const logCount = () => raw.prepare("SELECT count(*) AS n FROM auto_sent_log").all()[0].n;

const sendAuto = async (messages) => {
  const res = await app.request("/api/sms/send-auto", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + SYNC_KEY },
    body: JSON.stringify({ messages }),
  }, env);
  let json = null;
  try { json = await res.json(); } catch { /* */ }
  return { status: res.status, json };
};
/* 문구는 기관 자동발송 틀(sms_policy.tpl_absence)을 채운 것이어야 한다(2026-10-29 R2). */
const AUTO_TEXT = "회원 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.";
const msg = (memberNo) => ({ to: "01012345678", content: AUTO_TEXT, 회원번호: memberNo, 수업ID: "c1", 날짜: TODAY });
const reasons = (r) => JSON.stringify(r.json?.제외 || []);

// ═══════════════════════════════════════════════════════════════════════════
section("1. 같은 결석 건 50개");
{
  reset();
  const r = await sendAuto(Array.from({ length: 50 }, () => msg("M001")));
  ok("200 · 보낸수 1", r.status === 200 && r.json?.보낸수 === 1, JSON.stringify(r.json).slice(0, 200));
  ok("  → SENS 호출 1회 · 문자 1건", sensCalls.length === 1 && sentMessages() === 1, `${sensCalls.length}회 ${sentMessages()}건`);
  ok("  → auto_sent_log 1건", logCount() === 1, String(logCount()));
  const dups = (r.json?.제외 || []).filter((x) => x.사유 === "요청 안 중복");
  ok("  → 49건이 '요청 안 중복' 으로 제외", dups.length === 49, String(dups.length));
}

// ═══════════════════════════════════════════════════════════════════════════
section("2. 한도 1 · 동시 요청 2개");
{
  reset();
  await setPolicy({ daily_max: 1 });
  delayMs = 20;   // 첫 요청이 SENS 에서 기다리는 동안 둘째가 세기·예약을 시도하게 한다
  const [a, b] = await Promise.all([sendAuto([msg("M001")]), sendAuto([msg("M002")])]);
  const total = (a.json?.보낸수 || 0) + (b.json?.보낸수 || 0);
  ok("합계 보낸수 1", total === 1, JSON.stringify([a.json, b.json]));
  ok("  → 실제 문자 1건", sentMessages() === 1, String(sentMessages()));
  ok("  → auto_sent_log 1건", logCount() === 1, String(logCount()));
  ok("  → 진 쪽 사유가 '상한'", /상한/.test(reasons(a) + reasons(b)));
}
{
  /* 같은 건을 동시에 두 번 — PRIMARY KEY 로 한쪽만 예약된다. */
  reset();
  await setPolicy({ daily_max: 50 });
  delayMs = 20;
  const rs = await Promise.all([sendAuto([msg("M003")]), sendAuto([msg("M003")]), sendAuto([msg("M003")])]);
  const total = rs.reduce((n, r) => n + (r.json?.보낸수 || 0), 0);
  ok("같은 건 동시 3요청 → 합계 1건", total === 1 && sentMessages() === 1, JSON.stringify(rs.map((r) => r.json)));
}
{
  /* 한도 2 · 동시 3요청(서로 다른 사람) → 2건 */
  reset();
  await setPolicy({ daily_max: 2 });
  delayMs = 20;
  const rs = await Promise.all([sendAuto([msg("M001")]), sendAuto([msg("M002")]), sendAuto([msg("M003")])]);
  const total = rs.reduce((n, r) => n + (r.json?.보낸수 || 0), 0);
  ok("한도 2 · 동시 3요청 → 합계 2건", total === 2 && sentMessages() === 2 && logCount() === 2, `${total}/${sentMessages()}/${logCount()}`);
}
{
  /* 한 요청 안에서도 한도를 넘지 않는다 */
  reset();
  await setPolicy({ daily_max: 2 });
  const r = await sendAuto([msg("M001"), msg("M002"), msg("M003"), msg("M004")]);
  ok("한도 2 · 한 요청 4건 → 2건", r.json?.보낸수 === 2 && sentMessages() === 2 && logCount() === 2, JSON.stringify(r.json));
  await setPolicy({ daily_max: 50 });
}

// ═══════════════════════════════════════════════════════════════════════════
section("3. SENS 시간 초과 · 5xx — 발송 확인 불가");
for (const m of ["timeout", "5xx"]) {
  reset();
  mode = m;
  const r = await sendAuto([msg("M001")]);
  ok(`[${m}] 502 · 발송확인불가 1 · 실패수 0`, r.status === 502 && r.json?.발송확인불가 === 1 && r.json?.실패수 === 0, JSON.stringify(r.json));
  ok(`[${m}]   → 예약이 남는다`, logCount() === 1);
  mode = "ok";
  sensCalls.length = 0;
  const again = await sendAuto([msg("M001")]);
  ok(`[${m}]   → 다시 요청하면 '이미 자동 발송' 으로 제외`, again.json?.보낸수 === 0 && /이미 자동 발송/.test(reasons(again)), JSON.stringify(again.json));
  ok(`[${m}]   → SENS 를 다시 부르지 않았다`, sensCalls.length === 0);
}
{
  /* 불명확 건은 한도에 들어간다 */
  reset();
  await setPolicy({ daily_max: 1 });
  mode = "timeout";
  await sendAuto([msg("M001")]);
  mode = "ok";
  sensCalls.length = 0;
  const r = await sendAuto([msg("M002")]);
  ok("불명확 건이 한도 1 을 차지한다 → 다음 건은 '상한'", r.json?.보낸수 === 0 && /상한/.test(reasons(r)) && sensCalls.length === 0, JSON.stringify(r.json));
  await setPolicy({ daily_max: 50 });
}

// ═══════════════════════════════════════════════════════════════════════════
section("4. SENS 4xx — 확실한 거절");
{
  reset();
  mode = "4xx";
  const r = await sendAuto([msg("M001"), msg("M002")]);
  ok("502 · 실패수 2 · 발송확인불가 0", r.status === 502 && r.json?.실패수 === 2 && r.json?.발송확인불가 === 0, JSON.stringify(r.json));
  ok("  → 예약이 지워졌다", logCount() === 0, String(logCount()));
  mode = "ok";
  sensCalls.length = 0;
  const again = await sendAuto([msg("M001"), msg("M002")]);
  ok("  → 다시 시도하면 나간다", again.status === 200 && again.json?.보낸수 === 2 && sentMessages() === 2, JSON.stringify(again.json));
  ok("  → 이번엔 기록이 2건", logCount() === 2);
}

// ═══════════════════════════════════════════════════════════════════════════
section("5. 예약 기록 실패 → 보내지 않는다");
{
  reset();
  const orig = env.DB_YH.batch;
  env.DB_YH.batch = async () => { throw new Error("D1_ERROR: boom"); };
  const r = await sendAuto([msg("M001")]);
  env.DB_YH.batch = orig;
  ok("503", r.status === 503, JSON.stringify(r.json));
  ok("  → SENS 를 부르지 않았다", sensCalls.length === 0);
}

section("6. 외부 요청 0 (D7)");
ok("SENS 가짜 외 실제 네트워크로 나간 요청 0 — Entra 조회는 차단 가짜가 받았다",
   externalCalls.length === entraBlocked && !externalCalls.some((u) => !u.startsWith("https://login.microsoftonline.com/")),
   JSON.stringify(externalCalls));
console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
