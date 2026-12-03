/*
 * 배포 설정 블록 시험 — 2026-10-29 신규(오픈소스 재사용 보완).
 *
 * 지키려는 것:
 *   1. 운영 값(API 주소·화면 주소·OAuth client ID·개발자 도메인)은 deploy/index.html 의 TC_DEPLOY_CONFIG
 *      **한 곳에만** 글자로 있다. 다른 기관은 그 블록만 바꾸면 된다(docs/self-hosting.md).
 *   2. 화면은 그 블록을 읽어 예전과 같은 값으로 돈다 — API_BASE · PROVIDERS.*.clientId · REGISTERED_ORIGINS · DEV_DOMAIN.
 *   3. 화면 값과 서버 값(backend-base/worker/wrangler.toml [vars])이 서로 맞다 — 한쪽만 바꾸면 여기서 깨진다.
 *   4. 결석 알림 미리보기의 발신 표시는 지금 기관 이름이다(특정 기관명을 박아 두지 않는다).
 *
 * 값 자체는 이 파일에 다시 적지 않는다(셋째 사본을 만들지 않기 위해) — 블록과 wrangler.toml 을 서로 대조한다.
 *
 * 2026-11-05 — 운영값의 원본은 config/deploy.json 이 됐다(scripts/tc-config.mjs). deploy/index.html 은 예시 값 원본이고
 * 빌드가 자리를 채운다. 그래서 여기서는 "채운 index.html" 과 "같은 설정으로 만든 wrangler.toml" 을 대조한다
 * (설정이 없으면 예시 설정 — 공개본에서도 돈다).
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const require = createRequire(path.join(ROOT, "backend-base/package.json"));
const { JSDOM, VirtualConsole } = require("jsdom");
import { renderedIndex, CONFIG } from "./rendered-index-_harness.mjs";
import { renderWrangler } from "../scripts/tc-config.mjs";
const html = renderedIndex();
const toml = renderWrangler(CONFIG, "js");

let pass = 0;
const ok = (label, fn) => { fn(); pass++; console.log("  ✓ " + label); };
const section = (t) => console.log("\n▌" + t);

const BRIDGE = `<script>window.__cfg = () => ({ cfg: TC_DEPLOY_CONFIG, api: API_BASE, dev: DEV_DOMAIN,
  ids: Object.fromEntries(Object.entries(PROVIDERS).map(([k, p]) => [k, p.clientId])), origins: REGISTERED_ORIGINS,
  preview: (inst) => { ME = inst ? { email: "a@x", institution: inst } : null;
    return pushPreview({ name: "노래교실", cur: 0, dates: ["2026-10-29"], rows: [{ name: "가나다", hist: ["결석"] }] }); } });</script>`;

function open(url) {
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(html + BRIDGE, {
    url, runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      IMPL.win(w);
      w.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      w.scrollTo = () => {};
      w.fetch = () => new Promise(() => {});
    },
  });
  return dom.window.__cfg();
}

const prod = open("https://example.invalid/sample");
const cfg = prod.cfg;

section("1. 운영 값은 설정 블록 한 곳에만 있다");
const literals = [cfg.apiBase, cfg.appOrigin, cfg.devDomain, ...Object.values(cfg.clientIds).filter(Boolean)];
ok("블록에 값이 채워져 있다", () => assert.ok(cfg.apiBase && cfg.appOrigin && cfg.devDomain && literals.length >= 3));
const blockStart = html.indexOf("const TC_DEPLOY_CONFIG");
const blockEnd = html.indexOf("})();", blockStart);
for (const v of literals) {
  ok(`"${v.slice(0, 12)}…" 는 index.html 에 글자로 정확히 한 번, 그 자리는 설정 블록`, () => {
    const quoted = JSON.stringify(v);
    assert.equal(html.split(quoted).length - 1, 1, quoted);
    const at = html.indexOf(quoted);
    assert.ok(at > blockStart && at < blockEnd, "블록 밖: " + at);
  });
}
ok("블록 위 주석이 self-hosting 문서를 가리킨다", () =>
  assert.match(html.slice(Math.max(0, blockStart - 1500), blockStart), /직접 운영하는 기관은 이 값을 바꾼다 — docs\/self-hosting\.md/));
ok("docs/self-hosting.md 가 있다", () => assert.ok(fs.existsSync(path.join(ROOT, "docs/self-hosting.md"))));

section("2. 화면은 블록을 읽어 예전과 같은 자리에 쓴다");
ok("운영 호스트의 API_BASE = apiBase", () => assert.equal(prod.api, cfg.apiBase));
ok("localhost 의 API_BASE = localApiBase", () => assert.equal(open("http://localhost:8787/sample").api, cfg.localApiBase));
ok("127.0.0.1 의 API_BASE = localApiBase", () => assert.equal(open("http://127.0.0.1:8787/sample").api, cfg.localApiBase));
/* jsdom 창의 객체라 프로토타입이 달라 deepEqual 대신 JSON 으로 비교한다. */
ok("PROVIDERS 의 clientId 셋 = clientIds", () => assert.equal(JSON.stringify(prod.ids), JSON.stringify(cfg.clientIds)));
ok("REGISTERED_ORIGINS = registeredOrigins (셋 다 appOrigin 포함)", () => {
  assert.equal(prod.origins, cfg.registeredOrigins);
  for (const k of ["ms", "google", "naver"]) assert.ok(cfg.registeredOrigins[k].includes(cfg.appOrigin), k);
});
ok("DEV_DOMAIN = devDomain", () => assert.equal(prod.dev, cfg.devDomain));
ok("설정은 얼려 있다(화면 코드가 실수로 바꾸지 못한다)", () => assert.ok(Object.isFrozen(cfg) && Object.isFrozen(cfg.clientIds)));

