/*
 * 분석 워커 차등 비교(W16) — 같은 요청을 JS 판(src/index.js)과 Rust 판(rust/wasm/tc-analysis-worker 산출물)에
 * 보내 상태·헤더·본문 바이트와 모델에 넘긴 값(model·payload)이 같은지 본다. 시드 고정 무작위 + 가장자리 사례.
 *   node backend-base/analysis-worker/test/differential-test.mjs [건수=3000] [시드=20261101]
 *   Rust 산출물 경로: TC_ANALYSIS_RUST_ENTRY (기본 rust/wasm/tc-analysis-worker/build/worker/shim.mjs)
 */
import assert from "node:assert/strict";
import js from "../src/index.js";
import { rustWorker, ANALYSIS_RUST_ENTRY } from "../../worker/test/impl.mjs";

const N = Number(process.argv[2] || 3000);
let seed = Number(process.argv[3] || 20261101);
const rnd = () => { /* mulberry32 */
  seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (a) => a[ri(0, a.length - 1)];
const rust = await rustWorker(ANALYSIS_RUST_ENTRY);

const day = (o) => new Date(Date.parse("2026-10-01") + o * 86400000).toISOString().slice(0, 10);
function win() {
  const expected = ri(0, 12), present = ri(0, expected), absent = ri(0, expected - present), excused = ri(0, expected - present - absent);
  return { expected, present, absent, partial: ri(0, Math.min(2, expected)), excused, unknown: ri(0, 1) ? 0 : ri(0, expected), consecutive: ri(0, absent) };
}
function item(i) {
  const absent = ri(0, 10), consecutive = ri(0, absent), absentClasses = ri(0, Math.floor(absent / 2));
  const lastAbsence = absent ? day(-ri(0, 40)) : null;
  const lastContact = ri(0, 2) ? null : day(-ri(0, 40));
  /* 절반은 대소문자·기호만 다른 짧은 번호(localeCompare 3차 비교까지 닿게) — 겹치면 400 이라 그것도 비교 대상. */
  const short = () => Array.from({ length: ri(1, 3) }, () => pick(["a", "A", "b", "B", "_", "-", "1", "z", "Z"])).join("");
  return { memberNo: rnd() < 0.5 ? short() : pick(["M", "m", "A", "a", "_", "-", "0", "Z"]) + String(i).padStart(3, "0") + pick(["", "a", "B", "-x", "_y"]),
    metrics: { present: ri(0, 10), absent, excused: ri(0, 3), unknown: ri(0, 3), previousPresent: ri(0, 10), previousAbsent: ri(0, 10),
      consecutive, absentClasses, lastAbsence, lastContact, lastContactBy: lastContact && ri(0, 1) ? "staff@example.or.kr" : null,
      days: { confirmed: ri(0, 4) > 0, all: win(), recent: win(), previous: win() } } };
}
const input = () => ({ institutionName: "시험기관", asOf: "2026-10-01", periodDays: pick([56, 112, 168]), items: Array.from({ length: rnd() < 0.15 ? ri(21, 60) : ri(0, 30) }, (_, i) => item(i)) });
/* 경계값을 겨냥한 변형: 상한(20000/20001)·도메인 끝 글자·지표 하나. */
const COUNT_KEYS = ["present", "absent", "excused", "unknown", "previousPresent", "previousAbsent", "consecutive", "absentClasses"];
function edge(v) {
  const it = v.items[ri(0, v.items.length - 1)];
  if (!it) return v;
  const r = rnd();
  if (r < 0.4) it.metrics[pick(COUNT_KEYS)] = pick([20000, 20001, 19999, 0, -0, 2.5]);
  else if (r < 0.7) { it.metrics.lastContact = it.metrics.lastContact || "2026-09-01"; it.metrics.lastContactBy = pick(["a@b-.co", "a@-b.co", "a@b.c-o.kr", "a@b_c.kr", "a.b@c.d.ef", "a@b.c0", "x@y.zz", "@y.zz", "a@b.co."]); }
  else { const w = it.metrics.days[pick(["all", "recent", "previous"])]; w[pick(Object.keys(w))] = pick([20000, 20001, w.expected + 1, -1]); }
  return v;
}

const odd = [null, true, false, 0, -1, 1.5, 20001, "1", "", [], {}, 1e400, -0, "2026-02-30", "2026-10-02", "0000-02-29", "가", "\u0000", " ",
  "010-1234-5678", "a@b.co", "a@b..co", "M".repeat(33), "x﻿", " ", "<b>", "\ud800", "2024-02-29"];
function mutate(o, depth = 0) {
  if (o === null || typeof o !== "object") return pick(odd);
  const keys = Object.keys(o);
  if (!keys.length || rnd() < 0.08) return pick(odd);
  const k = pick(keys);
  const r = rnd();
  if (r < 0.15) delete o[k];
  else if (r < 0.25 && !Array.isArray(o)) o[pick(["extra", "__proto__", "name"])] = pick(odd);
  else if (r < 0.6 || depth > 5) o[k] = pick(odd);
  else o[k] = mutate(o[k], depth + 1);
  return o;
}
function body() {
  const r = rnd();
  if (r < 0.45) return JSON.stringify(input());
  if (r < 0.70) { const v = input(); for (let i = ri(1, 3); i--;) mutate(v); return JSON.stringify(v); }
  if (r < 0.85) return JSON.stringify(edge(input()));
  if (r < 0.88) return "﻿" + JSON.stringify(input());
  if (r < 0.90) return JSON.stringify(input()).replace(/:(\d+),/, ":$1.0,");
  if (r < 0.92) return JSON.stringify({ ...input(), institutionName: "\\ud800" }).replace('"\\\\ud800"', '"\\ud800"');
  if (r < 0.94) return pick(["", "null", "[]", "{", "1", '"x"', "{\"a\":1,\"a\":2}"]);
  if (r < 0.96) return new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
  if (r < 0.97) return JSON.stringify({ ...input(), pad: "x".repeat(350001) });
  return JSON.stringify(input()).replace('"periodDays"', '"periodDays":56,"periodDays"');
}
const aiModes = ["good", "reverse", "string", "bad", "throw", "null", "undefined", "huge", "extra", "dup", "obj"];
function ai(mode, log) {
  return { run: async (model, payload) => {
    log.push(JSON.stringify({ model, payload }));
    const items = JSON.parse(payload.messages[1].content);
    const orders = items.map((i) => [...i.codes].reverse());
    switch (mode) {
      case "good": return { response: { orders: items.map((i) => i.codes) } };
      case "reverse": return { response: JSON.stringify({ orders }) };
      case "string": return { response: "not json" };
      case "bad": return { response: { orders: orders.slice(1) } };
      case "throw": throw new Error("3036");
      case "null": return null;
      case "undefined": return undefined;
      case "huge": return { response: { orders, pad: "x".repeat(13000) } };
      case "extra": return { response: { orders, extra: 1 } };
      case "dup": return { response: { orders: items.map((i) => i.codes.map(() => i.codes[0])) } };
      default: return { response: { orders: items.map((i) => i.codes.map((c) => ({ c }))) } };
    }
  } };
}
const reqs = (b) => {
  const r = rnd();
  const method = r < 0.03 ? "GET" : r < 0.05 ? "PUT" : "POST";
  const path = rnd() < 0.03 ? pick(["/", "/analyze/", "/Analyze", "/analyze?x=1"]) : "/analyze";
  return () => new Request("https://analysis.internal" + path, { method, ...(method === "GET" ? {} : { body: b }) });
};

let n = 0, ai_ = 0, modes = {};
for (let i = 0; i < N; i++) {
  const b = body(), mk = reqs(b);
  const mode = pick(aiModes), enable = rnd() < 0.85 ? "true" : pick(["false", "TRUE", undefined]);
  const logJ = [], logR = [];
  const envJ = { ENABLE_AI: enable, AI: ai(mode, logJ) }, envR = { ENABLE_AI: enable, AI: ai(mode, logR) };
  if (enable === undefined) { delete envJ.ENABLE_AI; delete envR.ENABLE_AI; }
  const a = await js.fetch(mk(), envJ), c = await rust.fetch(mk(), envR);
  const [ta, tc] = [await a.text(), await c.text()];
  const ctx = `case ${i} mode=${mode} enable=${enable} body=${typeof b === "string" ? b.slice(0, 300) : "<bytes>"}`;
  assert.equal(c.status, a.status, ctx);
  assert.equal(tc, ta, ctx);
  for (const h of ["content-type", "cache-control"]) assert.equal(c.headers.get(h), a.headers.get(h), h + " " + ctx);
  assert.deepEqual(logR, logJ, "model payload " + ctx);
  if (logJ.length) ai_++;
  const m = a.status === 200 ? JSON.parse(ta).mode : a.status;
  modes[m] = (modes[m] || 0) + 1;
  n++;
}
console.log(`✓ analysis differential: ${n} 건 일치 (모델 호출 ${ai_}건) · 결과 분포 ${JSON.stringify(modes)}`);
