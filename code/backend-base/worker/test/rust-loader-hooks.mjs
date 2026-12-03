/*
 * W16 시험 배선 — workers-rs 산출물(build/index.js + index_bg.wasm)을 Node 에서 import 하기 위한 로더 훅.
 *   · `cloudflare:workers` → 아래 최소 대체 모듈(WorkerEntrypoint 등). 런타임 동작은 흉내 내지 않는다.
 *   · `*.wasm` 기본 import → `new WebAssembly.Module(bytes)` 를 default 로 내보내는 모듈(workerd 의 CompiledWasm 규칙과 같다).
 * 구현을 고르는 배선일 뿐 — 시험 단언과 무관하다. impl.mjs 가 TC_WORKER_IMPL=rust 일 때만 부른다.
 */
import module from "node:module";

const CF_URL = "tc-stub:cloudflare-workers";
const CF_SOURCE = `
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkflowEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypointBase extends WorkerEntrypoint {}
export class RpcTarget {}
export const env = {};
if (typeof globalThis.addEventListener !== "function") globalThis.addEventListener = () => {};
`;

let installed = false;
export function installRustLoader() {
  if (installed) return;
  installed = true;
  if (typeof module.registerHooks !== "function") throw new Error("Node 의 module.registerHooks 가 필요합니다(Node ≥ 22.15).");
  module.registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "cloudflare:workers" || specifier === "cloudflare:sockets") {
        return { url: CF_URL + (specifier === "cloudflare:sockets" ? "#sockets" : ""), shortCircuit: true, format: "module" };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.startsWith(CF_URL)) {
        const src = url.endsWith("#sockets") ? "export function connect(){ throw new Error('cloudflare:sockets 미지원(시험 판)'); }" : CF_SOURCE;
        return { format: "module", source: src, shortCircuit: true };
      }
      if (url.startsWith("file:") && url.endsWith(".wasm")) {
        const src = `import fs from "node:fs";\nexport default new WebAssembly.Module(fs.readFileSync(new URL(${JSON.stringify(url)})));\n`;
        return { format: "module", source: src, shortCircuit: true };
      }
      return next(url, context);
    },
  });
}
