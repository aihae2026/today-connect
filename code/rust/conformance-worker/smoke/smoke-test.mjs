/* 배선 확인: 임시 workers-rs 크레이트(smoke)를 Node 에서 import 해 shim env 로 부른다.
   node rust/conformance-worker/smoke/smoke-test.mjs   (먼저 smoke 에서 worker-build --release) */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rustWorker, rustEnv, forgetRustIpPolicy } from "../../../backend-base/worker/test/impl.mjs";
import { makeD1 } from "../../../backend-base/worker/test/d1-shim.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const app = await rustWorker(path.join(here, "build/worker/shim.mjs"));
const seen = [];
const env = {
  DB_YH: makeD1("CREATE TABLE t(x)"),
  DEV_EMAIL_DOMAIN: "dev.example.org",
  SESSION_JWT_SECRET: "x".repeat(40),
  CODE_RL_IP: { limit: async ({ key }) => ({ success: key === "k" }) },
  ANALYSIS: { fetch: async (req) => { seen.push([req.method, req.url, await req.text()]); return Response.json({ ok: true }, { status: 201 }); } },
};
let r = await app.request("/api/health", {}, env);
assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, impl: "rust-smoke" });
r = await app.request("/smoke/d1", {}, env);
const d1 = await r.json();
assert.equal(r.status, 200, JSON.stringify(d1));
assert.deepEqual(d1.row, { n: 42, s: "가나" }); assert.equal(d1.n, 2);
assert.deepEqual(d1.rows, [{ a: 1 }, { a: 2 }]); assert.equal(d1.meta, "Some((Some(1), Some(1)))");
assert.equal(d1.batch, 2); assert.deepEqual(d1.raw, [[7], [8]]);
assert.deepEqual(env.DB_YH._raw.prepare("SELECT x FROM smoke ORDER BY x").all().map((o) => ({ ...o })), [{ x: 7 }, { x: 8 }]);
r = await app.request("/smoke/rl", {}, env); assert.deepEqual(await r.json(), { success: true });
r = await app.request("/smoke/analysis", { method: "POST", body: '{"a":1}' }, env);
assert.equal(await r.text(), '201:{"ok":true}'); assert.deepEqual(seen, [["POST", "https://analysis.internal/analyze", '{"a":1}']]);
r = await app.request("/smoke/var", {}, env); assert.deepEqual(await r.json(), { dev: "dev.example.org", secretLen: 40 });
r = await app.request("/nope", {}, env); assert.equal(r.status, 404);
/* 같은 원본 바인딩 → 같은 래퍼(요청이 달라도) — JS 판이 받는 바인딩 신원과 같은 조건 */
const e1 = rustEnv(env), e2 = rustEnv(env);
assert.notEqual(e1, e2); assert.equal(e1.DB_YH, e2.DB_YH); assert.equal(e1.ANALYSIS, e2.ANALYSIS); assert.equal(e1.DB_YH.constructor.name, "D1Database");
/* forget 내보내기 배선(TC_WORKER_IMPL=rust 일 때만 부른다) */
if (process.env.TC_WORKER_IMPL === "rust") {
  assert.ok((await forgetRustIpPolicy(1)) >= 1);   /* 격리 모드면 불러온 인스턴스 전부 */
  r = await app.request("/smoke/forgets", {}, env); assert.deepEqual(await r.json(), { forgets: 1 });
}
console.log("✓ smoke: workers-rs 산출물이 Node 시험 판에서 D1·ratelimit·서비스 바인딩·var·waitUntil 로 동작");
