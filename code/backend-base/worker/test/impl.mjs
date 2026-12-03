/*
 * W16 시험 배선 — 시험이 부를 서버 워커 구현을 고른다(단언과 무관, 배선만).
 *
 *   TC_WORKER_IMPL=js (기본)  지금과 같다. 부분 앱 시험은 그 시험이 만든 Hono 부분 앱, 전체 앱 시험은 src/index.js.
 *   TC_WORKER_IMPL=js-full    부분 앱 시험도 src/index.js 전체 앱으로 돌린다(= Rust 로 바꿔 끼워도 되는지 확인용 대조군).
 *   TC_WORKER_IMPL=rust       Rust 워커(workers-rs 산출물)를 같은 shim env 로 부른다.
 *     TC_WORKER_RUST_ENTRY    Rust 산출물 경로(기본 rust/wasm/tc-worker/build/worker/shim.mjs). 상대 경로는 cwd 기준.
 *   TC_ANALYSIS_IMPL=rust     분석 워커(isolated)를 rust/wasm/tc-analysis-worker 산출물로. 경로는 TC_ANALYSIS_RUST_ENTRY.
 *
 * Rust 쪽은 workers-rs 의 EnvBinding 이 `constructor.name` 으로 바인딩 종류를 검사하므로
 * (D1Database · Fetcher · Ratelimit · Ai), shim env 의 값을 같은 이름의 얇은 클래스로 감싸 넘긴다.
 * 감싸기는 요청마다 새로 한다 — 시험이 호출 사이에 env 를 바꾸기(delete env.X, env.ANALYSIS=…) 때문이다.
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

export const IMPL = process.env.TC_WORKER_IMPL || "js";
export const ANALYSIS_IMPL = process.env.TC_ANALYSIS_IMPL || "js";
if (!["js", "js-full", "rust"].includes(IMPL)) throw new Error("TC_WORKER_IMPL 은 js | js-full | rust 중 하나: " + IMPL);
if (!["js", "rust"].includes(ANALYSIS_IMPL)) throw new Error("TC_ANALYSIS_IMPL 은 js | rust 중 하나: " + ANALYSIS_IMPL);

const resolveEntry = (v, dflt) => (v ? path.resolve(process.cwd(), v) : path.join(repoRoot, dflt));
export const RUST_ENTRY = resolveEntry(process.env.TC_WORKER_RUST_ENTRY, "rust/wasm/tc-worker/build/worker/shim.mjs");
export const ANALYSIS_RUST_ENTRY = resolveEntry(process.env.TC_ANALYSIS_RUST_ENTRY, "rust/wasm/tc-analysis-worker/build/worker/shim.mjs");

/* ── workers-rs 가 기대하는 바인딩 모양 ─────────────────────────────────────────── */
const meta = (changes = 0, lastRowId = 0) => ({
  duration: 0, changes, last_row_id: lastRowId, changed_db: changes > 0, rows_read: 0, rows_written: changes, size_after: 0,
});
const d1Arg = (v) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

/* 실제 D1 의 prepare 는 던지지 않는다(오류는 실행 때 난다). 시험이 env.X.prepare 를 갈아 끼워 던지게 하면
   workers-rs 의 prepare(…).unwrap() 이 wasm panic 이 되므로, 그 오류를 실행 시점으로 미룬다. */
