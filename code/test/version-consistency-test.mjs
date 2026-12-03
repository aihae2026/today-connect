/* 오늘의연결 — 판 번호 일치 시험 (2026-11-04)
 *
 * 판 번호의 원본은 저장소 루트 VERSION 한 줄뿐이다. 아래 사본이 모두 같은 값인지 본다.
 *   · package.json(루트 · backend-base/worker · agent)과 각 package-lock.json 의 루트 version
 *       → 워커 /api/health 의 version, agent --version 이 이 값을 쓴다
 *   · rust/Cargo.toml · rust/wasm/Cargo.toml 의 [workspace.package] version
 *       → Rust 워커 /api/health, todaysconnection-sync · todaysconnection-local --version 이 이 값을 쓴다
 *   · CHANGELOG.md 에 이 판의 칸(## [x.y.z])이 있다
 * 판을 올릴 때는 scripts/release/cut-release.sh <새판> 이 전부를 한 번에 고친다.
 *
 * 실행: node test/version-consistency-test.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

let fail = 0;
const ok = (label, cond, detail = "") => {
  if (cond) console.log("  ✓ " + label);
  else { fail++; console.log("  ✗ " + label + (detail ? "  → " + detail : "")); }
};

const V = read("VERSION").trim();
ok(`VERSION 은 x.y.z 한 줄("${V}")`, /^\d+\.\d+\.\d+$/.test(V) && read("VERSION") === V + "\n", JSON.stringify(read("VERSION")));

for (const dir of [".", "backend-base/worker", "agent"]) {
  const pkg = JSON.parse(read(path.join(dir, "package.json")));
  ok(`${dir}/package.json version = ${V}`, pkg.version === V, pkg.version);
  const lockPath = path.join(dir, "package-lock.json");
  if (fs.existsSync(path.join(ROOT, lockPath))) {
    const lock = JSON.parse(read(lockPath));
    ok(`${lockPath} 루트 version = ${V}`, lock.version === V && lock.packages?.[""]?.version === V, `${lock.version} / ${lock.packages?.[""]?.version}`);
  }
}

for (const toml of ["rust/Cargo.toml", "rust/wasm/Cargo.toml"]) {
  const src = read(toml);
  const sec = src.slice(src.indexOf("[workspace.package]"));
  const m = sec.match(/^version\s*=\s*"([^"]+)"/m);
  ok(`${toml} [workspace.package] version = ${V}`, src.includes("[workspace.package]") && m && m[1] === V, m && m[1]);
}

const cl = read("CHANGELOG.md");
ok("CHANGELOG.md 에 ## [Unreleased] 칸이 있다", /^## \[Unreleased\]/m.test(cl));
ok(`CHANGELOG.md 에 ## [${V}] 칸이 있다`, new RegExp(`^## \\[${V.replace(/\./g, "\\.")}\\]`, "m").test(cl));

console.log(fail ? `\n판 번호 일치: ${fail}건 실패` : `\n판 번호 일치: 통과 — 모두 ${V}`);
process.exit(fail ? 1 : 0);
