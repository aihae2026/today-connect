/*
 * 설정 분리 바이트 동일 시험(2026-11-05, 오픈소스 보완 A) — config/deploy.json 으로 만든 결과가 기준 판과 같은가.
 *
 *   node test/config-baseline-test.mjs              # 화면 dist/ · wrangler.toml(JS·Rust) 의미 대조
 *   node test/config-baseline-test.mjs --dry-run    # + wrangler deploy --dry-run 의 바인딩 목록 대조(JS·Rust — Rust 는 빌드가 돈다)
 *   TC_BASELINE_REF=<커밋> node test/config-baseline-test.mjs
 *
 * 기준 판은 운영 반영본 v1.0.0(949b70c) — 운영값이 아직 코드 안에 있던 마지막 판이다.
 *   · 화면: 실제 Pages 빌드(scripts/build-pages.mjs)의 dist/ 파일 하나하나가 기준 판 deploy/ 의 같은 파일과 **바이트까지** 같다.
 *           (version.json 은 빌드가 커밋 해시로 새로 만드는 파일이라 모양만 본다.)
 *   · 서버: 생성한 wrangler.toml · wrangler.rust.toml 을 wrangler 자신의 해석기로 읽은 결과가 기준 판 파일과 같다(주석·순서 무관).
 *   · --dry-run: wrangler 가 찍는 "바인딩 목록" 이 기준 판 설정과 같다.
 * 기준 커밋이 없거나(얕은 클론·공개 저장소) config/deploy.json 이 없으면 건너뛴다.
 * 이 시험은 이행 증명용이라 npm test 사슬에 넣지 않았다 — deploy/ 를 일부러 고친 뒤에는 기준 판을 새 운영 반영본으로 옮겨 돌린다.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { REAL_CONFIG, loadConfig, renderWrangler, renderIndexHtml, renderHeaders } from "../scripts/tc-config.mjs";
import { buildDist } from "./rendered-index-_harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = path.join(ROOT, "backend-base/worker");
const REF = process.env.TC_BASELINE_REF || "949b70c";
const DRY = process.argv.includes("--dry-run");
const skip = (why) => { console.log(`config-baseline: 건너뜀 — ${why}`); process.exit(0); };
if (!fs.existsSync(REAL_CONFIG)) skip("config/deploy.json 없음");
if (spawnSync("git", ["cat-file", "-e", REF + "^{commit}"], { cwd: ROOT }).status !== 0) skip(`기준 커밋 ${REF} 가 없다`);
const show = (p) => execFileSync("git", ["show", `${REF}:${p}`], { cwd: ROOT, maxBuffer: 512 << 20 });
const cfg = loadConfig();

let pass = 0, fail = 0;
const ok = (label, fn) => { try { fn(); pass++; console.log("  ✓ " + label); } catch (e) { fail++; console.log("  ✗ " + label + "\n      " + e.message.split("\n")[0]); } };
const section = (t) => console.log("\n▌" + t);

const SCREEN_CHANGED = new Set(["index.html", "sw.js", "wasm/tc-web.js"]);   /* 2026-11-11 같은 주 보강 화면 변경 — 아래 주석 */
section(`1. 화면 — dist/ 가 ${REF} 의 deploy/ 와 바이트까지 같다`);
const built = buildDist(REAL_CONFIG);
try {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  const files = walk(built.dist).map((f) => path.relative(built.dist, f)).sort();
  ok(`dist/ 파일 ${files.length}개`, () => assert.ok(files.includes("index.html") && files.includes("_headers") && files.length >= 15));
  for (const f of files) {
    if (f === "version.json") {
      ok("version.json — 빌드가 만드는 판 표시(모양만)", () => assert.match(fs.readFileSync(path.join(built.dist, f), "utf8"), /^\{"version":"[^"]+","commit":"[^"]+"\}\n$/));
      continue;
    }
    /* ★ 2026-11-11 같은 주 보강(w19-makeup) — 화면을 일부러 고친 파일 셋은 기준 판과 바이트 대조에서 뺀다.
       이 시험은 "설정 분리가 운영 반영본(949b70c)을 바꾸지 않았다" 는 이행 증명이라 기준 판을 옮기지 않는다.
       대신 그 셋은 "dist = 지금 deploy/ 원본을 설정으로 채운 것" 인지 본다(설정 채우기가 화면 변경과 무관하게 맞는지). */
    if (SCREEN_CHANGED.has(f)) {
      const src = fs.readFileSync(path.join(ROOT, "deploy", f));
      const want = f === "index.html" ? Buffer.from(renderIndexHtml(src.toString("utf8"), cfg)) : src;
      ok(`${f} — 화면 변경(보강)이라 기준 판 대조 제외 · dist = 지금 원본(+설정)`, () => assert.ok(Buffer.compare(fs.readFileSync(path.join(built.dist, f)), want) === 0, "바이트가 다르다"));
      continue;
    }
    ok(`${f} 동일`, () => assert.ok(Buffer.compare(fs.readFileSync(path.join(built.dist, f)), show("deploy/" + f)) === 0, "바이트가 다르다"));
  }
} finally { built.cleanup(); }
ok("기준 판 원본은 채우기를 다시 거쳐도 그대로다(자리 찾기가 기준 판 구조와 맞다)", () => {
  const idx = show("deploy/index.html").toString("utf8"), hdr = show("deploy/_headers").toString("utf8");
  assert.equal(renderIndexHtml(idx, cfg), idx); assert.equal(renderHeaders(hdr, cfg), hdr);
});

