#!/usr/bin/env node
/*
 * W16 서버 워커 적합성 러너 — 기존 JS 시험(backend-base/worker/test)을 구현별로 돌려 통과·실패·생략을 센다.
 *
 *   node rust/conformance-worker/run.mjs                  # js 와 rust 둘 다
 *   node rust/conformance-worker/run.mjs --impl js-full    # 부분 앱 시험을 전체 JS 앱으로(대조군)
 *   node rust/conformance-worker/run.mjs --impl rust --entry /path/to/tc-worker/build/worker/shim.mjs
 *   node rust/conformance-worker/run.mjs --analysis rust   # 분석 워커도 Rust 로(TC_ANALYSIS_IMPL)
 *   node rust/conformance-worker/run.mjs --only pcsync-outbox,iplock --json out.json --logs /tmp/logs
 *
 * 시험당 120초 타임아웃(초과 = 실패). 분류(HTTP 경유 = Rust 대상 / 내부 함수 = JS 전용)는 README.md 와 같다.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const testDir = path.join(repo, "backend-base/worker/test");

/* kind: http = 전체 앱 HTTP 경유(Rust 대상) · mf = Miniflare(로컬 workerd) 경유(Rust 대상)
         js = 앱 내부 함수 직접 단언(JS 전용) · sql = 구현 무관(SQL 정본) · skip = 돌리지 않음 */
export const TESTS = {
  "analysis-pc-test": "http",
  "analysis-test": "http",
  "attendance-past-round-test": "http",
  "attendance-makeup-test": "http",
  "attendance-test": "http",
  "class-pass-revoke-test": "http",
  "class-schema-fallback-test": "http",
  "concurrency-test": "http",
  "connection-test": "http",
  "deploy-defaults-test": "http",
  "export-sync-test": "http",
  "institution-text-size-test": "http",
  "interventions-test": "http",
  "iplock-test": "http",
  "pcsync-outbox-test": "http",
  "pcsync-protocol-test": "http",
  "retention-test": "http",
  "sms-auto-reserve-test": "http",
  "sms-flow-kst-boundary-test": "http",
  "sms-policy-test": "http",
  "terms-test": "http",
  "analysis-runtime-test": "mf",
  "sms-auto-missed-test": "mf",
  "sms-auto-sent-route-test": "mf",
  "sms-flow-e2e-test": "mf",
  "catalog-test": "js",
  "codes-gate-test": "js",
  "control-test": "js",
  "namebox-test": "js",
  "recurrence-test": "js",
  "sms-auto-rules-test": "js",
  "pcsync-schema-test": "sql",
  "attendance-makeup-migration-test": "sql",
  "schema-drift-test": "sql",
  "analysis-cloud-test": "skip",   // remoteBindings:true — 원격 호출(금지)
};
const SKIP_REASON = { "analysis-cloud-test": "원격 바인딩(remoteBindings) — W16 금지 사항" };

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf("--" + k); if (i < 0) return d; const v = args[i + 1]; return v; };
const impls = (opt("impl", "js,rust")).split(",").map((s) => s.trim()).filter(Boolean);
const only = opt("only", "") ? new Set(opt("only").split(",").map((s) => s.replace(/\.mjs$/, "").replace(/(-test)?$/, "-test"))) : null;
const entry = opt("entry", process.env.TC_WORKER_RUST_ENTRY || path.join(repo, "rust/wasm/tc-worker/build/worker/shim.mjs"));
const analysis = opt("analysis", process.env.TC_ANALYSIS_IMPL || "js");
const analysisEntry = opt("analysis-entry", process.env.TC_ANALYSIS_RUST_ENTRY || path.join(repo, "rust/wasm/tc-analysis-worker/build/worker/shim.mjs"));
const logs = opt("logs", fs.mkdtempSync(path.join(os.tmpdir(), "tc-conformance-")));
const jsonOut = opt("json", "");
const TIMEOUT = Number(opt("timeout", "120")) * 1000;
fs.mkdirSync(logs, { recursive: true });

