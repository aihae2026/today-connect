/*
 * 구현 선택 배선(W16) — 같은 시험을 JS 판과 Rust(WASM) 판에 그대로 돌린다. 이 파일은 검사가 없다(import 해서 쓴다).
 *
 *   npm test                  → JS 판(지금까지와 같다: deploy/tc-xlsx.js·tc-sync.js·index.html 의 JS 구현)
 *   TC_IMPL=rust npm test     → Rust 판: deploy/wasm/tc-web.js(rust/wasm/tc-web)를 먼저 싣는다.
 *                               그러면 tc-xlsx.js·tc-sync.js·index.html 의 래퍼가 같은 이름의 함수를 WASM 으로 바꿔 끼운다.
 *
 * 싣는 곳은 두 군데다 — 실제 브라우저의 <script src="/wasm/tc-web.js"> 를 흉내 낸다.
 *   · Node(require/import 하는 시험): 이 파일을 **맨 먼저** import 하면 globalThis.TcWeb 이 선다.
 *   · jsdom 창: beforeParse 에서 IMPL.win(w) — 창 안에 같은 소스를 eval 한다(jsdom 은 <script src> 를 받지 않는다).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const RUST = process.env.TC_IMPL === "rust";
const SRC_URL = new URL("../deploy/wasm/tc-web.js", import.meta.url);
const SRC = RUST ? readFileSync(SRC_URL, "utf8") : "";
if (RUST && !globalThis.TcWeb) globalThis.TcWeb = require(SRC_URL.pathname);

export const IMPL = {
  rust: RUST,
  name: RUST ? "rust" : "js",
  /** jsdom 창에 Rust 판을 싣는다(JS 판이면 아무것도 안 한다). */
  win(w) { if (RUST) w.eval(SRC); return w; },
  src: SRC,
};
