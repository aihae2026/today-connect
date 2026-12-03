/**
 * 결석 안내 자동발송 끝-끝 시험용 판 (2026-10-29 · w9-smsflow).
 *
 *   실제 Worker 런타임(로컬 workerd · Miniflare)에 src/index.js 를 번들해 띄우고, 로컬 D1 두 벌
 *   (A기관 = DB_YH · B기관 = DB_DEMO)과 컨트롤 D1 을 붙인다. 바깥으로 나가는 fetch 는 전부
 *   outboundService 로 가로챈다 — SENS 는 가짜, 그 밖의 주소는 "예상 밖 외부 호출" 로 기록하고
 *   599 를 돌려준다(실제 네트워크로 나가지 않는다).
 *
 *   ★ 원격(Cloudflare)·운영 주소·실제 SENS 에 닿지 않는다. 자격은 전부 시험용 가짜 값이다.
 *   ★ Node 쪽에서 컨트롤 D1 을 채울 때 registerInstitution 이 login.microsoftonline.com 을 부르므로
 *     Node 의 globalThis.fetch 도 여기서 막아 둔다(404 로 답한다).
 *
 *   이 파일은 시험이 아니라 도구다 — sms-flow-e2e-test.mjs 와 agent/test/sms-auto-flow.test.mjs 가 쓴다.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { miniflareScript } from "./impl.mjs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { registerInstitution, setupInstitution, saveSyncKey, saveSmsConf } from "../src/control.js";
import { issueSessionToken, issueClassPass } from "../src/auth.js";
import { sealSecret } from "../src/secretbox.js";

const here = new URL(".", import.meta.url);
const file = (p) => new URL(p, here).pathname;

export const SECRETS = {
  SENS_KEK: "dGVzdC1rZWstMzJieXRlcy0wMTIzNDU2Nzg5YWJjZGU",
  NAME_KEK: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  SESSION_JWT_SECRET: "sms-flow-local-test-only-0123456789abcdef0123456789",
  DEV_EMAIL_DOMAIN: "dev-only.example",
  ENTRA_CLIENT_ID: "00000000-0000-0000-0000-000000000000",   // 시험용 가짜 — 미설정이면 낯선 토큰이 500 이 된다
};

/** KST 날짜(YYYY-MM-DD). d = 일 단위 이동. */
export const kst = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
export const kstHour = () => Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Seoul", hour: "2-digit", hour12: false })) % 24;

const sha256hex = async (s) => {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/** Node 쪽 바깥 호출 차단 — SENS·운영 주소로 새지 않게. */
export function blockNodeFetch() {
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url?.url || url);
    if (u.startsWith("https://login.microsoftonline.com/")) return new Response("{}", { status: 404 });
    if (/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u)) return orig(url, init);
    throw new Error("시험 중 예상 밖 외부 호출(Node): " + u);
  };
}

/**
 * 가짜 SENS. mode:
 *   ok | 4xx | 401 | 429 | 5xx | throw(네트워크 오류) | hang(응답 없음 → 워커 15초 시간초과)
 *   weird(200 + HTML) | nostatus(202 + statusName 없음)
 */
export function makeFakeSens() {
  const s = {
    mode: "ok", calls: [], unexpected: [], delayMs: 0,
    reset() { this.mode = "ok"; this.calls.length = 0; this.delayMs = 0; },
    messages() { return this.calls.reduce((n, c) => n + (c.body?.messages?.length || 0), 0); },
    toList() { return this.calls.flatMap((c) => (c.body?.messages || []).map((m) => m.to)); },
  };
  s.handler = async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "sens.apigw.ntruss.com") {
      s.unexpected.push(request.url);
      return new Response("blocked by test", { status: 599 });
    }
    let body = null;
    try { body = JSON.parse(await request.text()); } catch { /* GET 조회 등 */ }
    s.calls.push({ url: request.url, path: url.pathname, method: request.method, body,
                   accessKey: request.headers.get("x-ncp-iam-access-key") });
    if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
    switch (s.mode) {
      case "4xx": return Response.json({ error: { errorCode: "400", message: "Bad Request" } }, { status: 400 });
      case "401": return Response.json({ error: { errorCode: "200", message: "Authentication Failed" } }, { status: 401 });
      case "429": return Response.json({ error: "Too Many Requests" }, { status: 429 });
      case "5xx": return Response.json({ error: "gateway" }, { status: 503 });
      case "throw": throw new Error("ECONNRESET (시험용 네트워크 오류)");   // Miniflare 는 이것을 HTTP 500(본문=스택)으로 바꿔 워커에 준다
      case "hang": await new Promise((r) => setTimeout(r, 16500)); return Response.json({ requestId: "late", statusName: "success" }, { status: 202 });
      case "weird": return new Response("<html>proxy error</html>", { status: 200, headers: { "content-type": "text/html" } });
      case "nostatus": return Response.json({ requestId: "r-x" }, { status: 202 });
      default: return Response.json({ requestId: "req-" + s.calls.length, statusName: "success" }, { status: 202 });
    }
  };
  return s;
}

