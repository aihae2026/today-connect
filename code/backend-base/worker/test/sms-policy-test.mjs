/*
 * 문자 발송 규칙 · 직원 메일 · 자동발송 최종 확인 — 계약 테스트 (2026-09-09).
 *
 * 이 파일이 지키는 것 (설계서 reports/20260909-문자알림-재배치-설계.md):
 *   1. GET/PUT /api/sms/policy · /api/sms/templates — 범위·권한·허용 외 키 거부
 *   2. GET /api/export/sms-policy — 동기화 키로만 열리고, 한글 키 계약을 지킨다
 *   3. POST /api/sms/send-auto 방어 — auto_on 꺼짐 403 · 금지시간 403 · 상한 · 필수항목
 *   4. ★ 발송 직전 최종 확인 — 정정·삭제·결석계·개입·지연 미달·중복을 **보내기 전에** 뺀다
 *   5. 직원 알림(웹 푸시) — 회차당 1번 · 명단 바뀌면 한 번 더 · **본문을 싣지 않는다** ·
 *      VAPID 서명이 진짜로 검증된다 · 실패해도 출결은 저장 · 죽은 구독(410)은 지워진다
 *
 * ★ SENS·푸시 서버를 실제로 부르지 않는다. globalThis.fetch 를 갈아 끼워
 *   "무엇이 나갔는지" 를 붙잡는다 — 이 시험의 핵심은 **무엇을 보내지 않는가** 이므로
 *   호출 자체가 없었다는 사실을 확인할 수 있어야 한다.
 *
 * 실행: cd backend-base/worker && node test/sms-policy-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { registerAttendanceRoutes } from "../src/attendance.js";
import { registerPolicyRoutes, readPolicy } from "../src/policy.js";
import { dbFor } from "../src/db.js";
import { registerSmsRoutes } from "../src/sms.js";
import { registerPushRoutes } from "../src/push.js";
import { inQuietHours } from "../src/sms.js";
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

const kst = (offsetDays = 0) =>
  new Date(Date.now() + 9 * 60 * 60 * 1000 + offsetDays * 86400000).toISOString().slice(0, 10);
const roundNoOf = (isoDate) => {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Math.floor((Date.UTC(y, m - 1, d) - Date.UTC(2026, 0, 1)) / 86400000 / 7) + 1;
};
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
  /* 32바이트 base64url — 자격 봉인 열쇠 */
  SENS_KEK: "dGVzdC1rZWstMzJieXRlcy0wMTIzNDU2Nzg5YWJjZGU",
};

/* ★ VAPID 키쌍을 시험 때마다 새로 만든다 — 붙박이 키를 저장소에 넣지 않기 위해서이고,
   겸해서 "우리가 만든 키쌍이 그대로 통한다"(등록할 곳이 없다)는 사실 자체를 시험한다. */
const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const vapidJwk = await crypto.subtle.exportKey("jwk", vapid.privateKey);
env.VAPID_PUBLIC_KEY = b64u(await crypto.subtle.exportKey("raw", vapid.publicKey));
env.VAPID_PRIVATE_JWK = JSON.stringify({ kty: "EC", crv: "P-256", d: vapidJwk.d, x: vapidJwk.x, y: vapidJwk.y });
env.VAPID_SUBJECT = "https://today.example.or.kr";

await registerInstitution(env, "pm@sample-center.example.org", "sample-test.or.kr", "yh");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });

const INST_ID = 1;
const SYNC_KEY = "tcsync_" + "t".repeat(43);
await saveSyncKey(env, INST_ID, await sha256hex(SYNC_KEY), "adm@sample-test.or.kr");

/* SENS 자격 — 실제로 나가지 않지만 loadConf 를 통과해야 send-auto 가 SENS 호출까지 간다. */
/* ★ sealSecret 은 문자열이 아니라 { ok, sealed } 를 준다 — 객체를 그대로 넣으면
   "[object Object]" 가 저장되고 복호가 "형식이 v1 이 아님" 으로 죽는다. */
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
const ROUND = roundNoOf(TODAY);
raw.exec(`
  INSERT INTO classes (id, name, day, time, cap, mgr) VALUES ('c1', '노래교실', '금', '10:00', 20, '김담당');
  INSERT INTO members (member_no, name) VALUES ('M001', '가나다');
  INSERT INTO members (member_no, name) VALUES ('M002', '라마바');
  INSERT INTO members (member_no, name) VALUES ('M003', '사아자');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (1, 'c1', 'M001', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (2, 'c1', 'M002', 'active');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES (3, 'c1', 'M003', 'active');
`);

