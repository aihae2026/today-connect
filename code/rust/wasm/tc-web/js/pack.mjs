/* wasm-bindgen(no-modules) 출력 + WASM 바이트(base64) + api.js → deploy/wasm/tc-web.js 한 파일.
 * 왜 한 파일·동기 초기화인가 — index.html·tc-xlsx.js 의 호출부는 전부 동기이고 첫 화면 그리기 중에도 부른다.
 * fetch 로 .wasm 을 따로 받으면 첫 호출 전에 준비됐다는 보장이 없다. 그래서 <script src> 하나로 싣고
 * new WebAssembly.Module(bytes) 로 동기 컴파일한다(Chrome 의 메인 스레드 동기 컴파일 상한 8MB 보다 훨씬 작다).
 * 사용: node pack.mjs <glue.js> <bg.wasm> <out.js> */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
const [, , glueP, wasmP, outP] = process.argv;
const here = path.dirname(fileURLToPath(import.meta.url));

/* 사용자 정의 섹션(이름·producers 등, id 0)은 버린다 — 실행에 쓰이지 않는다. */
function stripCustom(buf) {
  const out = [buf.subarray(0, 8)];
  let p = 8;
  const leb = () => { let r = 0, s = 0, b; do { b = buf[p++]; r |= (b & 0x7f) << s; s += 7; } while (b & 0x80); return r >>> 0; };
  while (p < buf.length) {
    const st = p, id = buf[p++], size = leb(), end = p + size;
    if (id !== 0) out.push(buf.subarray(st, end));
    p = end;
  }
  return Buffer.concat(out);
}
const wasm = stripCustom(fs.readFileSync(wasmP));
const glue = fs.readFileSync(glueP, "utf8");
const api = fs.readFileSync(path.join(here, "api.js"), "utf8");
const sha = crypto.createHash("sha256").update(wasm).digest("hex").slice(0, 16);
const out = `/* 오늘의연결 — tc-web (Rust → WASM) · 생성 파일, 직접 고치지 말 것.
 * 원본: rust/wasm/tc-web (Rust) · 만들기: sh rust/wasm/tc-web/build.sh
 * wasm ${wasm.length} 바이트 · sha256 ${sha}
 * 싣는 법 — 브라우저: <script src="/wasm/tc-web.js"> (tc-xlsx.js·tc-sync.js 보다 앞) → window.TcWeb
 *            Node: const TcWeb = require("./wasm/tc-web.js")
 */
(function (root) {
"use strict";
${glue}
var TC_WEB_WASM_B64 = "${wasm.toString("base64")}";
var TC_WEB_WASM_SHA = "${sha}";
${api}
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this));
`;
fs.mkdirSync(path.dirname(outP), { recursive: true });
fs.writeFileSync(outP, out);
console.log(`${outP} — wasm ${wasm.length}B, 파일 ${out.length}B`);