class D1PreparedStatement {
  constructor(db, sql) {
    this._db = db; this._sql = sql; this._args = [];
    try { this._inner = db._inner.prepare(sql); } catch (e) { this._err = e; }
  }
  _check() { if (this._err) throw this._err; }
  bind(...args) { this._args = args.map(d1Arg); if (!this._err) this._inner.bind(...this._args); return this; }
  async first(col) {
    this._check();
    const row = await this._inner.first();
    if (col === undefined || col === null) return row;
    if (!row) return null;
    if (!(col in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${col})`);
    return row[col];
  }
  async all() { this._check(); const r = await this._inner.all(); return { success: true, results: r.results, meta: meta() }; }
  async run() { this._check(); const r = await this._inner.run(); return { success: true, results: [], meta: meta(r.meta?.changes ?? 0, r.meta?.last_row_id ?? 0) }; }
  async raw(opts) {
    this._check();
    const s = this._db._raw.prepare(this._sql);
    const cols = s.columns().map((c) => c.name);
    s.setReturnArrays(true);
    const rows = s.all(...this._args);
    return opts?.columnNames ? [cols, ...rows] : rows;
  }
  _execSync() {
    this._check();
    const raw = this._db._raw, s = raw.prepare(this._sql);
    if (s.columns().length) {
      const results = s.all(...this._args);
      const c = raw.prepare("SELECT changes() AS c, last_insert_rowid() AS r").get();
      return { success: true, results, meta: meta(Number(c.c), Number(c.r)) };
    }
    const r = s.run(...this._args);
    return { success: true, results: [], meta: meta(Number(r.changes ?? 0), Number(r.lastInsertRowid ?? 0)) };
  }
}
class D1Database {
  constructor(inner) { this._inner = inner; this._raw = inner._raw; }
  prepare(sql) { return new D1PreparedStatement(this, sql); }
  /* 트랜잭션은 shim 의 batch 가 맡게 한다 — 시험이 env.DB.batch 를 갈아 끼워 경합을 주입하기 때문이다(concurrency-test 등).
     shim batch 는 meta 만 돌려주므로, 각 문장의 실제 D1 결과(SELECT 행 포함)를 옆에서 모은다. */
  async batch(stmts) {
    const full = [];
    await this._inner.batch(stmts.map((s) => ({ _exec: () => {
      const r = s._execSync(); full.push(r);
      return { changes: r.meta.changes, lastInsertRowid: r.meta.last_row_id };
    } })));
    return full;
  }
  async exec(sql) { this._raw.exec(sql); return { count: sql.split(";").filter((s) => s.trim()).length, duration: 0 }; }
  async dump() { throw new Error("D1 dump 미지원(시험 판)"); }
  withSession() { return this; }
  getBookmark() { return null; }
}
class Fetcher {
  constructor(inner) { this._inner = inner; }
  fetch(input, init) { return this._inner.fetch(input instanceof Request && init === undefined ? input : new Request(input, init)); }
}
class Ratelimit { constructor(inner) { this._inner = inner; } limit(o) { return this._inner.limit(o); } }
class Ai { constructor(inner) { this._inner = inner; } run(model, input, opts) { return this._inner.run(model, input, opts); } }

const wrapped = new WeakMap();
function wrapBinding(v) {
  if (!v || typeof v !== "object") return v;
  if (wrapped.has(v)) return wrapped.get(v);
  let w = v;
  if (typeof v.prepare === "function" && typeof v.batch === "function" && v._raw) w = new D1Database(v);
  else if (typeof v.fetch === "function") w = new Fetcher(v);
  else if (typeof v.limit === "function") w = new Ratelimit(v);
  else if (typeof v.run === "function") w = new Ai(v);
  wrapped.set(v, w);
  return w;
}
export function rustEnv(env = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) out[k] = wrapBinding(v);
  return out;
}
export function makeCtx() {
  const pending = [];
  return {
    pending,
    waitUntil(p) { pending.push(Promise.resolve(p).catch((e) => console.error("[waitUntil]", e))); },
    passThroughOnException() {},
    props: {},
  };
}

/* Hono app.request 와 같은 규칙으로 Request 를 만든다(상대 경로 → http://localhost). */
function toRequest(input, init) {
  if (input instanceof Request) return init ? new Request(input, init) : input;
  const s = String(input);
  const url = /^https?:\/\//.test(s) ? s : "http://localhost" + (s.startsWith("/") ? s : "/" + s);
  return new Request(url, init);
}

const modCache = new Map();
async function importRust(entry, tag = "") {
  const key = entry + tag;
  if (!modCache.has(key)) {
    const { installRustLoader } = await import("./rust-loader-hooks.mjs");
    installRustLoader();
    /* build/worker/shim.mjs 는 `export * from '../index.js'` 뿐이라, 질의 문자열로 새 인스턴스를 만들려면
       index.js 를 직접 불러야 한다(아니면 같은 index.js 모듈 = 같은 wasm 인스턴스를 공유). */
    const real = path.basename(entry) === "shim.mjs" && path.basename(path.dirname(entry)) === "worker"
      && fs.existsSync(path.join(path.dirname(path.dirname(entry)), "index.js")) ? path.join(path.dirname(path.dirname(entry)), "index.js") : entry;
    modCache.set(key, import(pathToFileURL(real).href + tag).catch((e) => {
      throw new Error(`Rust 워커 산출물을 불러오지 못했습니다(${entry}). worker-build --release 를 먼저 하세요.\n  원인: ${e?.message || e}`);
    }));
  }
  return modCache.get(key);
}

/** Rust(workers-rs) 산출물을 Hono 앱처럼 쓸 수 있게 감싼다: fetch(req, env, ctx) · request(url, init, env, ctx). */
/* TC_WORKER_RUST_ISOLATE=env 이면 env 객체마다 새 wasm 인스턴스(= 배포 하나당 isolate 하나처럼 모듈 상태 분리).
   기본은 공유 — JS 시험이 한 프로세스에서 src/*.js 모듈 상태를 공유하는 것과 같다. */
const ISOLATE = process.env.TC_WORKER_RUST_ISOLATE || "shared";
let isoSeq = 0;
export async function rustWorker(entry = RUST_ENTRY) {
  const mod = await importRust(entry);
  const perEnv = new WeakMap();
  const entryFor = async (env) => {
    if (ISOLATE !== "env" || !env || typeof env !== "object") return mod.default;
    if (!perEnv.has(env)) perEnv.set(env, importRust(entry, "?isolate=" + ++isoSeq));
    return (await perEnv.get(env)).default;
  };
  const fetch = async (req, env, ctx) => {
    const Entry = await entryFor(env);
    const c = ctx || makeCtx();
    const inst = typeof Entry === "function" ? new Entry(c, rustEnv(env)) : Entry;
    return typeof Entry === "function" ? inst.fetch(req) : inst.fetch(req, rustEnv(env), c);
  };
  return { impl: "rust", entry, fetch, request: (input, init, env, ctx) => fetch(toRequest(input, init), env, ctx) };
}

/** 전체 앱(src/index.js 또는 Rust). 전체 앱을 쓰는 시험(pcsync-helpers 등)용. */
export async function loadWorker() {
  if (IMPL === "rust") return rustWorker();
  return (await import("../src/index.js")).default;
}

/**
 * 부분 앱 시험용 — js 이면 시험이 만든 부분 앱(build())을 그대로, js-full·rust 면 전체 앱을 돌려준다.
 * 부분 앱과 전체 앱의 차이(미들웨어 등)는 js-full 로 먼저 확인한다(README 참고).
 */
export async function pickApp(build) {
  if (IMPL === "js") return build();
  return loadWorker();
}

/** 분석 워커(isolated) — { fetch(request, env) }. */
export async function loadAnalysisWorker() {
  if (ANALYSIS_IMPL === "rust") {
    const w = await rustWorker(ANALYSIS_RUST_ENTRY);
    return { impl: "rust", fetch: (request, env) => w.fetch(request, env) };
  }
  return (await import("../../analysis-worker/src/index.js")).default;
}

export const describeImpl = () => `[impl] worker=${IMPL}${IMPL === "rust" ? " (" + path.relative(repoRoot, RUST_ENTRY) + ")" : ""} analysis=${ANALYSIS_IMPL}`;

/**
 * Miniflare(로컬 workerd) 용 스크립트 옵션 — kind: "worker"(src/index.js) | "analysis"(분석 워커).
 * JS 는 지금처럼 esbuild 로 묶고, Rust 는 worker-build 산출물(index.js + index_bg.wasm)을 그대로 올린다.
 * 반환값을 Miniflare workers[] 항목에 펼쳐 넣는다({ modules, modulesRoot, scriptPath, modulesRules }).
 */
export async function miniflareScript(kind, dir, name) {
  const rust = kind === "analysis" ? ANALYSIS_IMPL === "rust" : IMPL === "rust";
  if (rust) {
    const entry = kind === "analysis" ? ANALYSIS_RUST_ENTRY : RUST_ENTRY;
    const root = path.basename(path.dirname(entry)) === "worker" ? path.dirname(path.dirname(entry)) : path.dirname(entry);
    /* v4 변환기는 modulesRules 를 못 받는다 — 모듈 목록을 직접 준다(첫 항목이 main). */
    const wasm = fs.readdirSync(root).filter((f) => f.endsWith(".wasm"));
    return { modulesRoot: root, modules: [{ type: "ESModule", path: path.join(root, "index.js") },
             ...wasm.map((f) => ({ type: "CompiledWasm", path: path.join(root, f) }))] };
  }
  const { build } = await import("esbuild");
  const src = kind === "analysis" ? "../../analysis-worker/src/index.js" : "../src/index.js";
  const out = path.join(dir, (name || kind) + ".mjs");
  await build({ entryPoints: [path.join(here, src)], bundle: true, format: "esm", platform: "browser", outfile: out, logLevel: "error" });
  return { modules: true, modulesRoot: dir, scriptPath: out };
}

/*
 * IP 정책 캐시(30초) 비우기 — JS 는 control.js forgetIpPolicy, Rust 는 W1 이 wasm 에서 내보내는
 * `__tc_test_forget_ip_policy()`(시험 전용). rust 구현이면 둘 다 부른다. 아직 없으면 있는지 보고 건너뛴다(경고 1회).
 * 불러온 Rust 인스턴스가 여럿이면(TC_WORKER_RUST_ISOLATE=env) 전부 비운다.
 */
let warnedForget = false;
export async function forgetRustIpPolicy(instId) {
  if (IMPL !== "rust") return 0;
  let n = 0;
  for (const p of modCache.values()) {
    const mod = await p.catch(() => null);
    /* W1 확정 방식: 기본 내보내기(WorkerEntrypoint)의 메서드, 인자 없음 — 그 wasm 인스턴스의 바인딩·기관 캐시를 전부 비운다.
       (worker-build 0.8 은 #[wasm_bindgen] 함수를 모듈 export 가 아니라 Entrypoint prototype 에 붙인다.) */
    const Entry = mod?.default;
    if (typeof Entry === "function" && typeof Entry.prototype?.__tc_test_forget_ip_policy === "function") {
      await new Entry(makeCtx(), {}).__tc_test_forget_ip_policy(); n++;
    } else if (mod && !warnedForget) { warnedForget = true; console.log("  [impl] Rust 산출물에 __tc_test_forget_ip_policy 가 없습니다 — Rust IP 정책 캐시는 비우지 못함"); }
    else if (mod && !warnedForget) { warnedForget = true; console.log("  [impl] Rust 산출물에 __tc_test_forget_ip_policy 가 없습니다 — Rust IP 정책 캐시는 비우지 못함"); }
  }
  return n;
}
export async function forgetIpPolicy(env, instId) {
  (await import("../src/control.js")).forgetIpPolicy(env, instId);
  await forgetRustIpPolicy(instId);
}
/** control.js setInstitutionStatus 는 끝에서 JS 캐시만 비운다 — rust 구현이면 Rust 캐시도 함께. */
export async function setInstitutionStatus(env, actorEmail, domain, status) {
  const { setInstitutionStatus: js } = await import("../src/control.js");
  const r = await js(env, actorEmail, domain, status);
  if (IMPL === "rust") {
    /* 기관 id 는 shim 의 원시 DB 로 찾는다(prepare 계수에 끼지 않게). */
    const row = env.CONTROL?._raw?.prepare("SELECT id FROM institutions WHERE domain = ?").get(String(domain).toLowerCase());
    if (row?.id) await forgetRustIpPolicy(row.id);
  }
  return r;
}