const partialApp = new Hono();
registerAttendanceRoutes(partialApp);
registerPolicyRoutes(partialApp);
registerSmsRoutes(partialApp);
registerPushRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */

const admToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });
const usrToken = await issueSessionToken(env, { email: "tch@sample-test.or.kr", name: "강사", provider: "test" });

/* 가짜 푸시 서버 주소. 실제 FCM/애플로 나가지 않게 fetch 를 갈아 끼워 둔다. */
const EP = (n) => `https://push.example.test/send/${n}`;

const call = async (method, url, body, token = admToken) => {
  const res = await app.request(url, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env);
  let json = null;
  try { json = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, json };
};

/* ── 바깥으로 나가는 호출을 붙잡는다 ────────────────────────────────────────
   이 시험의 핵심 명제는 "보내지 않는다" 이므로, 나간 요청이 0건이라는 것을 셀 수 있어야 한다. */
const outbound = [];
let nextResponse = () => new Response(JSON.stringify({ requestId: "req-1", statusName: "success" }), { status: 202 });
globalThis.fetch = async (url, init) => {
  /* 푸시는 본문이 없다(payload-less) — JSON.parse 하지 말고 헤더를 붙잡는다.
     이 시험의 핵심 하나가 "본문이 정말 비어 있는가" 이므로 body 를 그대로 들고 있는다. */
  outbound.push({
    url: String(url),
    headers: Object.fromEntries(Object.entries(init?.headers || {})),
    rawBody: init?.body ?? null,
    body: (() => { try { return init?.body ? JSON.parse(init.body) : null; } catch { return null; } })(),
  });
  return nextResponse();
};
const resetOut = () => { outbound.length = 0; };
const smsCalls = () => outbound.filter((o) => o.url.includes("sens.apigw"));
const pushCalls = () => outbound.filter((o) => o.url.includes("push.example.test"));

/* 출결 저장 헬퍼.
   ★ 직원 메일 훅은 **응답을 기다리지 않고** 도는 것이 사양이라(waitUntil), 시험은 그 뒤에
     따라붙어야 한다. 그런데 훅 안에는 DB 조회 3회 + SHA-256 + fetch 가 있어 `setTimeout(0)`
     한 번으로는 끝나지 않는다 — 처음엔 그렇게 썼고, 단독 실행에서만 통과하고 전체 묶음에서
     실패하는 **재현 안 되는 시험**이 됐다. 매크로태스크를 넉넉히 돌려 확정적으로 만든다.
     (여기서 도는 것은 전부 메모리 shim 과 갈아 끼운 fetch 라 실제 대기가 없다.) */
const settle = async (ticks = 25) => {
  for (let i = 0; i < ticks; i++) await new Promise((res) => setTimeout(res, 0));
};
const saveAtt = async (rows, token = admToken) => {
  const r = await call("PUT", "/api/attendance", { classId: "c1", roundNo: ROUND, sessionDate: TODAY, rows }, token);
  await settle();
  return r;
};

// ═══════════════════════════════════════════════════════════════════════════
section("1. 발송 규칙 — 읽기·쓰기·권한");

