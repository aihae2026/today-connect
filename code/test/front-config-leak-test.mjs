/*
 * 운영값 누출 시험(2026-11-05, 오픈소스 보완 A) — **예시 설정**(config/deploy.example.json)으로 만든 결과물 전체에
 * 우리 운영값이 한 글자도 없는지 본다. 공개 저장소에는 예시 설정만 실린다.
 *
 * 운영값 목록은 이 파일에 적지 않는다 — config/deploy.json(비공개 정본에만 있다)에서 읽는다:
 *   · 모든 문자열 값(주소는 호스트로) — 예시 설정의 값에 들어 있는 것(워커 이름·localhost 처럼 공용인 것)은 뺀다
 *   · private.leakMarkers(조직 이름 조각 등)
 *   · 꾸밈을 켠 기관 주소(ui: true)가 tenantUi 정규식·data-tenant-ui 선택자에 들어 있지 않은지
 * config/deploy.json 이 없으면(공개 저장소) 대조할 것이 없어 건너뛴다.
 *
 * 보는 것: 예시 설정으로 돌린 Pages 빌드 dist/ 의 글 파일 전부 · 예시로 만든 wrangler.toml(JS·Rust) ·
 *          wrangler.toml.example · config/deploy.example.json · deploy/index.html · deploy/_headers(예시 값 원본).
 *          zip·글꼴·그림은 압축된 바이트라 글자 대조가 의미 없어 뺀다(zip 안은 2026-11-05 unzip 으로 따로 확인했다).
 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { REAL_CONFIG, EXAMPLE_CONFIG, renderWrangler, uiSlugs } from "../scripts/tc-config.mjs";
import { buildDist } from "./rendered-index-_harness.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (!fs.existsSync(REAL_CONFIG)) { console.log("front-config-leak: config/deploy.json 없음 — 대조할 운영값이 없어 건너뜀"); process.exit(0); }
const real = JSON.parse(fs.readFileSync(REAL_CONFIG, "utf8"));
const example = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG, "utf8"));

/* 운영값 표식 — 경로를 정해 뽑는다(예시와 겹치는지로 거르지 않는다: 예시에 운영값이 섞이면 그 순간 놓치게 된다).
   워커 이름·분석 워커 이름·D1 이름·속도 제한 번호·localhost 는 제품 공용 이름이라 뺀다. 주소는 호스트로 본다. */
const host = (v) => { try { return new URL(v).host; } catch { return v; } };
const list = (v) => String(v || "").split(",").map((x) => host(x.trim())).filter((x) => x && !/^(localhost|127\.0\.0\.1)(:|$)/.test(x));
const w = real.web, k = real.worker;
const markers = new Set([
  ...list(w.appOrigin), ...list(w.apiBase), ...list(w.pagesDevOrigin), w.devDomain, ...Object.values(w.clientIds),
  ...real.tenants.map((t) => t.d1.id), k.control.id,
  ...Object.entries(k.vars).flatMap(([key, v]) => key.startsWith("//") ? [] : list(v)),
  ...(real.private?.leakMarkers || []),
].filter((m) => typeof m === "string" && m.length >= 4));
void example;
const uiReal = uiSlugs(real);

let pass = 0;
const ok = (label, fn) => { fn(); pass++; console.log("  ✓ " + label); };
ok(`운영값 표식을 설정에서 읽었다(${markers.size}개 · 꾸밈 기관 ${uiReal.length}곳)`, () => assert.ok(markers.size >= 10 && uiReal.length >= 1));

const targets = new Map();   /* 이름 → 글 */
const built = buildDist(EXAMPLE_CONFIG);
try {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(built.dist)) {
    if (/\.(zip|woff2|png)$/.test(f)) continue;
    targets.set("dist/" + path.relative(built.dist, f), fs.readFileSync(f, "utf8"));
  }
} finally { built.cleanup(); }
targets.set("wrangler.toml(예시 생성)", renderWrangler(example, "js"));
targets.set("wrangler.rust.toml(예시 생성)", renderWrangler(example, "rust"));
for (const f of ["backend-base/worker/wrangler.toml.example", "config/deploy.example.json", "deploy/index.html", "deploy/_headers"])
  targets.set(f, fs.readFileSync(path.join(ROOT, f), "utf8"));
ok(`대상 ${targets.size}개(dist/ 글 파일 포함)`, () => assert.ok(targets.has("dist/index.html") && targets.has("dist/_headers")));

for (const [name, text] of targets) {
  ok(`${name} 에 운영값 없음`, () => {
    const hit = [...markers].filter((m) => text.includes(m));
    assert.deepEqual(hit.map((m) => m.slice(0, 6) + "…"), [], `${name} 에 운영값이 있다`);
    for (const s of uiReal) {
      assert.ok(!text.includes(`[data-tenant-ui="${s}"]`), `${name}: /${s} 꾸밈 선택자`);
      const m = text.match(/dataset\.tenantUi = \/\^\(([^)]*)\)\$\//);
      assert.ok(!m || !m[1].split("|").includes(s), `${name}: /${s} 꾸밈 정규식`);
    }
  });
}
ok("wrangler.toml.example 은 예시 설정으로 만든 것과 같다(node scripts/tc-config.mjs wrangler-example)", () =>
  assert.equal(targets.get("backend-base/worker/wrangler.toml.example"), targets.get("wrangler.toml(예시 생성)")));

console.log(`\nfront-config-leak: ${pass} 통과`);