/**
 * 판을 깐다. 반환: { mf, url, sens, insts: {A, B}, env(Node 쪽 D1 핸들), close() }
 *   insts.X = { id, slug, domain, db(D1), syncKey, adminToken, serviceId, accessKey }
 */
export async function startFlow({ outDir } = {}) {
  blockNodeFetch();
  const dir = await fs.mkdtemp(path.join(outDir || os.tmpdir(), "tc-smsflow-"));
  const script = await miniflareScript("worker", dir, "api");   /* W16: TC_WORKER_IMPL 로 JS(esbuild 번들)·Rust(worker-build 산출물) 선택 */
  const sens = makeFakeSens();
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", port: 0,
    workers: [{
      name: "api", ...script,
      compatibilityDate: "2026-08-28",
      d1Databases: { DB_YH: "local-yh", DB_DEMO: "local-demo", CONTROL: "local-control" },
      bindings: { ...SECRETS },
      outboundService: sens.handler,
    }],
  }));
  const url = String(await mf.ready).replace(/\/$/, "");
  const DB_YH = await mf.getD1Database("DB_YH", "api");
  const DB_DEMO = await mf.getD1Database("DB_DEMO", "api");
  const CONTROL = await mf.getD1Database("CONTROL", "api");
  const schema = async (db, p) => {
    const sql = (await fs.readFile(file(p), "utf8")).replace(/--[^\n]*/g, "");
    for (const st of sql.split(";").map((x) => x.trim()).filter(Boolean)) await db.prepare(st).run();
  };
  await schema(CONTROL, "../../sql/schema-control.sql");
  await schema(DB_YH, "../../sql/schema-d1.sql");
  await schema(DB_DEMO, "../../sql/schema-d1.sql");

  const env = { DB_YH, DB_DEMO, CONTROL, ...SECRETS };
  const insts = {};
  for (const [label, slug, domain, db, id] of [["A", "yh", "a-test.or.kr", DB_YH, 1], ["B", "demo", "b-test.or.kr", DB_DEMO, 2]]) {
    const r1 = await registerInstitution(env, "pm@" + SECRETS.DEV_EMAIL_DOMAIN, domain, slug);
    if (!r1.ok) throw new Error("기관 등록 실패: " + r1.error);
    const r2 = await setupInstitution(env, "adm@" + domain, domain, { name: label + "기관" });
    if (!r2.ok) throw new Error("기관 설정 실패: " + r2.error);
    const syncKey = "tcsync_" + label.repeat(43);
    await saveSyncKey(env, id, await sha256hex(syncKey), "adm@" + domain);
    const seal = async (plain, field) => {
      const r = await sealSecret(env, plain, id, field);
      if (!r.ok) throw new Error("봉인 실패: " + r.error);
      return r.sealed;
    };
    const serviceId = `ncp:sms:kr:00000000${id}:inst${label}`;
    const accessKey = "ACCESSKEY-" + label;
    await saveSmsConf(env, id, {
      serviceId, accessKeySealed: await seal(accessKey, "access_key"),
      secretKeySealed: await seal("SECRET-" + label, "secret_key"),
      fromNumber: "021234567" + id, updatedBy: "adm@" + domain,
    });
    const adminToken = await issueSessionToken(env, { email: "adm@" + domain, name: "관리자" + label, provider: "test" });
    insts[label] = { id, slug, domain, db, syncKey, adminToken, serviceId, accessKey };
  }

  const close = async () => { await mf.dispose(); await fs.rm(dir, { recursive: true, force: true }); };
  return { mf, url, sens, insts, env, close, issueClassPass: (o) => issueClassPass(env, o) };
}

