/*
 * 운영 설정 한 곳 — config/deploy.json 을 읽어 운영값이 들어가는 파일을 만든다(2026-11-05, 오픈소스 보완 A).
 *
 *   config/deploy.json          실제 값. 비공개 정본에만 추적한다(공개본 추출 때 뺀다).
 *   config/deploy.example.json  자리표시 예시. 공개본에 싣는다.
 *   TC_CONFIG=<경로>            다른 설정 파일을 쓸 때(시험·예시 빌드).
 *
 * 무엇을 만드나
 *   화면  deploy/index.html · deploy/_headers 는 **예시 값이 든 원본**이다(그대로 띄워도 돈다 — 로컬은 localApiBase 를 쓴다).
 *         build-pages.mjs 가 아래 SLOTS 자리만 설정 값으로 바꿔 dist/ 에 쓴다. 그 밖의 바이트는 한 글자도 건드리지 않는다.
 *         → 새 파일이 생기지 않으므로 서비스워커 셸 목록·SHELL_CACHE 는 그대로다.
 *   서버  backend-base/worker/wrangler.toml · wrangler.rust.toml 을 통째로 만든다(git 에 올리지 않는다).
 *         예시 설정으로 만든 것이 wrangler.toml.example 이다(시험이 같은지 본다).
 *
 * 명령
 *   node scripts/tc-config.mjs wrangler            wrangler.toml · wrangler.rust.toml 생성
 *   node scripts/tc-config.mjs wrangler-example    wrangler.toml.example 갱신(예시 설정으로)
 *   node scripts/tc-config.mjs render-index        표준입력의 index.html 을 설정 값으로 바꿔 표준출력에
 *   node scripts/tc-config.mjs get <a.b.c>         값 하나(셸 스크립트용). tenant-dbs · tenant-slugs · api-origin 도 받는다
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const REAL_CONFIG = path.join(ROOT, "config/deploy.json");
export const EXAMPLE_CONFIG = path.join(ROOT, "config/deploy.example.json");

/* 설정 고르기 — TC_CONFIG > config/deploy.json. 없으면 멈춘다(예시 값으로 운영 빌드가 조용히 나가지 않게).
   시험만 allowExample 로 예시에 떨어질 수 있다. */
export function configPath({ allowExample = false } = {}) {
  if (process.env.TC_CONFIG) return path.resolve(process.env.TC_CONFIG);
  if (fs.existsSync(REAL_CONFIG)) return REAL_CONFIG;
  if (allowExample) return EXAMPLE_CONFIG;
  throw new Error("config/deploy.json 이 없습니다 — config/deploy.example.json 을 복사해 값을 채우십시오(docs/self-hosting.md). 예시로 빌드하려면 TC_CONFIG=config/deploy.example.json");
}

export function loadConfig(opts) {
  const file = configPath(opts);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  validate(cfg, file);
  return cfg;
}

export const bindingOf = (slug) => "DB_" + slug.toUpperCase().replace(/-/g, "_");
export const uiSlugs = (cfg) => cfg.tenants.filter((t) => t.ui).map((t) => t.slug);

function validate(cfg, file) {
  const need = (cond, what) => { if (!cond) throw new Error(`${file}: ${what}`); };
  const w = cfg.web || {};
  for (const k of ["appOrigin", "apiBase", "devDomain"]) need(typeof w[k] === "string" && w[k], `web.${k} 가 비었습니다`);
  need(w.clientIds && ["ms", "google", "naver"].every((k) => typeof w.clientIds[k] === "string"), "web.clientIds.{ms,google,naver} 는 문자열(비우면 버튼 꺼짐)");
  need(Array.isArray(cfg.tenants), "tenants 는 배열");
  for (const t of cfg.tenants) {
    need(/^[a-z0-9][a-z0-9-]*$/.test(t.slug || ""), `tenants[].slug 는 소문자·숫자·하이픈: ${t.slug}`);
    need(t.d1 && t.d1.name && t.d1.id, `tenants[${t.slug}].d1.name·id`);
  }
  const k = cfg.worker || {};
  need(k.name && k.analysisService && k.control && k.control.name && k.control.id && k.vars, "worker.{name,analysisService,control,vars}");
}

/* ── 화면: 자리(슬롯) 바꾸기 ─────────────────────────────────────────────
   자리마다 정규식(값은 둘째 묶음)과 "몇 번 나와야 하나" 를 둔다. 횟수가 다르면 빌드를 멈춘다 —
   원본 구조가 바뀌어 자리를 못 찾는 날 조용히 예시 값으로 배포되지 않게. */