/* 디스크에 있는데 표에 없는 시험도 잡는다(새 시험이 분류 없이 빠지지 않게). */
for (const f of fs.readdirSync(testDir)) {
  const m = f.match(/^(.*-test)\.mjs$/);
  if (m && !(m[1] in TESTS)) TESTS[m[1]] = "unclassified";
}

function runOne(name, impl) {
  return new Promise((resolve) => {
    const env = { ...process.env, TC_WORKER_IMPL: impl, TC_ANALYSIS_IMPL: analysis };
    if (impl === "rust") env.TC_WORKER_RUST_ENTRY = path.resolve(entry);
    if (analysis === "rust") env.TC_ANALYSIS_RUST_ENTRY = path.resolve(analysisEntry);
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(testDir, name + ".mjs")], { cwd: path.join(repo, "backend-base/worker"), env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, TIMEOUT);
    child.on("close", (code) => {
      clearTimeout(timer);
      const log = path.join(logs, `${impl}--${name}.log`);
      fs.writeFileSync(log, out);
      const status = timedOut ? "timeout" : code === 0 ? "pass" : "fail";
      const fails = out.split("\n").filter((l) => /^\s*✗ |AssertionError|Error:|not ok /.test(l)).slice(0, 5).map((l) => l.trim().slice(0, 240));
      resolve({ name, impl, status, code, ms: Date.now() - started, log, fails });
    });
  });
}

const results = [];
for (const impl of impls) {
  if (!["js", "js-full", "rust"].includes(impl)) throw new Error("--impl 은 js | js-full | rust");
  const rustMissing = impl === "rust" && !fs.existsSync(entry);
  const analysisMissing = analysis === "rust" && !fs.existsSync(analysisEntry);
  console.log(`\n■ impl=${impl}  analysis=${analysis}${impl === "rust" ? "  entry=" + path.relative(repo, path.resolve(entry)) + (rustMissing ? " (없음)" : "") : ""}`);
  for (const [name, kind] of Object.entries(TESTS).sort()) {
    if (only && !only.has(name)) continue;
    let skip = null;
    if (kind === "skip") skip = SKIP_REASON[name] || "생략";
    else if (impl !== "js" && (kind === "js" || kind === "sql")) skip = kind === "js" ? "JS 전용(내부 함수 단언)" : "구현 무관(SQL 정본)";
    else if (impl === "js-full" && kind === "mf") skip = "Miniflare 시험은 원래 전체 앱(js 와 같음)";
    else if (rustMissing) skip = "Rust 산출물 없음";
    else if (analysisMissing && /^analysis-/.test(name)) skip = "Rust 분석 워커 산출물 없음";
    if (skip) { results.push({ name, impl, status: "skip", reason: skip }); console.log(`  - ${name}  생략: ${skip}`); continue; }
    const r = await runOne(name, impl);
    results.push(r);
    console.log(`  ${r.status === "pass" ? "✓" : "✗"} ${name}  ${r.status}  ${(r.ms / 1000).toFixed(1)}s${r.status === "pass" ? "" : "  → " + r.log}`);
    if (r.status !== "pass") for (const f of r.fails) console.log("      " + f);
  }
}

console.log("\n■ 집계");
for (const impl of impls) {
  const rs = results.filter((r) => r.impl === impl);
  const n = (s) => rs.filter((r) => r.status === s).length;
  console.log(`  ${impl.padEnd(8)} 통과 ${n("pass")} · 실패 ${n("fail") + n("timeout")}${n("timeout") ? `(시간초과 ${n("timeout")})` : ""} · 생략 ${n("skip")}`);
}
console.log("  로그: " + logs);
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ analysis, entry: path.resolve(entry), results }, null, 2));
process.exit(results.some((r) => r.status === "fail" || r.status === "timeout") ? 1 : 0);
