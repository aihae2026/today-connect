/*
 * 배포 기본값 시험 — 2026-10-29 신규(오픈소스 재사용 보완).
 *
 * 지키려는 것: **설정값을 빠뜨린 다른 기관의 배포가 우리 기관 값으로 조용히 떨어지지 않는다.**
 *   1. DEV_EMAIL_DOMAIN 이 없으면 개발자 모드는 아무에게도 열리지 않는다(fail-closed).
 *      예전 기본값이던 도메인 계정이 개발자 테넌트 토큰을 들고 와도 개발자가 아니다.
 *   2. 개발자 라우트(/api/dev/*)는 그 서버에서 403 이고, 아무것도 만들어지지 않는다.
 *   3. VAPID_SUBJECT 가 없으면 푸시는 보내지 않고 사람이 읽는 오류를 돌려준다(다른 주소로 서명하지 않는다).
 *   4. 운영이 깨지지 않게 — wrangler.toml [vars] 에 DEV_EMAIL_DOMAIN · VAPID_SUBJECT 가 명시돼 있다.
 *
 * 실행: cd backend-base/worker && node test/deploy-defaults-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { pickApp, loadWorker } from "./impl.mjs";
import { makeD1 } from "./d1-shim.mjs";
import { devDomain, devReservedDomains, isDevAccount, resolveAccess } from "../src/control.js";
import { registerControlRoutes } from "../src/institutions.js";
import { issueSessionToken } from "../src/auth.js";
import { pushOne } from "../src/push.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(here, p), "utf8");

let pass = 0, fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + label); }
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};
const section = (t) => console.log("\n▌" + t);

const DEV_TID = "00000000-0000-0000-0000-00000000d001";
/* DEV_EMAIL_DOMAIN 만 빠진 배포 — 테넌트 ID 는 들어 있어도 개발자 모드는 닫혀야 한다. */
const env = {
  CONTROL: makeD1(read("../../sql/schema-control.sql")),
  DEV_ENTRA_TENANT_ID: DEV_TID,
  SESSION_JWT_SECRET: "deploy-defaults-test-only-secret-0123456789abcdef",
};

// ── 1. 판정 함수 ──────────────────────────────────────────────────────────
section("1. DEV_EMAIL_DOMAIN 이 없으면 개발자 판정은 늘 거짓");
ok("devDomain() 은 빈 문자열(기본 도메인으로 떨어지지 않는다)", devDomain(env) === "", JSON.stringify(devDomain(env)));
ok("예약 도메인 목록에 빈 값이 끼지 않는다", !devReservedDomains(env).has(""), JSON.stringify([...devReservedDomains(env)]));
ok("예전처럼 기본값이 있었다면 개발자였을 계정 + 개발자 테넌트 토큰도 개발자가 아니다", isDevAccount(env, "ms@old-default.example.or.kr", DEV_TID) === false);
ok("아무 도메인이나 개발자가 아니다", isDevAccount(env, "ms@dev.example", DEV_TID) === false);
let a = await resolveAccess(env, { email: "ms@old-default.example.or.kr", name: "x", provider: "ms", tid: DEV_TID });
ok("resolveAccess 가 개발자 모드를 주지 않는다", a.mode !== "dev" && !a.isDev, JSON.stringify(a));
ok("등록 안 된 도메인으로 403", a.ok === false && a.status === 403, JSON.stringify(a));
ok("값이 있으면 그대로 쓴다(대소문자·@ 정리)", devDomain({ DEV_EMAIL_DOMAIN: " @Dev.Example " }) === "dev.example");

