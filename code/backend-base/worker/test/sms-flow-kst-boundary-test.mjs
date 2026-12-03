/**
 * 자동발송 하루 한도의 날짜 경계(KST 자정·UTC 자정) · 발송금지시간 경계 시험 — 2026-10-29 w9-smsflow
 *
 *   workerd 안의 시계는 바꿀 수 없어서, 이 시험만 Node 에서 Hono 앱 + node:sqlite D1 흉내(d1-shim)로
 *   돌리고 globalThis.Date 를 갈아 끼워 시계를 움직인다. 라우트·SQL 은 실제 src 그대로다.
 *   SENS 는 globalThis.fetch 를 가로챈 가짜다. 외부 호출 0.
 *
 *   ① KST 08:59(=UTC 전날 23:59) 1건 + KST 09:00(=UTC 당일 00:00) 1건 → 같은 KST 날짜로 집계(한도 2 소진)
 *   ② KST 23:59 에는 여전히 '상한'
 *   ③ KST 00:00:30(=UTC 아직 전날 15:00) → 새 날짜로 집계 · 한도 초기화 · 전날 결석 건은 NOT_TODAY
 *   ④ 자정을 걸친 확정 거절(23:59:59.5 시작 → SENS 응답 시 00:00:00.5) → 예약이 남지 않는다
 *   ⑤ 자정을 걸친 불명확 → 예약은 시작 날짜(전날)로 남고, 새 날짜 한도는 먹지 않는다
 *   ⑥ 발송금지시간 21~8 의 경계: 07:59 금지 · 08:00 허용 · 20:59 허용 · 21:00 금지
 *
 * 실행: cd backend-base/worker && node test/sms-flow-kst-boundary-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RealDate = globalThis.Date;
let fakeNow = RealDate.now();
class FakeDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(fakeNow); else super(...a); }
  static now() { return fakeNow; }
}
globalThis.Date = FakeDate;
const setKst = (iso) => { fakeNow = RealDate.parse(iso + "+09:00"); };

// SENS 가짜 + 그 밖 외부 호출 차단(registerInstitution 의 Entra 조회 포함)
const sensCalls = [];
let sensMode = "ok", sensAdvanceMs = 0;
globalThis.fetch = async (url, init) => {
  const u = String(url?.url || url);
  if (u.startsWith("https://login.microsoftonline.com/")) return new Response("{}", { status: 404 });
  if (!u.startsWith("https://sens.apigw.ntruss.com/")) throw new Error("예상 밖 외부 호출: " + u);
  sensCalls.push(JSON.parse(init.body));
  if (sensAdvanceMs) fakeNow += sensAdvanceMs;               // SENS 가 응답하는 사이 자정이 지나간다
  if (sensMode === "4xx") return new Response('{"error":"bad"}', { status: 400 });
  if (sensMode === "5xx") return new Response('{"error":"gw"}', { status: 503 });
  return new Response(JSON.stringify({ requestId: "req-" + sensCalls.length, statusName: "success" }), { status: 202 });
};

const { Hono } = await import("hono");
const { pickApp } = await import("./impl.mjs");
const { makeD1 } = await import("./d1-shim.mjs");
const { registerPolicyRoutes } = await import("../src/policy.js");
const { registerSmsRoutes, kstToday } = await import("../src/sms.js");
const { registerInstitution, setupInstitution, saveSyncKey, saveSmsConf } = await import("../src/control.js");
const { issueSessionToken } = await import("../src/auth.js");
const { sealSecret } = await import("../src/secretbox.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");
let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + String(detail).slice(0, 300) : "")); }
};
const sha256hex = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_YH: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "dev-only.example",
  SESSION_JWT_SECRET: "kst-boundary-test-only-0123456789abcdef0123456789",
  SENS_KEK: "dGVzdC1rZWstMzJieXRlcy0wMTIzNDU2Nzg5YWJjZGU",
};
setKst("2026-10-29T08:00:00");
await registerInstitution(env, "pm@dev-only.example", "a-test.or.kr", "yh");
await setupInstitution(env, "adm@a-test.or.kr", "a-test.or.kr", { name: "시험기관" });
const KEY = "tcsync_" + "k".repeat(43);
await saveSyncKey(env, 1, await sha256hex(KEY), "adm@a-test.or.kr");
const seal = async (p, f) => (await sealSecret(env, p, 1, f)).sealed;
await saveSmsConf(env, 1, { serviceId: "ncp:sms:kr:1:t", accessKeySealed: await seal("AK", "access_key"),
  secretKeySealed: await seal("SK", "secret_key"), fromNumber: "0212345678", updatedBy: "adm@a-test.or.kr" });

const raw = env.DB_YH._raw;
raw.exec(`INSERT INTO classes (id, name, day, time, cap, mgr) VALUES ('c1','노래교실','목','10:00',20,'담당');`);
for (let i = 1; i <= 8; i++) {
  raw.exec(`INSERT INTO members (member_no, name) VALUES ('M${i}','x');
            INSERT INTO enrollments (id, class_id, member_no) VALUES (${i},'c1','M${i}');
            INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at)
              VALUES (${i}, 1, '2026-10-29', '결석', '2026-10-28T20:00:00.000Z');`);   // KST 10-29 05:00 기록
}

const partialApp = new Hono();
registerPolicyRoutes(partialApp);
registerSmsRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
const setPolicy = async (body) => {
  const tok = await issueSessionToken(env, { email: "adm@a-test.or.kr", name: "관리자", provider: "test" });
  const r = await app.request("/api/sms/policy", { method: "PUT",
    headers: { "content-type": "application/json", authorization: "Bearer " + tok }, body: JSON.stringify(body) }, env);
  if (r.status !== 200) throw new Error("정책 저장 실패 " + (await r.text()));
};
/* 결석은 '보내는 그 KST 날짜' 의 결석으로 옮겨 둔다(서버는 당일 결석만 받는다 · 2026-10-29 R2).
   문구는 기본 자동발송 틀을 채운 것. sendOn 으로 결석일을 직접 줄 수도 있다. */