{
  const r = await call("GET", "/api/sms/policy");
  ok("관리자가 규칙을 읽는다", r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
  ok("기본 지연이 90분이다 (출석체크 후 1시간 30분)", r.json?.policy?.delay_min === 90, String(r.json?.policy?.delay_min));
  ok("기본 발송금지가 21~8시다", r.json?.policy?.quiet_from === 21 && r.json?.policy?.quiet_to === 8);
  ok("자동발송은 기본 꺼짐이다", r.json?.policy?.auto_on === 0);
  ok("직원 알림도 기본 꺼짐이다", r.json?.policy?.staff_push_on === 0);
}
{
  const r = await call("GET", "/api/sms/policy", undefined, usrToken);
  ok("관리자가 아니면 규칙을 못 읽는다", r.status === 403 || r.status === 401, String(r.status));
}
{
  const r = await call("PUT", "/api/sms/policy", { delay_min: 59 });
  ok("지연 59분은 거부된다(하한 60)", r.status === 400, JSON.stringify(r.json));
}
{
  const r = await call("PUT", "/api/sms/policy", { delay_min: 1441 });
  ok("지연 1441분은 거부된다(상한 1440)", r.status === 400);
}
{
  const r = await call("PUT", "/api/sms/policy", { quiet_from: 24 });
  ok("금지 시각 24는 거부된다(0~23)", r.status === 400);
}
{
  const r = await call("PUT", "/api/sms/policy", { daily_max: 501 });
  ok("하루 상한 501은 거부된다", r.status === 400);
}
{
  const r = await call("PUT", "/api/sms/policy", { tpl_absence: "짧다" });
  ok("문구 5자 미만은 거부된다", r.status === 400);
}
{
  const r = await call("PUT", "/api/sms/policy", { memo: "몰래" });
  ok("허용하지 않은 키는 400 이다(조용히 버리지 않는다)", r.status === 400, JSON.stringify(r.json));
}
{
  const r = await call("PUT", "/api/sms/policy", { delay_min: "90" });
  ok("숫자 문자열 \"90\" 은 받는다(화면 input 이 문자열을 보낸다)", r.status === 200, JSON.stringify(r.json));
}
{
  const r = await call("PUT", "/api/sms/policy", { delay_min: "90분" });
  ok("\"90분\" 처럼 섞인 값은 거부된다(조용히 90으로 읽지 않는다)", r.status === 400);
}
{
  /* ★ 기기가 0대여도 켜는 것 자체는 막지 않는다 — 등록은 사람이 자기 폰에서 눌러야
     생기는 것이라 저장 시점에 강제할 수 없다. 화면이 "기기 0대" 를 빨갛게 말해 준다. */
  const r = await call("PUT", "/api/sms/policy", { staff_push_on: true });
  ok("직원 알림 스위치를 켤 수 있다", r.status === 200 && r.json?.policy?.staff_push_on === 1, JSON.stringify(r.json));
  await call("PUT", "/api/sms/policy", { staff_push_on: false });
}
{
  const r = await call("PUT", "/api/sms/policy", { staff_mail_to: "a@b.or.kr" });
  ok("없어진 메일 항목은 400 이다(조용히 무시하지 않는다)", r.status === 400, JSON.stringify(r.json));
}

section("2. 문구 템플릿");
{
  const r = await call("PUT", "/api/sms/templates", { templates: [
    { name: "휴강 안내", body: "{수업} 수업이 이번 주 휴강입니다. 다음 주에 뵙겠습니다." },
    { name: "장소 변경", body: "{수업} 수업 장소가 변경되었습니다. 안내데스크에서 확인해 주세요." },
  ] });
  ok("템플릿 2건을 저장한다", r.status === 200 && r.json?.templates?.length === 2, JSON.stringify(r.json));
}
{
  const r = await call("GET", "/api/sms/templates");
  ok("저장한 템플릿을 다시 읽는다", r.json?.templates?.length === 2);
}
{
  const r = await call("PUT", "/api/sms/templates", { templates: [{ name: "", body: "내용은 충분히 깁니다." }] });
  ok("이름 빈 템플릿은 거부된다", r.status === 400);
}
{
  const r = await call("PUT", "/api/sms/templates", { templates: [{ name: "x", body: "짧다" }] });
  ok("문구 5자 미만 템플릿은 거부된다", r.status === 400);
}
{
  const r = await call("GET", "/api/sms/templates");
  ok("거부된 저장이 기존 목록을 지우지 않았다", r.json?.templates?.length === 2, JSON.stringify(r.json));
}

section("3. 담당자 PC 가 규칙을 받아 간다 (동기화 키)");
{
  await call("PUT", "/api/sms/policy", { delay_min: 90, quiet_from: 21, quiet_to: 8, daily_max: 50 });
  const res = await app.request("/api/export/sms-policy", {
    headers: { Authorization: "Bearer " + SYNC_KEY },
  }, env);
  const j = await res.json();
  ok("동기화 키로 규칙을 받는다", res.status === 200 && j.ok === true, JSON.stringify(j));
  ok("한글 키 계약을 지킨다(자동발송·발송금지시간·기본문구)",
     !!j.정책?.자동발송 && !!j.정책?.발송금지시간 && typeof j.정책?.기본문구 === "string", JSON.stringify(j.정책));
  ok("지연분 90이 그대로 내려간다", j.정책?.자동발송?.지연분 === 90);
  ok("템플릿 목록은 내려보내지 않는다", j.정책?.템플릿 === undefined && j.templates === undefined);
  ok("직원 메일 설정도 내려보내지 않는다", JSON.stringify(j).includes("staff_mail") === false);
}
{
  const res = await app.request("/api/export/sms-policy", {
    headers: { Authorization: "Bearer " + admToken },
  }, env);
  ok("관리자 토큰으로는 export 규칙을 못 받는다", res.status === 401, String(res.status));
}
{
  const res = await app.request("/api/sms/policy", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + SYNC_KEY },
    body: JSON.stringify({ delay_min: 60 }),
  }, env);
  ok("동기화 키로는 규칙을 바꿀 수 없다", res.status === 401 || res.status === 403, String(res.status));
}