// ── 2. 개발자 라우트 ──────────────────────────────────────────────────────
section("2. 개발자 라우트는 403, 아무것도 만들어지지 않는다");
const partialApp = new Hono();
registerControlRoutes(partialApp);
const app = await pickApp(() => partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
const token = await issueSessionToken(env, { email: "ms@old-default.example.or.kr", name: "개발자", provider: "ms" });
const before = env.CONTROL._raw.prepare("SELECT count(*) AS n FROM institutions").get().n;
let res = await app.request("/api/dev/institutions", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
  body: JSON.stringify({ domain: "new-center.example.or.kr", slug: "newc" }),
}, env);
ok("POST /api/dev/institutions → 401/403", res.status === 401 || res.status === 403, String(res.status));
const after = env.CONTROL._raw.prepare("SELECT count(*) AS n FROM institutions").get().n;
ok("기관 행이 생기지 않았다", after === before, `${before} → ${after}`);
res = await app.request("/api/dev/institutions", { headers: { Authorization: "Bearer " + token } }, env);
ok("GET /api/dev/institutions → 401/403", res.status === 401 || res.status === 403, String(res.status));

// ── 3. VAPID_SUBJECT 기본값 없음 ─────────────────────────────────────────
section("3. VAPID_SUBJECT 가 없으면 푸시는 나가지 않는다");
const kp = await crypto.webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
let fetched = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async () => { fetched++; return new Response(null, { status: 201 }); };
try {
  const r = await pushOne({ VAPID_PUBLIC_KEY: "x" }, kp.privateKey, "https://push.example.invalid/abc");
  ok("ok:false", r.ok === false, JSON.stringify(r));
  ok("오류가 설정 이름을 말한다", /VAPID_SUBJECT/.test(r.error || ""), r.error);
  ok("푸시 서버로 요청을 보내지 않았다", fetched === 0, String(fetched));
  const r2 = await pushOne({ VAPID_PUBLIC_KEY: "x", VAPID_SUBJECT: "mailto:ops@example.org" }, kp.privateKey, "https://push.example.invalid/abc");
  ok("값이 있으면 그대로 보낸다", r2.ok === true && fetched === 1, JSON.stringify(r2));
} finally {
  globalThis.fetch = realFetch;
}

// ── 4. 운영 설정에 값이 명시돼 있다 ──────────────────────────────────────
section("4. 운영 wrangler.toml(설정에서 생성) [vars] 에 값이 명시돼 있다(기본값 제거로 운영이 깨지지 않는다)");
/* wrangler.toml 은 config/deploy.json 에서 생성한다(2026-11-05, git 에 없다) — 같은 생성기로 만든 글을 본다. 설정이 없으면 예시. */
const { renderWrangler, loadConfig } = await import("../../../scripts/tc-config.mjs");
const toml = renderWrangler(loadConfig({ allowExample: true }), "js");
const vars = toml.slice(toml.indexOf("\n[vars]"));
const val = (k) => (vars.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, "m")) || [])[1] || "";
ok("DEV_EMAIL_DOMAIN 이 비어 있지 않다", val("DEV_EMAIL_DOMAIN").length > 0);
ok("DEV_ENTRA_TENANT_ID 가 비어 있지 않다", val("DEV_ENTRA_TENANT_ID").length > 0);
ok("VAPID_SUBJECT 가 mailto:/https: 이다", /^(mailto:|https:)/.test(val("VAPID_SUBJECT")));

// ── 5. /api/health 가 판 번호를 말한다(2026-11-04) ─────────────────────────
section("5. /api/health — ok·at 은 그대로, version = 저장소 루트 VERSION");
{
  const want = fs.readFileSync(path.join(here, "../../../VERSION"), "utf8").trim();
  const full = await loadWorker();   /* 전체 앱(JS src/index.js 또는 Rust) — 부분 앱에는 /api/health 가 없다 */
  const req = new Request("https://w.example/api/health");
  const res = full.request ? await full.request(req, undefined, env) : await full.fetch(req, env, { waitUntil() {}, passThroughOnException() {} });
  const body = await res.json().catch(() => ({}));
  ok("200", res.status === 200, String(res.status));
  ok("ok:true", body.ok === true, JSON.stringify(body));
  ok("at 은 ISO 시각", typeof body.at === "string" && !Number.isNaN(Date.parse(body.at)), JSON.stringify(body.at));
  ok(`version = VERSION(${want})`, body.version === want, JSON.stringify(body.version));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