const TPL_TEXT = "회원 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.";
const sendOn = async (date, ...ms) => {
  for (const m of ms) {
    raw.prepare("UPDATE attendance SET session_date = ?, recorded_at = ? WHERE enrollment_id = ?")
      .run(date, new RealDate(fakeNow - 3 * 3600e3).toISOString(), Number(m.slice(1)));
  }
  const r = await app.request("/api/sms/send-auto", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
    body: JSON.stringify({ messages: ms.map((m) => ({ to: "01000000001", content: TPL_TEXT, 회원번호: m, 수업ID: "c1", 날짜: date })) }) }, env);
  return { status: r.status, json: await r.json() };
};
const send = (...ms) => sendOn(kstToday(), ...ms);
const rows = () => raw.prepare("SELECT member_no, sent_date FROM auto_sent_log ORDER BY member_no").all();
const why = (r) => JSON.stringify(r.json?.제외 || []);

await setPolicy({ auto_on: true, delay_min: 60, daily_max: 2, quiet_from: 0, quiet_to: 0 });

console.log("\n▌① KST 08:59(UTC 전날) · 09:00(UTC 당일)");
setKst("2026-10-29T08:59:30");
ok("kstToday() = 2026-10-29 (UTC 날짜는 10-28)", kstToday() === "2026-10-29" && new RealDate(fakeNow).toISOString().startsWith("2026-10-28"));
let r = await send("M1");
ok("M1 발송 · sent_date 2026-10-29", r.json.보낸수 === 1 && rows().find((x) => x.member_no === "M1")?.sent_date === "2026-10-29", JSON.stringify(rows()));
setKst("2026-10-29T09:00:30");
r = await send("M2");
ok("M2 발송 · 같은 KST 날짜", r.json.보낸수 === 1 && rows().find((x) => x.member_no === "M2")?.sent_date === "2026-10-29");
r = await send("M3");
ok("M3 → '상한'(UTC 로 셌다면 날짜가 갈려 나갔을 것)", r.json.보낸수 === 0 && /상한/.test(why(r)), JSON.stringify(r.json));