// ═══════════════════════════════════════════════════════════════════════════
section("4. 자동발송 방어 — send-auto");

const sendAuto = async (messages, key = SYNC_KEY) => {
  resetOut();
  const res = await app.request("/api/sms/send-auto", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ messages }),
  }, env);
  let json = null;
  try { json = await res.json(); } catch { /* */ }
  return { status: res.status, json };
};
/* 문구는 기관 자동발송 틀(sms_policy.tpl_absence)을 채운 것이어야 한다(2026-10-29 R2). */
const AUTO_TEXT = "회원 님, 오늘 노래교실 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.";
const msg = (memberNo) => ({ to: "01012345678", content: AUTO_TEXT, 회원번호: memberNo, 수업ID: "c1", 날짜: TODAY });

{
  const r = await sendAuto([msg("M001")]);
  ok("자동발송이 꺼져 있으면 403 이다", r.status === 403, JSON.stringify(r.json));
  ok("  → SENS 를 부르지 않았다", smsCalls().length === 0);
}
await call("PUT", "/api/sms/policy", { auto_on: true });
/* ★ 발송금지시간을 **지금이 아닌 창**으로 옮긴다(2026-09-11 수정).
   기본값이 21~8시라, 이 시험을 밤에 돌리면 아래 400·200 단정들이 전부 403
   "지금은 발송금지시간입니다" 로 떨어졌다 — 코드가 깨진 것이 아니라 시계 때문이다.
   그런 실패는 아침에 재현되지 않아 아무도 원인을 못 찾는다. 그래서 현재 시각에서
   두 시간 뒤부터 세 시간 뒤까지로 좁혀 **지금은 절대 포함되지 않게** 한다.
   (발송금지 자체를 검사하는 절은 아래에 따로 있다 — 거기서는 창을 지금으로 옮긴다.) */
{
  const h = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }));
  await call("PUT", "/api/sms/policy", { quiet_from: (h + 2) % 24, quiet_to: (h + 3) % 24 });
}
{
  const r = await sendAuto([msg("M001")], "tcsync_" + "x".repeat(43));
  ok("남의(없는) 동기화 키는 401 이다", r.status === 401);
}
{
  const r = await sendAuto([{ to: "01012345678", content: "문구입니다." }]);
  ok("회원번호·수업ID·날짜가 없으면 400 이다", r.status === 400, JSON.stringify(r.json));
  ok("  → SENS 를 부르지 않았다", smsCalls().length === 0);
}
{
  const r = await sendAuto(Array.from({ length: 101 }, () => msg("M001")));
  ok("한 번에 101건은 400 이다", r.status === 400);
}
{
  /* 금지시간 — 지금 시각을 통째로 덮는 구간(0~23)으로 만들면 어느 시각에 돌려도 걸린다.
     ★ 이 시험이 시각에 따라 흔들리면 아무도 재현하지 못한다. */
  await call("PUT", "/api/sms/policy", { quiet_from: 0, quiet_to: 23 });
  const r = await sendAuto([msg("M001")]);
  const now = new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false });
  if (Number(now) === 23) { ok("(23시라 이 시험은 건너뜀)", true); }
  else {
    ok("발송금지시간이면 403 이다", r.status === 403, JSON.stringify(r.json));
    ok("  → SENS 를 부르지 않았다", smsCalls().length === 0);
  }
  const restoreHour = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false }));
  await call("PUT", "/api/sms/policy", { quiet_from: (restoreHour + 2) % 24, quiet_to: (restoreHour + 3) % 24 });
}
ok("inQuietHours 가 auto.mjs 와 같은 식이다 (21~8)",
   inQuietHours(21, 8, 21) && inQuietHours(21, 8, 0) && inQuietHours(21, 8, 7)
   && !inQuietHours(21, 8, 8) && !inQuietHours(21, 8, 20));

// ═══════════════════════════════════════════════════════════════════════════
section("5. ★ 발송 직전 결석 이력 최종 확인");

