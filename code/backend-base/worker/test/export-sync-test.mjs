/*
 * 로컬 동기화 내보내기 — 커서 동률(S4) · 삭제 스냅숏(S2) 계약 테스트 (2026-10-13 신규)
 *
 *   S4. 같은 recorded_at 묶음이 페이지 경계에 걸려도 한 줄도 빠지지 않는다
 *       · 새 agent(?cursor=시각|id) — nextCursor 로 이어받으면 전부 받는다
 *       · 구 agent(?since=시각)     — next 로 이어받아도 전부 받는다(잘린 묶음을 떼어 다음에 준다)
 *       · 개입 내보내기도 같은 경로다
 *   S2. GET /api/export/attendance-keys — 창 안에 지금 살아 있는 (날짜, 수업명, 회원번호)
 *       · 지난 날짜에서 지운 출결은 목록에서 빠진다
 *       · 이름·전화가 한 글자도 없다 · 동기화 키로만 열린다
 *
 * 페이지 크기는 시험에서만 3 으로 줄인다(globalThis.__TC_EXPORT_MAX_ROWS__, 운영은 5000).
 * 실행: cd backend-base/worker && node test/export-sync-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";

globalThis.__TC_EXPORT_MAX_ROWS__ = 3;
const { registerExportRoutes } = await import("../src/export.js");
const { registerInstitution, setupInstitution, saveSyncKey } = await import("../src/control.js");
const { issueSessionToken } = await import("../src/auth.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);
const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);

const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DB_YH: makeD1(read("../../sql/schema-d1.sql")),
  DEV_EMAIL_DOMAIN: "dev.example.org",
  SESSION_JWT_SECRET: "테스트전용-세션서명비밀-32자이상이어야한다-0123456789",
};
await registerInstitution(env, "pm@dev.example.org", "sample-test.or.kr", "yh");
await setupInstitution(env, "adm@sample-test.or.kr", "sample-test.or.kr", { name: "샘플테스트복지관" });
const instRow = env.CONTROL._raw.prepare("SELECT id FROM institutions WHERE domain = ?").get("sample-test.or.kr");
const SYNC_KEY = "tcsync_" + crypto.randomBytes(24).toString("base64url");
await saveSyncKey(env, instRow.id, crypto.createHash("sha256").update(SYNC_KEY).digest("hex"), "adm@sample-test.or.kr");
const admToken = await issueSessionToken(env, { email: "adm@sample-test.or.kr", name: "관리자", provider: "test" });

const raw = env.DB_YH._raw;
raw.exec(`
  INSERT INTO classes (id, name, day, time, cap) VALUES ('c1', '노래교실', '금', '10:00', 20);
  INSERT INTO members (member_no, name) VALUES ('M001', '봉투1'),('M002', '봉투2'),('M003', '봉투3'),('M004', '봉투4'),('M005', '봉투5');
  INSERT INTO enrollments (id, class_id, member_no, status) VALUES
    (1,'c1','M001','active'),(2,'c1','M002','active'),(3,'c1','M003','active'),(4,'c1','M004','active'),(5,'c1','M005','active');
`);
/* 일괄 제출 한 번 = 한 batch = 같은 시각. T1 에 1줄, T2 에 4줄(페이지 3 을 넘는 같은 시각 묶음). */
const T1 = "2026-10-01T01:00:00.000Z", T2 = "2026-10-01T01:00:05.000Z";
const D = kst(-3);
const ins = raw.prepare("INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at) VALUES (?,?,?,?,?)");
ins.run(1, 40, D, "결석", T1);
for (const e of [2, 3, 4, 5]) ins.run(e, 40, D, "출석", T2);

const partialApp = new Hono();
registerExportRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
async function get(url, key = SYNC_KEY) {
  const res = await app.request(url, { headers: { Authorization: "Bearer " + key } }, env);
  let json = {}; try { json = await res.json(); } catch {}
  return { status: res.status, json };
}