console.log("\n▌② KST 23:59");
setKst("2026-10-29T23:59:30");
r = await send("M3");
ok("여전히 '상한'", r.json.보낸수 === 0 && /상한/.test(why(r)));

console.log("\n▌③ KST 00:00:30 (UTC 는 아직 10-29 15:00)");
setKst("2026-10-30T00:00:30");
ok("kstToday() = 2026-10-30", kstToday() === "2026-10-30");
const before = sensCalls.length;
r = await send("M3");
ok("M3 발송 · sent_date 2026-10-30 · 한도 초기화", r.json.보낸수 === 1 && rows().find((x) => x.member_no === "M3")?.sent_date === "2026-10-30" && sensCalls.length === before + 1, JSON.stringify(rows()));
{
  raw.exec("UPDATE attendance SET session_date = '2026-10-29' WHERE enrollment_id = 8");
  const y = await app.request("/api/sms/send-auto", { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + KEY },
    body: JSON.stringify({ messages: [{ to: "01000000001", content: TPL_TEXT, 회원번호: "M8", 수업ID: "c1", 날짜: "2026-10-29" }] }) }, env);
  const yj = await y.json();
  ok("자정 지나 도착한 전날(10-29) 결석 건 → NOT_TODAY 로 제외(R2)", yj.보낸수 === 0 && yj.제외?.[0]?.코드 === "NOT_TODAY", JSON.stringify(yj));
}

console.log("\n▌④ 자정을 걸친 확정 거절");
setKst("2026-10-30T23:59:59.500");
sensMode = "4xx"; sensAdvanceMs = 1000;
r = await send("M4");
ok("502 · 실패수 1", r.status === 502 && r.json.실패수 === 1, JSON.stringify(r.json));
ok("  → M4 예약이 남지 않았다(시작 날짜로 지움)", !rows().some((x) => x.member_no === "M4"), JSON.stringify(rows()));

console.log("\n▌⑤ 자정을 걸친 불명확");
setKst("2026-10-31T23:59:59.500");
sensMode = "5xx";
r = await send("M5");
ok("502 · 발송확인불가 1", r.status === 502 && r.json.발송확인불가 === 1);
ok("  → 예약은 시작 날짜 2026-10-31 로 남는다", rows().find((x) => x.member_no === "M5")?.sent_date === "2026-10-31", JSON.stringify(rows()));
sensMode = "ok"; sensAdvanceMs = 0;
r = await send("M6", "M7");
ok("  → 11-01 한도 2 는 온전 — M6·M7 발송", r.json.보낸수 === 2, JSON.stringify(r.json));

console.log("\n▌⑥ 발송금지시간 21~8 경계");
await setPolicy({ auto_on: true, delay_min: 60, daily_max: 50, quiet_from: 21, quiet_to: 8 });
const probe = async (iso, expectBlocked) => {
  setKst(iso);
  raw.exec("DELETE FROM auto_sent_log WHERE member_no='M8'");
  const x = await send("M8");
  const blocked = x.status === 403;
  ok(`${iso.slice(11, 16)} KST → ${expectBlocked ? "금지(403)" : "허용"}`, blocked === expectBlocked, `${x.status} ${JSON.stringify(x.json)}`);
};
await probe("2026-11-02T07:59:30", true);
await probe("2026-11-02T08:00:30", false);
await probe("2026-11-02T20:59:30", false);
await probe("2026-11-02T21:00:30", true);

globalThis.Date = RealDate;
console.log(`\n══ sms-flow-kst-boundary: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