/* 결석 3명을 저장하고, recorded_at 을 두 시간 전으로 당겨 지연(90분)을 넘긴다. */
await saveAtt([
  { memberNo: "M001", status: "결석" },
  { memberNo: "M002", status: "결석" },
  { memberNo: "M003", status: "결석" },
]);
const twoHoursAgo = new Date(Date.now() - 2 * 3600e3).toISOString();
raw.exec(`UPDATE attendance SET recorded_at = '${twoHoursAgo}'`);

{
  const r = await sendAuto([msg("M001")]);
  ok("지금도 결석인 사람에게는 나간다", r.status === 200 && r.json?.보낸수 === 1, JSON.stringify(r.json));
  ok("  → SENS 를 한 번 불렀다", smsCalls().length === 1);
}
{
  const r = await sendAuto([msg("M001")]);
  ok("★ 이미 보낸 사람은 다시 안 나간다(서버가 센다)", r.json?.보낸수 === 0, JSON.stringify(r.json));
  ok("  → 사유가 응답에 담긴다", /이미 자동 발송/.test(JSON.stringify(r.json?.제외)));
  ok("  → SENS 를 부르지 않았다", smsCalls().length === 0);
}
{
  /* ★ 정정 — 출결 행 자체를 지운다(C2). 델타로는 알 수 없는 변화다. */
  raw.exec("DELETE FROM attendance WHERE enrollment_id = 2");
  const r = await sendAuto([msg("M002")]);
  ok("★ 기록이 지워진 사람은 빠진다(정정 · 델타로는 못 잡는 변화)", r.json?.보낸수 === 0, JSON.stringify(r.json));
  ok("  → 사유가 '지금은 결석이 아닙니다' 다", /지금은 결석이 아닙니다/.test(JSON.stringify(r.json?.제외)));
  ok("  → SENS 를 부르지 않았다", smsCalls().length === 0);
}
{
  /* ★ 출석으로 정정 */
  raw.exec(`INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at)
            VALUES (2, ${ROUND}, '${TODAY}', '출석', '${twoHoursAgo}')`);
  const r = await sendAuto([msg("M002")]);
  ok("★ 출석으로 정정된 사람은 빠진다", r.json?.보낸수 === 0 && smsCalls().length === 0, JSON.stringify(r.json));
}
{
  /* ★ 결석계 */
  raw.exec(`INSERT INTO absence_notices (class_id, member_no, session_date) VALUES ('c1', 'M003', '${TODAY}')`);
  const r = await sendAuto([msg("M003")]);
  ok("★ 결석계를 낸 사람은 빠진다", r.json?.보낸수 === 0, JSON.stringify(r.json));
  ok("  → 사유가 '결석계' 다", /결석계/.test(JSON.stringify(r.json?.제외)));
  raw.exec("DELETE FROM absence_notices");
}
{
  /* ★ 살아 있는 개입 */
  raw.exec(`INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by, recorded_at, updated_at)
            VALUES ('c1', 'M003', '${TODAY}', '연락함', 'adm@sample-test.or.kr', '${twoHoursAgo}', '${twoHoursAgo}')`);
  const r = await sendAuto([msg("M003")]);
  ok("★ 담당자가 이미 조치한 사람은 빠진다", r.json?.보낸수 === 0, JSON.stringify(r.json));
  ok("  → 사유가 '이미 조치' 다", /이미 조치/.test(JSON.stringify(r.json?.제외)));
}
{
  /* ★ 취소된 개입은 제외 사유가 아니다 */
  raw.exec(`UPDATE absence_interventions SET deleted_at = '${twoHoursAgo}'`);
  const r = await sendAuto([msg("M003")]);
  ok("★ 취소된 개입은 제외 사유가 아니다", r.json?.보낸수 === 1, JSON.stringify(r.json));
  raw.exec("DELETE FROM absence_interventions; DELETE FROM auto_sent_log WHERE member_no = 'M003';");
}
{
  /* ★ 지연 미달 — 방금 저장된 것으로 되돌린다 */
  raw.exec(`UPDATE attendance SET recorded_at = '${new Date().toISOString()}' WHERE enrollment_id = 3`);
  const r = await sendAuto([msg("M003")]);
  ok("★ 출석체크 후 90분이 안 지났으면 빠진다", r.json?.보낸수 === 0, JSON.stringify(r.json));
  ok("  → 사유에 '90분' 이 있다", /90분/.test(JSON.stringify(r.json?.제외)));
  ok("  → SENS 를 부르지 않았다", smsCalls().length === 0);
}
{
  /* ★ 전원이 빠지면 SENS 를 아예 부르지 않는다 */
  const r = await sendAuto([msg("M001"), msg("M002"), msg("M003")]);
  ok("★ 전원이 빠지면 SENS 호출이 0회다", smsCalls().length === 0, JSON.stringify(r.json));
  ok("  → 그래도 ok:true 다(보낼 사람이 없는 것은 실패가 아니다)", r.status === 200 && r.json?.ok === true);
  ok("  → 뺀 사유를 건별로 돌려준다", (r.json?.제외 || []).length === 3, JSON.stringify(r.json?.제외));
}
{
  /* 하루 상한 — DB 값으로 센다 */
  raw.exec(`UPDATE attendance SET recorded_at = '${twoHoursAgo}'`);
  raw.exec("DELETE FROM auto_sent_log");
  await call("PUT", "/api/sms/policy", { daily_max: 1 });
  const r = await sendAuto([msg("M001"), msg("M003")]);
  ok("하루 상한을 서버가 건다(1건만 나간다)", r.json?.보낸수 === 1, JSON.stringify(r.json));
  ok("  → 넘친 건의 사유가 '상한' 이다", /상한/.test(JSON.stringify(r.json?.제외)));
  await call("PUT", "/api/sms/policy", { daily_max: 50 });
  raw.exec("DELETE FROM auto_sent_log");
}