/* agent 처럼 끝까지 이어받는다. mode: "cursor"(새) | "since"(구) */
async function drain(base, mode, since, startCursor) {
  const got = [];
  let q = startCursor ? `?cursor=${encodeURIComponent(startCursor)}` : since ? `?since=${encodeURIComponent(since)}` : "";
  for (let i = 0; i < 20; i++) {
    const r = await get(base + q);
    if (!r.json.ok) return { error: r.json.error, got };
    got.push(...r.json.rows);
    if (!r.json.truncated) return { got };
    if (mode === "cursor" && r.json.nextCursor) q = `?cursor=${encodeURIComponent(r.json.nextCursor)}`;
    else {
      if (!r.json.next || q === `?since=${encodeURIComponent(r.json.next)}`) return { got, stuck: true };
      q = `?since=${encodeURIComponent(r.json.next)}`;
    }
  }
  return { got, loop: true };
}

section("S4-1. 새 agent — cursor 로 이어받으면 같은 시각 묶음이 경계에 걸려도 전부 받는다");
{
  const r = await drain("/api/export/attendance", "cursor", "2026-09-30T00:00:00Z");
  const nos = r.got.map((x) => x.회원번호).sort();
  ok("★ 다섯 줄 전부 받았다", JSON.stringify(nos) === JSON.stringify(["M001", "M002", "M003", "M004", "M005"]), JSON.stringify(nos));
  ok("중복이 없다", new Set(nos).size === nos.length);
  const first = await get("/api/export/attendance?since=2026-09-30T00:00:00Z");
  ok("응답에 nextCursor 가 있다(시각|id)", /\|\d+$/.test(String(first.json.nextCursor)), String(first.json.nextCursor));
  ok("응답 행에 내부 id 가 새지 않는다(키 집합 그대로)", first.json.rows.every((x) => !("id" in x)),
    JSON.stringify(Object.keys(first.json.rows[0] || {})));
}

section("S4-1b. 첫 요청부터 cursor 로 — 시작 시각과 같은 시각의 줄도 id 로 이어 받는다");
{
  /* T1|0 에서 시작: T1 의 M001(id 1) 은 '같은 시각 · 더 큰 id' 로만 잡힌다. 동률 조건을 빼면 빠진다. */
  const r = await drain("/api/export/attendance", "cursor", null, `${T1}|0`);
  const nos = r.got.map((x) => x.회원번호).sort();
  ok("★ cursor 시작 drain 이 다섯 줄 전부(동률 조건이 산다)", JSON.stringify(nos) === JSON.stringify(["M001", "M002", "M003", "M004", "M005"]), JSON.stringify(nos));
  const r2 = await drain("/api/export/attendance", "cursor", null, `${T1}|1`);
  ok("★ cursor 의 id 는 배타적이다(T1|1 이면 M001 은 다시 안 온다)", r2.got.length === 4 && !r2.got.some((x) => x.회원번호 === "M001"), JSON.stringify(r2.got.map((x) => x.회원번호)));
}

section("S4-2. 구 agent — since/next 만 써도 빠짐없이 받는다");
{
  const r = await drain("/api/export/attendance", "since", "2026-09-30T00:00:00Z");
  const nos = r.got.map((x) => x.회원번호).sort();
  ok("★ since 모드도 다섯 줄 전부 받았다", new Set(nos).size === 5, JSON.stringify(nos) + JSON.stringify({ stuck: r.stuck }));
  const first = await get("/api/export/attendance?since=2026-09-30T00:00:00Z");
  ok("잘린 첫 페이지는 마지막 시각 묶음을 꼬리로 끝까지 채운다(5줄, next=T2)", first.json.rows.length === 5 && first.json.next === T2,
    JSON.stringify({ n: first.json.rows.length, next: first.json.next }));
  ok("next 는 여전히 ISO 시각이다(구 agent 가 since 로 되보낼 수 있다)", !Number.isNaN(Date.parse(first.json.next)));
}

section("S4-3. 형식 방어");
{
  ok("cursor 형식이 틀리면 400", (await get("/api/export/attendance?cursor=abc")).status === 400);
  ok("since 형식이 틀리면 400 (예전 그대로)", (await get("/api/export/attendance?since=어제")).status === 400);
  ok("cursor 가 있으면 since 보다 앞선다", (await get(`/api/export/attendance?since=2099-01-01T00:00:00Z&cursor=${encodeURIComponent(T1 + "|1")}`)).json.rows.length === 3);
}