const q = (s) => JSON.stringify(s);
function block(html) {
  const a = html.indexOf("const TC_DEPLOY_CONFIG = (() => {");
  const b = a < 0 ? -1 : html.indexOf("})();", a);
  if (a < 0 || b < 0) throw new Error("index.html 에서 TC_DEPLOY_CONFIG 블록을 찾지 못했습니다");
  return [a, b];
}
function replaceSlot(text, re, value, times, label) {
  let n = 0;
  const out = text.replace(re, (_m, pre, _old, post) => { n++; return pre + value + post; });
  if (times === "+" ? n < 1 : n !== times) throw new Error(`자리 "${label}" 가 ${n}번 나왔습니다(기대 ${times})`);
  return out;
}
export function renderIndexHtml(html, cfg) {
  const w = cfg.web, slugs = uiSlugs(cfg);
  html = replaceSlot(html, /(dataset\.tenantUi = \/\^\()([^)]*)(\)\$\/)/g, slugs.join("|"), 1, "tenantUi 정규식");
  html = replaceSlot(html, /(html:is\()((?:\[data-tenant-ui="[^"]*"\],?)*)(\))/g, slugs.map((s) => `[data-tenant-ui="${s}"]`).join(","), "+", "꾸밈 CSS 선택자");
  html = replaceSlot(html, /(같은 오리진\()([^)]*)(\)이라)/g, new URL(w.appOrigin).host, 1, "주석 속 화면 호스트");
  const [a, b] = block(html);
  let blk = html.slice(a, b);
  blk = replaceSlot(blk, /(const appOrigin = )("[^"]*")(;)/g, q(w.appOrigin), 1, "appOrigin");
  blk = replaceSlot(blk, /(apiBase: )("[^"]*")(,)/g, q(w.apiBase), 1, "apiBase");
  for (const k of ["ms", "google", "naver"]) blk = replaceSlot(blk, new RegExp(`(\\n      ${k}: )("[^"]*")(,)`, "g"), q(w.clientIds[k]), 1, "clientIds." + k);
  blk = replaceSlot(blk, /(devDomain: )("[^"]*")(,)/g, q(w.devDomain), 1, "devDomain");
  return html.slice(0, a) + blk + html.slice(b);
}
export function renderHeaders(text, cfg) {
  const api = new URL(cfg.web.apiBase).origin;
  text = replaceSlot(text, /(img-src 'self' data: blob: )(\S+)(;)/g, api, 1, "CSP img-src API");
  text = replaceSlot(text, /(connect-src 'self' )(\S+)( https:\/\/login\.microsoftonline\.com)/g, api, 1, "CSP connect-src API");
  return text;
}
/* build-pages 가 부른다 — deploy/ 의 이 파일들만 설정을 거친다. */
export const RENDERED = { "index.html": renderIndexHtml, "_headers": renderHeaders };

/* ── 서버: wrangler.toml ──────────────────────────────────────────────── */
export function renderWrangler(cfg, impl = "js") {
  const k = cfg.worker, w = cfg.web, s = (v) => JSON.stringify(String(v));
  const vars = {
    VAPID_PUBLIC_KEY: k.vars.VAPID_PUBLIC_KEY, VAPID_SUBJECT: k.vars.VAPID_SUBJECT,
    ENTRA_CLIENT_ID: w.clientIds.ms, DEV_ENTRA_TENANT_ID: k.vars.DEV_ENTRA_TENANT_ID,
    GOOGLE_CLIENT_ID: w.clientIds.google, NAVER_CLIENT_ID: w.clientIds.naver,
    DEV_EMAIL_DOMAIN: w.devDomain, DEV_RESERVED_DOMAINS: k.vars.DEV_RESERVED_DOMAINS,
    CORS_ALLOWED_ORIGINS: k.vars.CORS_ALLOWED_ORIGINS,
  };
  const L = [];
  L.push(`# ★ 생성 파일 — 손으로 고치지 말 것. 원본은 config/deploy.json, 생성은 node scripts/tc-config.mjs wrangler`);
  L.push(`#   (scripts/release/*.sh 와 이 폴더의 npm 스크립트가 wrangler 를 부르기 전에 저절로 다시 만든다.) 설명은 docs/self-hosting.md.`);
  L.push(`#   비밀값(SESSION_JWT_SECRET · NAME_KEK · SENS_KEK · VAPID_PRIVATE_JWK · NAVER_CLIENT_SECRET)은 여기 없다 — wrangler secret put.`);
  L.push(`name = ${s(k.name)}`);
  if (impl === "rust") L.push(`# Rust(workers-rs) 판 — 바인딩·변수는 wrangler.toml 과 같고 main·[build] 만 다르다.`);
  L.push(`main = ${s(impl === "rust" ? "../../rust/wasm/tc-worker/build/index.js" : "src/index.js")}`);
  L.push(`compatibility_date = "2026-08-28"`, ``);
  L.push(`# 분석 워커(backend-base/analysis-worker/wrangler.toml 의 name)를 먼저 배포한다.`);
  L.push(`[[services]]`, `binding = "ANALYSIS"`, `service = ${s(k.analysisService)}`, ``);
  L.push(`[observability]`, `enabled = true`, ``);
  L.push(`# 기관마다 별도 D1. 바인딩 이름 = DB_<기관 주소 대문자, 하이픈은 밑줄>(worker/src/db.js dbFor). 없으면 503 — 기본 DB 는 두지 않는다.`);
  for (const t of cfg.tenants) {
    L.push(`[[d1_databases]]`, `binding = ${s(bindingOf(t.slug))}`, `database_name = ${s(t.d1.name)}`, `database_id = ${s(t.d1.id)}`, ``);
  }
  L.push(`# 공용 컨트롤 DB — 기관 목록·관리자·동기화 키(참여자 데이터 없음).`);
  L.push(`[[d1_databases]]`, `binding = "CONTROL"`, `database_name = ${s(k.control.name)}`, `database_id = ${s(k.control.id)}`, ``);
  L.push(`# 강사 코드 대입 방어 속도 제한. period 는 10 만 쓴다(60 은 적용되지 않는 것을 실측).`);
  L.push(`[[unsafe.bindings]]`, `name = "CODE_RL_IP"`, `type = "ratelimit"`, `namespace_id = ${s(k.rateLimitNamespaceId || "1001")}`, `simple = { limit = 10, period = 10 }`, ``);
  L.push(`# 비밀이 아닌 설정값. CORS_ALLOWED_ORIGINS 에 없는 화면 주소에서는 API 호출이 전부 실패한다.`);
  L.push(`[vars]`);
  for (const [key, v] of Object.entries(vars)) L.push(`${key} = ${s(v ?? "")}`);
  if (impl === "rust") L.push(``, `[build]`, `command = "cd ../../rust/wasm/tc-worker && ~/.cargo-tools/wb087/bin/worker-build --release"`);
  return L.join("\n") + "\n";
}
export const WORKER_DIR = path.join(ROOT, "backend-base/worker");
export function writeWrangler(cfg, dir = WORKER_DIR) {
  fs.writeFileSync(path.join(dir, "wrangler.toml"), renderWrangler(cfg, "js"));
  fs.writeFileSync(path.join(dir, "wrangler.rust.toml"), renderWrangler(cfg, "rust"));
}

/* ── 명령줄 ───────────────────────────────────────────────────────────── */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, arg] = process.argv.slice(2);
  try {
    if (cmd === "wrangler") {
      writeWrangler(loadConfig());
    } else if (cmd === "wrangler-example") {
      const ex = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG, "utf8"));
      fs.writeFileSync(path.join(WORKER_DIR, "wrangler.toml.example"), renderWrangler(ex, "js"));
    } else if (cmd === "render-index") {
      process.stdout.write(renderIndexHtml(fs.readFileSync(0, "utf8"), loadConfig()));
    } else if (cmd === "get") {
      const cfg = loadConfig();
      const out = arg === "tenant-dbs" ? cfg.tenants.map((t) => bindingOf(t.slug)).join(" ")
        : arg === "tenant-slugs" ? cfg.tenants.map((t) => t.slug).join(" ")
        : arg === "api-origin" ? new URL(cfg.web.apiBase).origin
        : String(arg.split(".").reduce((o, k) => (o == null ? undefined : o[k]), cfg) ?? "");
      process.stdout.write(out + "\n");
    } else {
      console.error("사용법: node scripts/tc-config.mjs wrangler | wrangler-example | render-index | get <키>");
      process.exit(2);
    }
  } catch (e) { console.error("tc-config: " + e.message); process.exit(1); }
}