// ═══════════════════════════════════════════════════════════════════════════
section("6. 직원 즉시 알림 — 웹 푸시");

/* 서버가 fetch 로 실제로 보낸 VAPID 헤더를 **우리가 다시 검증한다.**
   ★ 이 검사가 이 절의 핵심이다. 서명이 틀려도 시험용 fetch 는 201 을 돌려주므로,
     "보냈다" 만 세면 401 로 아무것도 안 가는 배포를 그대로 통과시킨다. */
async function verifyVapid(callObj) {
  const auth = callObj.headers?.Authorization || callObj.headers?.authorization || "";
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(auth);
  if (!m) return { ok: false, why: "Authorization 형식이 vapid t=…, k=… 가 아니다: " + auth.slice(0, 40) };
  const [jwt, k] = [m[1].trim(), m[2].trim()];
  if (k !== env.VAPID_PUBLIC_KEY) return { ok: false, why: "k 가 우리 공개키가 아니다" };
  const [h, p, sig] = jwt.split(".");
  if (!h || !p || !sig) return { ok: false, why: "JWT 가 세 토막이 아니다" };

  const fromB64u = (v) => Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const head = JSON.parse(fromB64u(h).toString("utf8"));
  const claims = JSON.parse(fromB64u(p).toString("utf8"));
  if (head.alg !== "ES256") return { ok: false, why: "alg 가 ES256 이 아니다: " + head.alg };
  if (claims.aud !== "https://push.example.test") return { ok: false, why: "aud 가 endpoint 의 오리진이 아니다: " + claims.aud };
  if (claims.sub !== env.VAPID_SUBJECT) return { ok: false, why: "sub 가 없다/다르다" };
  const 남은시간 = claims.exp - Math.floor(Date.now() / 1000);
  if (!(남은시간 > 0 && 남은시간 <= 24 * 3600)) return { ok: false, why: "exp 가 24시간을 넘거나 이미 지났다" };

  /* ★ raw(r||s) 64바이트여야 한다. node:crypto 의 DER 서명을 그대로 쓰면 여기서 걸린다. */
  const sigBuf = fromB64u(sig);
  if (sigBuf.length !== 64) return { ok: false, why: `서명이 raw 64바이트가 아니다(${sigBuf.length}) — DER 로 서명했을 수 있다` };
  const good = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" }, vapid.publicKey, sigBuf,
    new TextEncoder().encode(`${h}.${p}`),
  );
  return good ? { ok: true } : { ok: false, why: "서명 검증 실패" };
}