/** HTTP 요청(실제 소켓으로 workerd 에). */
export async function call(flow, pathName, { method = "GET", token, body, headers = {} } = {}) {
  const res = await fetch(flow.url + pathName, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}),
               ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  const text = await res.text();
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

/** 정책 저장(관리자 화면이 쓰는 그 라우트). quiet 미지정이면 발송금지시간 없음(시작=끝). */
export async function setPolicy(flow, label, patch) {
  const r = await call(flow, "/api/sms/policy", { method: "PUT", token: flow.insts[label].adminToken,
    body: { quiet_from: 0, quiet_to: 0, ...patch } });
  if (r.status !== 200) throw new Error("정책 저장 실패: " + JSON.stringify(r.json));
  return r.json.policy;
}

/** 수업·회원·출결을 넣는다. 결석 기록 시각은 기본 3시간 전(지연 90분을 넘긴 상태). */
export async function seedClass(flow, label, { classId = "c1", className = "노래교실" } = {}) {
  await flow.insts[label].db.prepare(
    "INSERT OR IGNORE INTO classes (id, name, day, time, cap, mgr) VALUES (?1, ?2, '금', '10:00', 40, '담당')")
    .bind(classId, className).run();
}
let enrollSeq = 0;
export async function seedAbsent(flow, label, memberNo, { classId = "c1", date = kst(0), status = "결석",
                                                        recordedAgoMin = 180, round = 1 } = {}) {
  const db = flow.insts[label].db;
  await seedClass(flow, label, { classId });
  await db.prepare("INSERT OR IGNORE INTO members (member_no, name) VALUES (?1, ?2)").bind(memberNo, "가명" + memberNo).run();
  let e = await db.prepare("SELECT id FROM enrollments WHERE class_id = ?1 AND member_no = ?2").bind(classId, memberNo).first();
  if (!e) {
    const id = ++enrollSeq + (label === "B" ? 10000 : 0);
    await db.prepare("INSERT INTO enrollments (id, class_id, member_no) VALUES (?1, ?2, ?3)").bind(id, classId, memberNo).run();
    e = { id };
  }
  const at = new Date(Date.now() - recordedAgoMin * 60e3).toISOString();
  await db.prepare(
    `INSERT INTO attendance (enrollment_id, round_no, session_date, status, recorded_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT(enrollment_id, round_no, session_date) DO UPDATE SET session_date = excluded.session_date,
       status = excluded.status, recorded_at = excluded.recorded_at`)
    .bind(e.id, round, date, status, at).run();
}

export async function logRows(flow, label) {
  return (await flow.insts[label].db.prepare("SELECT * FROM auto_sent_log ORDER BY sent_at").all()).results || [];
}
export async function clearLog(flow, label) {
  await flow.insts[label].db.prepare("DELETE FROM auto_sent_log").run();
}

/** 기본 자동발송 틀(schema-d1.sql 의 sms_policy 기본 행)을 채운 문구 — PC 가 실제로 만드는 모양. */
export const DEFAULT_TPL = "{이름} 님, 오늘 {수업} 수업에 안 오셨네요. 별일 없으신지 연락 부탁드립니다.";
export const fillTpl = (tpl, { 이름 = "홍길동", 수업 = "노래교실", 기관 = "시험기관" } = {}) =>
  tpl.replaceAll("{기관}", 기관).replaceAll("{이름}", 이름).replaceAll("{수업}", 수업);
export const autoMsg = (memberNo, o = {}) => ({
  to: "01000000" + String(memberNo).replace(/\D/g, "").padStart(3, "0").slice(-3),
  content: fillTpl(DEFAULT_TPL, { 이름: "이름" + memberNo }), 회원번호: memberNo, 수업ID: "c1", 날짜: kst(0), ...o,
});

export const sendAuto = (flow, label, messages, keyOverride) =>
  call(flow, "/api/sms/send-auto", { method: "POST", token: keyOverride ?? flow.insts[label].syncKey, body: { messages } });
