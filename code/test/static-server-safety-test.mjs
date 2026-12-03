/* 시험용 정적 서버 안전 시험 (2026-10-29, 외부 보안검토 1-5)
 * 대상: test/static-server-safe.mjs (ux-persona-harness · front-help-layout-test 가 함께 쓴다)
 * 실행: node test/static-server-safety-test.mjs
 * ※ 요청은 http.request 로 경로를 날것 그대로 보낸다(fetch 는 %2e%2e 를 미리 정규화해 시험이 무의미해진다).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startStaticServer } from "./static-server-safe.mjs";

const BASE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tc-static-safety-"));
const ROOT = path.join(BASE_DIR, "site");
fs.mkdirSync(path.join(ROOT, "sub"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "index.html"), "<!doctype html><title>INDEX</title>");
fs.writeFileSync(path.join(ROOT, "app.js"), "console.log('ok')");
fs.writeFileSync(path.join(ROOT, "sub", "inner.json"), '{"inner":true}');
fs.writeFileSync(path.join(BASE_DIR, "package.json"), '{"secret":"OUTSIDE"}');
const OUTSIDE_DIR = path.join(BASE_DIR, "outside");
fs.mkdirSync(OUTSIDE_DIR);
fs.writeFileSync(path.join(OUTSIDE_DIR, "secret.txt"), "OUTSIDE-SECRET");
fs.symlinkSync(path.join(OUTSIDE_DIR, "secret.txt"), path.join(ROOT, "leak.txt"));
fs.symlinkSync(OUTSIDE_DIR, path.join(ROOT, "leakdir"));
fs.symlinkSync(path.join(ROOT, "app.js"), path.join(ROOT, "alias.js")); // ROOT 안을 가리키는 링크는 허용

const server = await startStaticServer(ROOT);
const { port, address } = server.address();

fs.writeFileSync(path.join(ROOT, "font.woff2"), Buffer.from("wOF2fake"));

const get = (rawPath) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
    let body = "";
    res.setEncoding("utf8");
    res.on("data", c => { body += c; });
    res.on("end", () => resolve({ status: res.statusCode, body, type: res.headers["content-type"] }));
  });
  req.on("error", reject);
  req.end();
});

let passed = 0;
const check = async (name, fn) => { await fn(); passed++; console.log(`  ✓ ${name}`); };

try {
  await check("127.0.0.1 에서만 받는다", () => assert.equal(address, "127.0.0.1"));
  await check("정상 파일 → 200", async () => {
    const r = await get("/app.js");
    assert.equal(r.status, 200); assert.match(r.body, /console\.log/);
    const r2 = await get("/sub/inner.json");
    assert.equal(r2.status, 200); assert.match(r2.body, /inner/);
  });
  await check("woff2 → font/woff2 (sw.js 폰트 프리캐시 조건)", async () => {
    const r = await get("/font.woff2");
    assert.equal(r.status, 200); assert.equal(r.type, "font/woff2");
  });
  await check("/%2e%2e/package.json → 403", async () => {
    const r = await get("/%2e%2e/package.json");
    assert.equal(r.status, 403); assert.doesNotMatch(r.body, /OUTSIDE/);
  });
  await check("/..%2fpackage.json → 403", async () => {
    const r = await get("/..%2fpackage.json");
    assert.equal(r.status, 403); assert.doesNotMatch(r.body, /OUTSIDE/);
  });
  await check("/../package.json (날것) → 403", async () => {
    const r = await get("/../package.json");
    assert.equal(r.status, 403); assert.doesNotMatch(r.body, /OUTSIDE/);
  });
  await check("/%E0%A4%A → 400, 서버 생존", async () => {
    const r = await get("/%E0%A4%A");
    assert.equal(r.status, 400);
    const after = await get("/app.js");
    assert.equal(after.status, 200);
  });
  await check("ROOT 밖을 가리키는 심볼릭 링크(파일) → 403", async () => {
    const r = await get("/leak.txt");
    assert.equal(r.status, 403); assert.doesNotMatch(r.body, /OUTSIDE-SECRET/);
  });
  await check("ROOT 밖을 가리키는 심볼릭 링크(폴더) → 403", async () => {
    const r = await get("/leakdir/secret.txt");
    assert.equal(r.status, 403); assert.doesNotMatch(r.body, /OUTSIDE-SECRET/);
  });
  await check("ROOT 안을 가리키는 심볼릭 링크 → 200", async () => {
    const r = await get("/alias.js");
    assert.equal(r.status, 200); assert.match(r.body, /console\.log/);
  });
  await check("SPA 대체: 없는 경로·폴더·루트 → index.html", async () => {
    for (const p of ["/", "/sample", "/nope/deep?x=1", "/sub/"]) {
      const r = await get(p);
      assert.equal(r.status, 200, p); assert.match(r.body, /INDEX/, p);
    }
  });
  await check("ROOT 밖의 없는 경로는 SPA 대체하지 않고 403", async () => {
    const r = await get("/%2e%2e/no-such-file");
    assert.equal(r.status, 403);
  });
  console.log(`static-server-safety: ${passed} 통과`);
} finally {
  server.close();
  fs.rmSync(BASE_DIR, { recursive: true, force: true });
}