/* 구독 등록 — 이 절의 모든 시험이 이 위에서 돈다. */
{
  const r = await call("POST", "/api/push/subscribe", { endpoint: EP(1), label: "사무실 PC" });
  ok("관리자가 기기를 등록한다", r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
}
{
  const r = await call("POST", "/api/push/subscribe", { endpoint: EP(2) }, usrToken);
  ok("관리자가 아니면 등록할 수 없다", r.status === 401 || r.status === 403);
}
{
  const r = await call("POST", "/api/push/subscribe", { endpoint: "http://push.example.test/x" });
  ok("https 아닌 구독 주소는 400", r.status === 400, JSON.stringify(r.json));
}
{
  /* ★ 기기 암호키를 보내면 400 이다 — 받지 않는다는 것이 설계다(본문 없는 푸시). */
  const r = await call("POST", "/api/push/subscribe", { endpoint: EP(3), keys: { p256dh: "x", auth: "y" } });
  ok("★ 기기 암호키(p256dh·auth)는 아예 받지 않는다", r.status === 400, JSON.stringify(r.json));
}
{
  const r = await call("GET", "/api/push/config");
  ok("공개키를 화면에 내려준다", !!r.json?.publicKey && r.json.publicKey === env.VAPID_PUBLIC_KEY);
  ok("서버 준비 상태를 알려준다", r.json?.ready === true);
  ok("등록된 기기 수를 센다", r.json?.total === 1, JSON.stringify(r.json));
  ok("내 기기 목록에 라벨이 보인다", r.json?.mine?.[0]?.label === "사무실 PC", JSON.stringify(r.json?.mine));
  ok("★ 응답에 구독 주소(endpoint)를 담지 않는다", !JSON.stringify(r.json).includes("push.example.test"));
}

{
  /* 알림이 꺼져 있으면 결석이 저장돼도 아무 데도 안 간다. */
  raw.exec("DELETE FROM staff_notified");
  resetOut();
  await saveAtt([{ memberNo: "M001", status: "결석" }]);
  ok("직원 알림이 꺼져 있으면 안 울린다", pushCalls().length === 0);
}

await call("PUT", "/api/sms/policy", { staff_push_on: true });

{
  raw.exec("DELETE FROM staff_notified");
  resetOut();
  await saveAtt([
    { memberNo: "M001", status: "결석" },
    { memberNo: "M002", status: "결석" },
    { memberNo: "M003", status: "출석" },
  ]);
  ok("결석 2명이어도 알림은 1번이다(기기 1대)", pushCalls().length === 1, String(pushCalls().length));
  const c0 = pushCalls()[0];
  ok("★ 본문을 싣지 않는다 (payload-less)", c0?.rawBody === null || c0?.rawBody === undefined, JSON.stringify(c0?.rawBody));
  ok("★ Content-Length 가 0 이다", String(c0?.headers?.["Content-Length"]) === "0", JSON.stringify(c0?.headers));
  ok("TTL 헤더를 붙인다", Number(c0?.headers?.TTL) > 0);
  ok("★ 나간 요청 어디에도 참여자 정보가 없다",
     !/M001|M002|M003|가나다|라마바|사아자|노래교실|결석/.test(JSON.stringify(c0)), JSON.stringify(c0).slice(0, 200));
  const v = await verifyVapid(c0);
  ok("★ VAPID 서명이 실제로 검증된다 (우리가 만든 키쌍 그대로)", v.ok, v.why);
}
{
  resetOut();
  await saveAtt([
    { memberNo: "M001", status: "결석" },
    { memberNo: "M002", status: "결석" },
    { memberNo: "M003", status: "출석" },
  ]);
  ok("같은 명단으로 다시 저장하면 안 울린다", pushCalls().length === 0);
}
{
  resetOut();
  await saveAtt([
    { memberNo: "M001", status: "결석" },
    { memberNo: "M002", status: "출석" },
    { memberNo: "M003", status: "출석" },
  ]);
  ok("명단이 바뀌면 한 번 더 울린다(정정)", pushCalls().length === 1);
}
{
  /* 결석계를 낸 분만 남으면 알릴 결석이 없다. */
  raw.exec("DELETE FROM staff_notified");
  raw.exec(`INSERT INTO absence_notices (class_id, member_no, session_date) VALUES ('c1', 'M001', '${TODAY}')`);
  resetOut();
  await saveAtt([
    { memberNo: "M001", status: "결석" },
    { memberNo: "M002", status: "출석" },
    { memberNo: "M003", status: "출석" },
  ]);
  ok("결석계를 낸 분만 결석이면 안 울린다", pushCalls().length === 0);
  raw.exec("DELETE FROM absence_notices");
}
{
  /* ★ 푸시가 죽어도 출결 저장은 성공해야 한다. */
  raw.exec("DELETE FROM staff_notified");
  nextResponse = () => new Response("서버 오류", { status: 500 });
  resetOut();
  const r = await saveAtt([
    { memberNo: "M001", status: "결석" },
    { memberNo: "M002", status: "결석" },
    { memberNo: "M003", status: "결석" },
  ]);
  ok("★ 알림이 실패해도 출결 저장은 성공한다", r.status === 200 && r.json?.ok === true, JSON.stringify(r.json));
  const left = raw.prepare("SELECT count(*) AS n FROM push_subscriptions").all()[0].n;
  ok("  → 500 은 일시 실패라 구독을 지우지 않는다", left === 1, String(left));
  nextResponse = () => new Response("", { status: 201 });
}
{
  /* ★ 410 은 그 구독이 사라진 것이다 — 지워야 죽은 주소가 영원히 쌓이지 않는다. */
  raw.exec("DELETE FROM staff_notified");
  nextResponse = () => new Response("", { status: 410 });
  resetOut();
  await saveAtt([
    { memberNo: "M001", status: "결석" },
    { memberNo: "M002", status: "결석" },
    { memberNo: "M003", status: "출석" },
  ]);
  const left = raw.prepare("SELECT count(*) AS n FROM push_subscriptions").all()[0].n;
  ok("★ 410(사라진 구독)은 표에서 지운다", left === 0, String(left));
  nextResponse = () => new Response("", { status: 201 });
}
{
  /* 기기가 하나도 없으면 알림 자체를 시도하지 않는다(빈 fetch 를 날리지 않는다). */
  raw.exec("DELETE FROM staff_notified");
  resetOut();
  await saveAtt([{ memberNo: "M003", status: "결석" }]);
  ok("등록된 기기가 없으면 아무것도 보내지 않는다", pushCalls().length === 0);
}
{
  await call("POST", "/api/push/subscribe", { endpoint: EP(9), label: "휴대폰" });
  resetOut();
  const r = await call("POST", "/api/push/test", { endpoint: EP(9) });
  ok("시험 알림이 나간다", r.status === 200 && pushCalls().length === 1, JSON.stringify(r.json));
  const v = await verifyVapid(pushCalls()[0]);
  ok("  → 시험 알림도 같은 서명 규칙을 지킨다", v.ok, v.why);
}
{
  nextResponse = () => new Response("", { status: 410 });
  const r = await call("POST", "/api/push/test", { endpoint: EP(9) });
  ok("시험 알림이 410 이면 사람이 읽는 말로 알린다", r.status === 410 && /다시 눌러/.test(String(r.json?.error)), JSON.stringify(r.json));
  const left = raw.prepare("SELECT count(*) AS n FROM push_subscriptions").all()[0].n;
  ok("  → 그 구독도 지워진다", left === 0);
  nextResponse = () => new Response("", { status: 201 });
}
{
  await call("POST", "/api/push/subscribe", { endpoint: EP(20) });
  const r = await call("POST", "/api/push/unsubscribe", { endpoint: EP(20) });
  const left = raw.prepare("SELECT count(*) AS n FROM push_subscriptions").all()[0].n;
  ok("기기 알림 끄기가 표에서 지운다", r.status === 200 && left === 0);
}

section("7. 서명 열쇠가 없을 때");
{
  const noKey = { ...env, VAPID_PRIVATE_JWK: undefined };
  const res = await app.request("/api/push/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + admToken },
    body: JSON.stringify({ endpoint: EP(1) }),
  }, noKey);
  const j = await res.json();
  ok("열쇠가 없으면 사람이 읽는 말로 500", res.status === 500 && /VAPID_PRIVATE_JWK|열쇠/.test(String(j.error)), JSON.stringify(j));
}