section(`2. 서버 — 생성한 wrangler 설정의 해석 결과가 ${REF} 와 같다`);
const require = createRequire(path.join(WORKER, "package.json"));
const wrangler = await import(pathToFileURL(require.resolve("wrangler")).href);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-wr-"));
const parse = (text, name) => { const f = path.join(tmp, name); fs.writeFileSync(f, text); return wrangler.experimental_readRawConfig({ config: f }).rawConfig; };
for (const [impl, file] of [["js", "wrangler.toml"], ["rust", "wrangler.rust.toml"]]) {
  ok(`${file} (${impl}) — 이름·바인딩·vars·build 전부 같다`, () => {
    const mine = parse(renderWrangler(cfg, impl), "mine-" + file), base = parse(show("backend-base/worker/" + file).toString("utf8"), "base-" + file);
    assert.ok(Object.keys(base).length > 5, "기준 판 해석 실패");
    assert.deepEqual(mine, base);
  });
}

if (DRY) {
  section("3. wrangler deploy --dry-run 바인딩 목록(JS·Rust)");
  /* 출력에서 "Your Worker has access to the following bindings:" 표만 떼어 비교한다. 기준 설정은 같은 폴더에 임시 이름으로 둔다(main 상대경로). */
  const bindings = (conf) => {
    const r = spawnSync("npx", ["--no-install", "wrangler", "deploy", "-c", conf, "--dry-run", "--outdir", path.join(tmp, "out-" + path.basename(conf))],
      { cwd: WORKER, encoding: "utf8", maxBuffer: 64 << 20, env: { ...process.env, PATH: `/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${os.homedir()}/.cargo/bin:${process.env.PATH}` } });
    const out = (r.stdout || "") + (r.stderr || "");
    const at = out.indexOf("following bindings");
    if (r.status !== 0 || at < 0) throw new Error(`dry-run 실패(${conf}): ` + out.slice(-300));
    return out.slice(at).split("\n").filter((l) => l.startsWith("env.")).map((l) => l.trimEnd()).join("\n");
  };
  for (const [impl, file] of [["js", "wrangler.toml"], ["rust", "wrangler.rust.toml"]]) {
    const baseFile = `.baseline-${file}`;
    fs.writeFileSync(path.join(WORKER, baseFile), show("backend-base/worker/" + file));
    fs.writeFileSync(path.join(WORKER, file), renderWrangler(cfg, impl));
    try {
      ok(`${impl} 바인딩 목록 같음`, () => {
        const a = bindings(file), b = bindings(baseFile);
        assert.ok(a.includes("CONTROL") && a.length > 50, "바인딩 목록을 못 읽었다");
        assert.equal(a, b);
      });
    } finally { fs.rmSync(path.join(WORKER, baseFile), { force: true }); }
  }
}
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\nconfig-baseline(${REF}): ${pass} 통과 · ${fail} 실패`);
process.exit(fail ? 1 : 0);