section("S4-4. 개입 내보내기도 같은 커서 경로");
{
  const U = "2026-10-02T00:00:00.000Z";
  const iv = raw.prepare("INSERT INTO absence_interventions (class_id, member_no, session_date, action, recorded_by, updated_at) VALUES (?,?,?,?,?,?)");
  for (const m of ["M001", "M002", "M003", "M004"]) iv.run("c1", m, D, "통화", "adm@sample-test.or.kr", U);
  const r = await drain("/api/export/interventions", "cursor", "2026-09-30T00:00:00Z");
  ok("★ 같은 수정시각 4건이 페이지 3 을 넘어도 전부 온다(cursor)", r.got.length === 4, String(r.got.length));
  const ivStart = raw.prepare("SELECT min(id) AS m FROM absence_interventions").get().m;
  const rc = await drain("/api/export/interventions", "cursor", null, `${U}|${ivStart - 1}`);
  ok("★ 개입도 첫 요청부터 cursor(같은 수정시각에서 시작)로 4건 전부", rc.got.length === 4, String(rc.got.length));
  const s = await drain("/api/export/interventions", "since", "2026-09-30T00:00:00Z");
  ok("★ 구 agent(since)도 같은 시각 4건을 전부 받는다(꼬리 채우기)", s.got.length === 4 && !s.stuck,
    JSON.stringify({ n: s.got.length, stuck: s.stuck }));
}

section("S2-1. attendance-keys — 창 안의 살아 있는 키");
{
  const r = await get(`/api/export/attendance-keys?from=${kst(-10)}`);
  ok("200 · ok", r.status === 200 && r.json.ok === true, JSON.stringify(r.json).slice(0, 200));
  ok("키 다섯 개(날짜, 수업명, 회원번호, 수업ID)", r.json.keys.length === 5 && r.json.keys.every((k) => k.length === 4 && k[0] === D && k[1] === "노래교실" && k[3] === "c1"),
    JSON.stringify(r.json.keys));
  ok("지금 있는 수업명 목록을 함께 준다", JSON.stringify(r.json.classes) === JSON.stringify(["노래교실"]), JSON.stringify(r.json.classes));
  ok("★ 지금 있는 수업ID 목록을 함께 준다(판정 기준)", JSON.stringify(r.json.classIds) === JSON.stringify(["c1"]), JSON.stringify(r.json.classIds));
  ok("to 는 오늘(KST)", r.json.to === kst(0), r.json.to);
  ok("truncated:false", r.json.truncated === false);
  ok("★ 이름(봉투)·전화가 응답 어디에도 없다", !JSON.stringify(r.json).includes("봉투"), JSON.stringify(r.json));

  /* 지난 날짜(3일 전)의 결석을 관리자가 지운다 — attendance.js 의 하드 DELETE 와 같은 결과 */
  raw.exec("DELETE FROM attendance WHERE enrollment_id = 1");
  const r2 = await get(`/api/export/attendance-keys?from=${kst(-10)}`);
  ok("★ 지운 줄은 키 목록에서 빠진다(agent 가 이걸로 삭제를 안다)", !r2.json.keys.some((k) => k[2] === "M001") && r2.json.keys.length === 4,
    JSON.stringify(r2.json.keys));
  const r3 = await get(`/api/export/attendance-keys?from=${kst(-1)}`);
  ok("창 밖(from 이후만)은 주지 않는다", r3.json.keys.length === 0, JSON.stringify(r3.json.keys));
  const r4 = await get(`/api/export/attendance-keys`);
  ok("from 이 없으면 기본 60일 창", r4.json.ok && r4.json.from === kst(-60) && r4.json.keys.length === 4, JSON.stringify({ from: r4.json.from, n: r4.json.keys?.length }));
}

section("S2-2. 관문");
{
  ok("from 형식이 틀리면 400", (await get("/api/export/attendance-keys?from=10월")).status === 400);
  const res = await app.request("/api/export/attendance-keys", { headers: { Authorization: "Bearer " + admToken } }, env);
  ok("★ 로그인 토큰으로는 열리지 않는다(동기화 키 전용)", res.status === 401 || res.status === 403, String(res.status));
  ok("키가 틀리면 열리지 않는다", (await get("/api/export/attendance-keys", "tcsync_wrong")).status >= 400);
}

console.log(`\n${fail ? "✗" : "✓"} export-sync: ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