section("3. 화면 값과 서버 wrangler.toml [vars] 가 맞다");
const vars = toml.slice(toml.indexOf("\n[vars]"));
const v = (k) => (vars.match(new RegExp(`^${k}\\s*=\\s*"([^"]*)"`, "m")) || [])[1];
ok("ENTRA_CLIENT_ID = clientIds.ms", () => assert.equal(v("ENTRA_CLIENT_ID"), cfg.clientIds.ms));
ok("GOOGLE_CLIENT_ID = clientIds.google", () => assert.equal(v("GOOGLE_CLIENT_ID"), cfg.clientIds.google));
ok("NAVER_CLIENT_ID = clientIds.naver", () => assert.equal(v("NAVER_CLIENT_ID"), cfg.clientIds.naver));
ok("DEV_EMAIL_DOMAIN = devDomain", () => assert.equal(v("DEV_EMAIL_DOMAIN"), cfg.devDomain));
ok("CORS_ALLOWED_ORIGINS 에 appOrigin 이 있다", () => assert.ok(v("CORS_ALLOWED_ORIGINS").split(",").includes(cfg.appOrigin)));
ok("apiBase 가 workers.dev 면 Worker 이름이 호스트의 첫 조각이다", () => {
  if (!new URL(cfg.apiBase).hostname.endsWith(".workers.dev")) return;   /* 커스텀 도메인이면 대조할 것이 없다 */
  assert.equal(new URL(cfg.apiBase).hostname.split(".")[0], (toml.match(/^name\s*=\s*"([^"]+)"/m) || [])[1]);
});

section("4. 결석 알림 미리보기 발신 표시");
ok("지금 기관 이름이 발신 표시로 나온다", () => {
  const out = prod.preview({ name: "새싹복지관", domain: "x.example" });
  assert.equal((out.match(/\[새싹복지관\]/g) || []).length, 2);
});
ok("기관 이름이 HTML 로 해석되지 않는다", () => assert.match(prod.preview({ name: "<b>가</b>" }), /\[&lt;b&gt;가&lt;\/b&gt;\]/));
ok("기관을 모르면 일반 문구", () => assert.equal((prod.preview(null).match(/\[기관명\]/g) || []).length, 2));
ok("특정 기관명이 발신 표시로 박혀 있지 않다", () => assert.doesNotMatch(html, /smsfrom">\[[^$]/));

section("5. 개발자 화면 참고표에 비공개 저장소·운영 DB 이름이 없다");
const repoFn = html.slice(html.indexOf("function renderRepoInfo"), html.indexOf("/* ── 기능 설명 ── */"));
ok("저장소 주소·(private) 표기가 없다", () => assert.doesNotMatch(repoFn, /github\.com|\(private\)/));
ok("운영 D1 이름이 없다", () => assert.doesNotMatch(repoFn, /todaysconnection-pwa-control|기관 todaysconnection-pwa/));
ok("라이브 주소는 설정 블록에서 읽는다", () => assert.match(repoFn, /TC_DEPLOY_CONFIG\.appOrigin/));

console.log(`\nfront-deploy-config: ${pass} 통과`);