section("8. (W16 통합) 규칙 행이 없을 때의 기본값 — JS 원본 readPolicy 가 기준");
/* 변이 검사(문자 발송 금지 21→22)에서 Rust 판의 기본값 표가 바뀌어도 잡히지 않았다 — 스키마가 id=1 행을
   DB 기본값으로 넣어 두므로 코드의 기본값을 쓰는 길(행 없음·표 조회 실패)을 아무 시험도 지나지 않았다.
   행을 지운 뒤 응답을 JS 원본 readPolicy(같은 DB)와 견준다. 앞 절의 단언은 바꾸지 않았다. */
{
  raw.exec("DELETE FROM sms_policy");
  const r = await call("GET", "/api/sms/policy");
  const want = await readPolicy(dbFor(env, { instId: INST_ID, slug: "yh" }).db);
  const keys = ["auto_on", "delay_min", "quiet_from", "quiet_to", "daily_max", "tpl_absence", "staff_push_on"];
  ok("행이 없어도 200 · 기본 규칙(발송금지 21~8시 등)이 JS 원본과 같다",
    r.status === 200 && want.quiet_from === 21 && want.quiet_to === 8 && keys.every((k) => r.json?.policy?.[k] === want[k]),
    JSON.stringify({ got: r.json?.policy, want }));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
