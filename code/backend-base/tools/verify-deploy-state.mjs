/*
 * 라이브 배포 상태 실측 — "문서에 뭐라고 적혀 있든, 지금 서버에 실제로 무엇이 떠 있는가".
 *
 * 왜 필요한가 — 2026-09-02 사고. 인수인계 문서에는 "2026-09-01 변경은 전부 미배포·미커밋"
 * 이라고 적혀 있었지만 커밋은 되어 있었다. 그래서 "커밋이 됐으면 배포도 됐겠지" 라고 넘겨짚고
 * 프론트만 올렸는데, 워커는 2026-08-31 판 그대로였다. 새 프론트가 부르는
 * `/api/public/:slug/classes` 가 워커에 없어 404 였고, 강사는 네이버 로그인을 마치고도
 * 화면에 들어가지 못했다.
 *
 * 문서는 늙는다. 사람의 기억은 더 빨리 늙는다. 이 도구는 둘 다 읽지 않고 **살아 있는 서버에
 * 직접 물어본다.** 기대 목록도 손으로 적지 않고 `worker/src/*.js` 를 그때그때 파싱해 만든다 —
 * 목록을 박아 두면 소스가 바뀐 날부터 이 도구 자신이 거짓말을 하게 되기 때문이다.
 *
 * 확인하는 것
 *   1. 워커 헬스체크(/api/health)
 *   2. 소스에 선언된 라우트가 라이브 워커에 실제로 있는가 (401 과 404 를 구분한다 — 아래 ★)
 *   3. 프론트가 부르는 경로가 라이브 워커에 다 있는가  ← 이번 사고가 정확히 이 항목이다
 *   4. 라이브 프론트 HTML 이 `deploy/index.html` 과 같은가 (배포 누락·되돌림 탐지)
 *   5. 작업트리가 저장소와 같은가 — 라이브는 `git push` 로만 나가므로 이것이 새 불변 규칙이다
 *
 * 읽기 전용이다. 배포하지 않고, 상태를 바꿀 수 있는 요청은 원칙적으로 부르지 않는다(§안전규칙).
 *
 * 실행: cd backend-base && node tools/verify-deploy-state.mjs [API_BASE] [FRONT_BASE]
 *   인자를 생략하면 설정(config/deploy.json, 또는 TC_CONFIG 가 가리키는 파일)의 web.apiBase · web.appOrigin.
 *   둘 다 없으면 아무 데도 요청하지 않고 안내만 찍은 뒤 종료코드 2 로 끝난다.
 * 문제가 하나라도 있으면 종료코드 1.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { configPath, loadConfig } from "../../scripts/tc-config.mjs";

/* 절대경로를 박아 두면 폴더를 옮기는 순간 깨진다 — 항상 이 파일 위치에서 센다.
   (backend-base/tools → ../.. → 프로젝트 루트) — lib/load-app.mjs 와 같은 관례다. */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const WORKER_SRC = path.join(ROOT, "backend-base/worker/src");
/* 프론트 정본은 deploy/index.html 하나다(사본 없음). CANON 은 이제 쓰지 않는다. */
const DEPLOY = path.join(ROOT, "deploy/index.html");
const rel = (f) => path.relative(ROOT, f);

/* 주소는 인자 > 설정 순서로 정한다. 기본 주소를 코드에 박아 두지 않는다 — 2026-09-11 에는 박아 둔
   기본값이 삭제된 옛 세트를 가리켜 라우트 61개가 전부 "없음" 인 거짓 빨강이 났고, 공개본에서는
   설정 없이 돌린 사람이 남의 서비스에 요청을 보내게 된다. Rust 판(tc-tools verify-deploy-state)도 같은 규칙·같은 문구다. */
function readDeployConfig() {
  let file = null;
  try { file = configPath(); } catch { return { cfg: null, file: null }; }
  if (!existsSync(file)) return { cfg: null, file };
  try { return { cfg: loadConfig(), file }; }
  catch (e) { console.error(`verify-deploy-state: 설정 파일을 읽지 못했습니다 — ${e.message}`); process.exit(2); }
}
const ARG_API = process.argv[2] || "", ARG_FRONT = process.argv[3] || "";
const { cfg, file: CFG_FILE } = ARG_API && ARG_FRONT ? { cfg: null, file: null } : readDeployConfig();
const API_BASE = ARG_API || cfg?.web?.apiBase || "";
const FRONT_BASE = ARG_FRONT || cfg?.web?.appOrigin || "";
if (!API_BASE || !FRONT_BASE) {
  console.error([
    "verify-deploy-state: 확인할 주소가 없습니다 — 아무 곳에도 요청하지 않고 끝냅니다.",
    "  · 주소를 인자로 넘기거나        예) verify-deploy-state https://api.example.org https://app.example.org",
    "  · config/deploy.example.json 을 config/deploy.json 으로 복사해 web.apiBase · web.appOrigin 을 채우십시오(docs/self-hosting.md).",
    "    다른 설정 파일을 쓰려면 TC_CONFIG=<경로>.",
    ...(CFG_FILE ? [`  (TC_CONFIG 가 가리키는 파일이 없습니다: ${CFG_FILE})`] : []),
  ].join("\n"));
  process.exit(2);
}

const TIMEOUT_MS = 15000;
const CONCURRENCY = 6;   // 라이브 서버에 한꺼번에 수십 발을 쏘지 않는다

const pad = (s, n) => String(s).padEnd(n, " ");
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

let problems = [];               // 결론 문단을 짜는 근거
const note = (kind, msg) => problems.push({ kind, msg });

/* ══════════════════════════════════════════════════════════════════════════
   ★ 이 도구의 심장 — "라우트가 없다" 와 "라우트는 있는데 인증이 없다" 를 가르는 근거
   ══════════════════════════════════════════════════════════════════════════
   상태코드만 보면 판정이 불가능하다. 라우트가 있어도 404 를 주는 경우가 실제로 있기 때문이다
   (attendance.js 의 `/api/public/classes`, codes.js 의 `/api/instructor-codes/session` 은
    옛 경로 안내용으로 **일부러** 404 를 준다). 반대로 401 만 찾으면 인증이 필요 없는 공개
   라우트를 전부 놓친다.

   그래서 **본문의 모양**으로 가른다. 이 워커는 index.js 에서 `app.notFound()` 를 따로 두지
   않았으므로, 매칭되는 라우트가 하나도 없으면 Hono 기본 404 —
       Content-Type: text/plain; charset=UTF-8
       본문: "404 Not Found"
   가 그대로 나간다. 반대로 라우트가 잡히면 그 핸들러는 예외 없이 `c.json({ ok:false, error })`
   또는 `c.json({ ok:true, ... })` 를 돌려주므로 **항상 JSON** 이다(로고 라우트만 이미지 바이트).

   판정식:  라우트 없음  ⇔  status === 404  그리고  본문이 JSON 이 아님
            그 밖의 모든 응답(200·400·401·403·500·JSON 404)은 "라우트 있음"

   2026-09-02 실측으로 이 판정을 검증했다:
     GET  /api/health                 → 200 application/json                → 있음
     GET  /api/me                     → 401 {"ok":false,"error":"인증 토큰…"} → 있음
     GET  /api/institution/members    → 401 JSON                            → 있음
     POST /api/auth/naver-login       → 400 {"ok":false,"error":"code 가 …"} → 있음
     GET  /api/public/yh/classes      → 404 text/plain "404 Not Found"      → 없음 ← 사고 원인
     POST /api/instructor-codes/session → 404 text/plain                    → 없음
   ══════════════════════════════════════════════════════════════════════════ */
function judge(res) {
  if (!res.ok0) return { present: null, why: res.error };       // 네트워크 실패 — 모른다
  const looksJson = /application\/json/i.test(res.ctype || "") || /^\s*[{[]/.test(res.body || "");
  if (res.status === 404 && !looksJson) return { present: false, why: "Hono 기본 404(본문 text/plain)" };
  if (res.status === 401 || res.status === 403) return { present: true, why: "인증만 없음" };
  return { present: true, why: `${res.status}` };
}

/* ── 안전규칙 ─────────────────────────────────────────────────────────────
   GET 은 마음껏 부른다. 상태를 바꿀 수 있는 POST/PUT/DELETE 는 **인증 없이 반드시 튕긴다는
   것이 소스에서 확인될 때만** 부른다. 판정은 두 갈래다.

   (가) 자동 — 핸들러의 첫 문장이 인증 가드이고, 그 앞에 DB 접근·본문 파싱이 없는 경우.
        이 저장소의 쓰기 라우트는 전부 이 모양이다(institutions.js·synckey.js·attendance.js·
        export.js·catalog.js 확인).
   (나) 사람이 직접 읽고 확인한 예외 목록(아래). 가드는 없지만 "빈 본문으로 부르면 아무것도
        쓰지 않고 끝난다" 를 소스 줄 순서로 확인한 것만 넣는다. 확신이 없으면 넣지 말 것 —
        넣는 순간 이 도구가 운영 데이터를 건드리는 도구가 된다.
   그 밖의 쓰기 라우트는 부르지 않고 "확인 안 함" 으로 남긴다. 조용히 통과시키지 않는다. */
const REVIEWED_SAFE_MUTATING = new Map([
  ["POST /api/auth/naver-login",
   "본문에 code 가 없으면 네이버 토큰 교환 전에 400 으로 끝난다(index.js `if (!code)`). DB 를 건드리지 않는다."],
  ["POST /api/public/:slug/instructor-codes/session",
   "빈 본문이면 classId·code 검사에서 400 으로 끝난다. 시도기록(noteAttempt)·잠금(gateAttempts)은 그 뒤 줄이라 실행되지 않는다(codes.js)."],
  ["POST /api/instructor-codes/session",
   "옛 경로 안내용 스텁이다 — c.json(...) 한 줄이고 DB 를 건드리지 않는다(codes.js)."],
]);

/* 경로 파라미터를 채울 더미값. 실재하지 않아도 상관없다 —
   우리가 보는 것은 "그 라우트가 잡히는가" 이지 "데이터가 있는가" 가 아니다. */
const DUMMY = {
  slug: "yh",                       // 실재 기관 주소. GET 만 하므로 읽기 부작용이 없다
  id: "0",
  classId: "0",
  email: "probe@example.invalid",   // .invalid 는 RFC 2606 예약 — 실제로 존재할 수 없다
  domain: "example.invalid",
};
const fillParams = (p) => p.replace(/:([A-Za-z_]\w*)/g, (_, n) => encodeURIComponent(DUMMY[n] ?? "0"));

/* ══ 1) 워커 소스에서 라우트 목록을 뽑는다 ══════════════════════════════════
   손으로 적지 않는 이유는 머리말에 적었다. `app.get("/...")` 형태만 본다 —
   `db.all(` · `headers.get(` 같은 다른 .get( 호출이 걸리지 않도록 수신자를 app 으로 못박고,
   첫 인자가 "/" 로 시작하는 문자열 리터럴일 것을 요구한다. */
const ROUTE_RE = /\bapp\s*\.\s*(get|post|put|delete|patch)\s*\(\s*(["'`])(\/[^"'`\n]*)\2/g;

/* 인증 가드 함수의 "이름"을 손으로 적지 않고 소스에서 찾아낸다.
   왜 — 이 저장소에는 requireUser 를 직접 부르는 라우트도 있고, 그것을 감싼 헬퍼를 부르는
   라우트도 있다(catalog.js 의 `adminDb()` — 안에서 requireUser → 관리자 확인 → dbFor 를 하고
   실패하면 즉시 되돌아온다). 이름을 목록으로 박아 두면 헬퍼가 하나 늘어나는 날부터 그 라우트가
   전부 "확인 안 함" 으로 빠져 이 도구의 눈이 멀게 된다. 그래서 **"몸통에서 requireXxx 를
   부르는 함수" 를 가드로 인정**한다. tenantFromSlug 처럼 인증과 무관한 헬퍼는 requireXxx 를
   부르지 않으므로 자연히 걸러진다. */
const BASE_GUARDS = ["requireUser", "requireActor", "requireAdmin", "requireDev", "requireSyncKey"];

function discoverGuardNames(sources) {
  const names = new Set(BASE_GUARDS);
  const baseRe = new RegExp(`\\b(?:${BASE_GUARDS.join("|")})\\s*\\(`);
  const declRe = /(?:async\s+function\s+(\w+)\s*\(|(?:const|let)\s+(\w+)\s*=\s*async\s*\()/g;
  for (const src of sources) {
    for (const d of src.matchAll(declRe)) {
      const name = d[1] || d[2];
      /* 선언 뒤 1200자 안에서 requireXxx 를 부르면 가드로 본다(헬퍼는 전부 짧다). */
      if (baseRe.test(src.slice(d.index, d.index + 1200))) names.add(name);
    }
  }
  return names;
}

function parseWorkerRoutes() {
  const routes = [];
  const files = readdirSync(WORKER_SRC).filter((f) => f.endsWith(".js")).sort();
  const sources = new Map(files.map((f) => [f, readFileSync(path.join(WORKER_SRC, f), "utf8")]));
  const guardNames = discoverGuardNames(sources.values());
  const GUARD_RE = new RegExp(`await\\s+(?:${[...guardNames].join("|")})\\s*\\(`);

  for (const f of files) {
    const src = sources.get(f);
    for (const m of src.matchAll(ROUTE_RE)) {
      const method = m[1].toUpperCase();
      const routePath = m[3];
      const line = src.slice(0, m.index).split("\n").length;

      /* 핸들러 앞머리 600자만 본다. 완전한 파싱(중괄호 균형)까지 갈 필요가 없다 —
         우리가 알고 싶은 것은 "첫 문장이 인증 가드인가" 뿐이고, 그건 앞머리에 있다. */
      const head = src.slice(m.index + m[0].length, m.index + m[0].length + 600);
      const guardAt = head.search(GUARD_RE);
      const riskAt = head.search(/\.db\b|c\.req\.json|readJson|INSERT\s|UPDATE\s|DELETE\s+FROM|noteAttempt/i);
      const authFirst = guardAt >= 0 && (riskAt < 0 || guardAt < riskAt);

      routes.push({ method, path: routePath, file: f, line, authFirst });
    }
  }
  routes.sort((a, b) => (a.path + a.method).localeCompare(b.path + b.method));
  return routes;
}

function probePlan(r) {
  if (r.method === "GET") return { probe: true, why: "" };
  const key = `${r.method} ${r.path}`;
  if (REVIEWED_SAFE_MUTATING.has(key)) return { probe: true, why: REVIEWED_SAFE_MUTATING.get(key) };
  if (r.authFirst) return { probe: true, why: "핸들러 첫 문장이 인증 가드 — 토큰 없이 부르면 401 로 끝난다" };
  return { probe: false, why: "인증 가드가 첫 문장이 아니어서 상태를 바꿀 위험이 있습니다" };
}

/* ══ 2) 프론트(deploy/index.html)가 부르는 /api 경로를 뽑는다 ════════════════
   조립형(`API_BASE + "/api/public/" + encodeURIComponent(INST_SLUG) + "/classes"`)을 반드시
   따라가야 한다. 이번에 터진 경로가 바로 그 모양이고, 문자열 하나만 보면
   "/api/public/" 까지밖에 못 봐서 사고를 놓친다.

   시작점은 **따옴표로 시작하는 리터럴만** 잡는다 — 이 파일에는 주석에 경로를 그대로 적어 둔
   곳이 있는데(1009줄 부근), 따옴표를 요구하면 주석은 자연히 걸러진다. */
function findStringEnd(s, i) {
  const q = s[i];
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === q) return j;
    if (s[j] === "\n" && q !== "`") return j;         // 리터럴이 아니었다 — 여기서 끊는다
  }
  return s.length;
}

/* 값을 알 수 없는 식(encodeURIComponent(x) 등)을 통째로 건너뛴다.
   최상위(괄호 밖)에서 + , ; ) 줄바꿈을 만나면 멈춘다. */
function skipExpr(s, i) {
  let depth = 0;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' || ch === "'" || ch === "`") { i = findStringEnd(s, i); continue; }
    if (ch === "(" || ch === "[") { depth++; continue; }
    if (ch === ")" || ch === "]") { if (depth === 0) return i; depth--; continue; }
    if (depth === 0 && (ch === "+" || ch === "," || ch === ";" || ch === "\n" || ch === "}")) return i;
  }
  return i;
}

const TPL_HOLE = /\$\{[^}]*\}/g;   // `…/${encodeURIComponent(id)}/roster` → :param

function extractFrontPaths(html) {
  const found = new Map();         // path → { line, partial, method }
  const start = /(["'`])(\/api\/[^"'`\n]*)\1/g;
  let m;
  while ((m = start.exec(html))) {
    let p = m[2].replace(TPL_HOLE, ":param");
    let i = start.lastIndex;
    let partial = false;           // 뒤에 붙는 조각을 끝까지 못 따라간 경로

    /* 연결(+) 사슬을 따라간다 */
    for (;;) {
      const plus = /^\s*\+\s*/.exec(html.slice(i, i + 40));
      if (!plus) break;
      let j = i + plus[0].length;
      const q = html[j];
      if (q === '"' || q === "'" || q === "`") {
        const end = findStringEnd(html, j);
        p += html.slice(j + 1, end).replace(TPL_HOLE, ":param");
        i = end + 1;
        continue;
      }
      /* 식이다. "/" 뒤에 붙었으면 경로 조각 하나(:param)로 본다.
         그렇지 않으면(`"/api/instructor-codes" + (opts.path||"")` 처럼 조각 중간에 붙으면)
         값에 따라 경로가 달라져 비교가 불가능하다 — 접두사까지만 인정하고 표시해 둔다. */
      const end = skipExpr(html, j);
      if (p.endsWith("/")) { p += ":param"; i = end; continue; }
      partial = true;
      break;
    }

    /* 메서드는 참고용이다(있음/없음 판정은 경로로 한다 — 사고를 낸 것이 경로였다).
       `api("/api/x", { method:"PUT", … })` 처럼 바로 뒤에 오는 경우만 읽는다. */
    const mm = /method\s*:\s*["'`](GET|POST|PUT|DELETE|PATCH)["'`]/.exec(html.slice(i, i + 200));
    const method = mm ? mm[1] : "GET";

    const line = html.slice(0, m.index).split("\n").length;
    const key = p + (partial ? "…" : "");
    if (!found.has(key)) found.set(key, { path: p, line, partial, methods: new Set() });
    found.get(key).methods.add(method);
    start.lastIndex = i;           // 사슬 뒤부터 다시 찾는다(같은 조각을 두 번 세지 않는다)
  }
  return [...found.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/* 워커 라우트(:slug 등)와 프론트 경로(:param)를 맞춰 본다 — 양쪽의 파라미터는 아무 조각이나 문다. */
const segs = (p) => p.replace(/^\/+|\/+$/g, "").split("/");
function samePath(routePath, frontPath) {
  const a = segs(routePath), b = segs(frontPath);
  if (a.length !== b.length) return false;
  return a.every((s, i) => s.startsWith(":") || b[i].startsWith(":") || s === b[i]);
}

/* ══ 3) 네트워크 ════════════════════════════════════════════════════════════
   타임아웃과 예외를 반드시 잡는다. 네트워크가 안 될 때 "문제 없음" 으로 지나가면
   이 도구는 사고를 막는 대신 사고를 한 번 더 승인해 주는 물건이 된다. */
async function hit(url, { method = "GET", body = null } = {}) {
  try {
    const res = await fetch(url, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      ok0: true,
      status: res.status,
      ctype: res.headers.get("content-type") || "",
      body: buf.toString("utf8").slice(0, 400),
      bytes: buf.length,
      buf,
    };
  } catch (e) {
    const msg = e?.name === "TimeoutError" ? `${TIMEOUT_MS}ms 안에 응답 없음` : (e?.message || String(e));
    return { ok0: false, error: msg };
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}

/* ══════════════════════════ 여기서부터 실행 ══════════════════════════ */
console.log(`\n라이브 배포 상태 실측 — ${new Date().toISOString()}`);
console.log(`  워커   ${API_BASE}`);
console.log(`  프론트 ${FRONT_BASE}\n`);

/* ── § 워커 헬스체크 ── */
console.log("── 1. 워커 헬스체크 ──");
const health = await hit(`${API_BASE}/api/health`);
if (!health.ok0) {
  console.log(`  ❌ /api/health 에 닿지 못했습니다 — ${health.error}`);
  console.log(`\n네트워크나 워커 자체가 죽어 있습니다. 이 상태에서는 아무것도 판정할 수 없으므로 여기서 멈춥니다.`);
  console.log(`인터넷을 확인하고 다시 실행하십시오. 계속 실패하면 워커가 내려간 것입니다 — 워커 배포 상태를 먼저 확인하십시오.\n`);
  process.exit(1);
}
if (health.status === 200) {
  console.log(`  ✅ /api/health 200 — ${health.body.trim()}`);
} else {
  console.log(`  ❌ /api/health ${health.status} — ${health.body.trim()}`);
  note("health", `/api/health 가 200 이 아닙니다(${health.status})`);
}

/* ── § 워커 라우트 실측 ── */
const routes = parseWorkerRoutes();
console.log(`\n── 2. 워커 라우트 실측 — 소스 worker/src/*.js 에서 뽑은 ${routes.length}개 ──`);

const probed = await mapLimit(routes, CONCURRENCY, async (r) => {
  const plan = probePlan(r);
  if (!plan.probe) return { ...r, present: null, why: plan.why, skipped: true };
  const url = API_BASE + fillParams(r.path);
  const res = await hit(url, { method: r.method, body: r.method === "GET" ? null : "{}" });
  const j = judge(res);
  return { ...r, present: j.present, why: j.why, status: res.status, ctype: res.ctype, body: res.body, skipped: false };
});

const live = probed.filter((r) => r.present === true);
const dead = probed.filter((r) => r.present === false);
const unknown = probed.filter((r) => r.present === null);

console.log(`  ✅ 있음 ${live.length}  ·  ❌ 없음 ${dead.length}  ·  ⚠️ 확인 안 함 ${unknown.length}`);

if (dead.length) {
  console.log(`\n  ❌ 소스에는 있는데 라이브 워커에 없는 라우트 — 워커가 소스보다 늙었습니다:`);
  for (const r of dead) {
    console.log(`     ${pad(r.method, 6)} ${pad(r.path, 46)} ${r.status} ${JSON.stringify((r.body || "").trim().slice(0, 30))}  (${r.file}:${r.line})`);
  }
  note("stale-worker", `소스에 있는 라우트 ${dead.length}개가 라이브 워커에 없습니다`);
}
/* "확인 안 함" 은 두 종류다 — 일부러 안 부른 것과, 불렀는데 못 닿은 것.
   섞어서 보여 주면 네트워크 사고를 안전규칙으로 착각하게 된다. 반드시 갈라 놓는다. */
const skipped = unknown.filter((r) => r.skipped);
const unreachable = unknown.filter((r) => !r.skipped);
if (skipped.length) {
  console.log(`\n  ⚠️ 확인 안 함 — 인증 없이 불러도 안전하다고 단정할 수 없어 부르지 않았습니다:`);
  for (const r of skipped) {
    console.log(`     ${pad(r.method, 6)} ${pad(r.path, 46)} ${r.why}  (${r.file}:${r.line})`);
  }
}
if (unreachable.length) {
  console.log(`\n  ❌ 확인 실패 — 요청했지만 응답을 받지 못했습니다(네트워크 문제일 수 있습니다):`);
  for (const r of unreachable) {
    console.log(`     ${pad(r.method, 6)} ${pad(r.path, 46)} ${r.why}  (${r.file}:${r.line})`);
  }
  note("probe-failed", `라우트 ${unreachable.length}개는 응답을 받지 못해 판정하지 못했습니다`);
}

/* ── § 프론트 ↔ 워커 대조 (이번 사고의 핵심 항목) ── */
const frontHtml = readFileSync(DEPLOY, "utf8");
/* ★ 2026-09-11 — 쿼리스트링을 떼고 비교한다. 그전에는 `/api/interventions?date=` 를 라우트
   이름으로 그대로 들고 가서 "워커 소스에도 없습니다" 로 찍었다 — 실제로는 `/api/interventions`
   가 있고 화면이 쿼리를 붙여 부르는 것뿐이다. 이런 오탐이 셋 있으면 사람은 이 절을 안 읽는다. */
const frontPaths = extractFrontPaths(frontHtml).map((f) => {
  const q = f.path.indexOf("?");
  return q < 0 ? f : { ...f, path: f.path.slice(0, q), query: true };
});
console.log(`\n── 3. 프론트가 부르는 경로 대조 — ${rel(DEPLOY)} 에서 ${frontPaths.length}개 ──`);

const missingLive = [];   // 프론트는 부르는데 라이브 워커에 없다 ← 최우선
const missingSrc = [];    // 소스에도 없다 — 오타이거나 프론트가 서버보다 앞서 나갔다
const uncertain = [];     // 확인 안 한 라우트라 단정 못 한다

for (const f of frontPaths) {
  const matches = probed.filter((r) => (f.partial ? r.path.startsWith(f.path) : samePath(r.path, f.path)));
  if (!matches.length) { missingSrc.push(f); continue; }
  if (matches.some((r) => r.present === true)) continue;                 // 하나라도 살아 있으면 통과
  if (matches.every((r) => r.present === false)) { missingLive.push({ f, matches }); continue; }
  uncertain.push({ f, matches });
}

if (missingLive.length) {
  console.log(`\n  ❌ 프론트는 부르는데 라이브 워커에 없습니다 — 화면이 조용히 깨지는 항목입니다:`);
  for (const { f, matches } of missingLive) {
    console.log(`     ${pad(f.path, 46)} (${rel(DEPLOY)}:${f.line})`);
    console.log(`        ↳ 소스 ${matches.map((r) => `${r.file}:${r.line}`).join(", ")} 에는 있습니다 → 워커만 배포되지 않았습니다`);
  }
  note("front-vs-worker", `프론트가 부르는 경로 ${missingLive.length}개가 라이브 워커에 없습니다`);
}
if (missingSrc.length) {
  console.log(`\n  ❌ 프론트는 부르는데 워커 소스에도 없습니다 — 오타이거나 서버 구현이 아직 없습니다:`);
  for (const f of missingSrc) console.log(`     ${pad(f.path, 46)} (${rel(DEPLOY)}:${f.line})`);
  note("front-vs-source", `프론트가 부르는 경로 ${missingSrc.length}개가 워커 소스에 없습니다`);
}
if (uncertain.length) {
  console.log(`\n  ⚠️ 프론트가 부르지만 실측하지 못한 경로(위 §2 의 "확인 안 함"):`);
  for (const { f } of uncertain) console.log(`     ${pad(f.path, 46)} (${rel(DEPLOY)}:${f.line})`);
}
if (!missingLive.length && !missingSrc.length) {
  console.log(`  ✅ 프론트가 부르는 경로는 모두 라이브 워커에 있습니다`);
}

/* ── § 라이브 프론트 ↔ deploy/index.html ── */
console.log(`\n── 4. 라이브 프론트가 ${rel(DEPLOY)} 와 같은가 ──`);
const liveFront = await hit(`${FRONT_BASE}/`);
const deployBuf = readFileSync(DEPLOY);
if (!liveFront.ok0) {
  console.log(`  ❌ 프론트에 닿지 못했습니다 — ${liveFront.error}`);
  note("front-unreachable", "라이브 프론트에 닿지 못했습니다");
} else if (liveFront.status !== 200) {
  console.log(`  ❌ ${FRONT_BASE}/ 가 ${liveFront.status} 를 돌려줍니다`);
  note("front-status", `라이브 프론트가 ${liveFront.status} 입니다`);
} else {
  /* ★ 2026-09-11 — Cloudflare 가 엣지에서 챌린지 스크립트(약 938B)를 body 끝에 끼워 넣는다.
     그래서 라이브 바이트는 배포본과 **영영 같지 않다**. 그것만 걷어내고 비교한다 —
     걷어내지 않으면 이 절이 배포마다 빨강이 되어 "배포 누락" 과 구분할 수 없게 된다. */
  const CF_INJECT = /<script>\(function\(\)\{function c\(\)[\s\S]*?\}\)\(\);<\/script>\s*$/;
  const liveText = liveFront.buf.toString("utf8");
  const liveClean = Buffer.from(liveText.replace(CF_INJECT, ""), "utf8");
  const injected = liveFront.buf.length - liveClean.length;
  const liveSha = sha(liveClean), deploySha = sha(deployBuf);
  if (injected) console.log(`     (Cloudflare 엣지 삽입 ${injected.toLocaleString()}B 를 걷어내고 비교합니다)`);
  if (liveSha === deploySha) {
    console.log(`  ✅ 같습니다 — ${liveClean.length.toLocaleString()} 바이트 · sha256 ${liveSha.slice(0, 12)}…`);
  } else {
    console.log(`  ❌ 다릅니다 — 라이브가 배포본과 어긋나 있습니다(배포 누락이거나 다른 판이 올라가 있습니다)`);
    console.log(`     라이브     ${pad(liveClean.length.toLocaleString() + " 바이트", 18)} sha256 ${liveSha.slice(0, 12)}…`);
    console.log(`     ${pad(rel(DEPLOY), 10)} ${pad(deployBuf.length.toLocaleString() + " 바이트", 18)} sha256 ${deploySha.slice(0, 12)}…`);
    note("front-not-deployed", "라이브 프론트가 deploy/index.html 과 다릅니다");
  }
}

/* ── § 작업트리 ↔ 저장소 ── */
/* 옛 5절은 "배포본이 정본의 복사본인가" 를 봤다. 사본이 없어져 그 대조는 폐기했고, 대신 라이브가
   저장소에 없는 판이 아닌지를 본다 — 프론트는 git push 로만 나가므로 이것이 같은 것을 지킨다. */
console.log(`\n── 5. 작업트리가 저장소와 같은가 (프론트는 git push 로만 나간다) ──`);
try {
  const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).trim();
  const ahead = execFileSync("git", ["rev-list", "--count", "origin/main..HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  if (!dirty && ahead === "0") {
    console.log(`  ✅ 같습니다 — HEAD ${head} 가 origin/main 이고 커밋하지 않은 변경도 없습니다`);
  } else {
    if (dirty) {
      console.log(`  ❌ 커밋하지 않은 변경이 있습니다 — 라이브가 저장소에 없는 판일 수 있습니다`);
      dirty.split("\n").slice(0, 10).forEach((l) => console.log(`     ${l}`));
      note("worktree-dirty", "커밋하지 않은 변경이 있습니다");
    }
    if (ahead !== "0") {
      console.log(`  ❌ origin/main 보다 ${ahead}개 커밋 앞서 있습니다 — 푸시하면 자동 배포됩니다`);
      note("not-pushed", `커밋 ${ahead}개가 푸시되지 않았습니다`);
    }
  }
} catch (e) {
  console.log(`  ⚠️ git 상태를 읽지 못했습니다: ${e.message.split("\n")[0]}`);
}

/* ── § 결론: 지금 무엇을 해야 하는가 ── */
console.log(`\n══════════════════════════════════════════════════════════════`);
console.log(`지금 무엇을 해야 하는가`);
console.log(`══════════════════════════════════════════════════════════════`);

const kinds = new Set(problems.map((p) => p.kind));
const todo = [];

if (kinds.has("front-vs-worker") || kinds.has("stale-worker")) {
  todo.push(
    `★ **워커를 재배포해야 합니다.** 라이브 워커가 worker/src 보다 늙어 있고, 프론트는 이미 새 경로를\n` +
    `  부르고 있습니다. 지금 상태에서는 강사가 네이버 로그인을 마쳐도 출석부 화면에 들어가지 못합니다\n` +
    `  (없는 경로라 404 를 받고 화면이 조용히 비어 버립니다).\n` +
    `  배포는 **워커 → 프론트** 순서로 하십시오. 프론트만 먼저 올리면 지금 상태가 됩니다.\n` +
    `  워커를 올린 뒤 이 검사를 다시 돌려 초록이 된 것을 확인하고 프론트를 배포하십시오.`);
}
if (kinds.has("deploy-not-canon")) {
  todo.push(
    `· 커밋·푸시하십시오 — 푸시하면 Pages 가 자동 배포합니다.\n` +
    `  배포본은 정본의 복사본이어야 한다는 것이 이 저장소의 불변 규칙입니다. 지금 배포본에는\n` +
    `  정본의 최신 변경이 빠져 있어, 이대로 배포하면 고친 내용이 화면에 나타나지 않습니다.`);
}
if (kinds.has("front-not-deployed")) {
  todo.push(`· 라이브 프론트가 deploy/index.html 과 다릅니다 — ./deploy.sh 로 프론트를 다시 올리십시오.`);
}
if (kinds.has("front-vs-source")) {
  todo.push(`· 프론트가 워커 소스에도 없는 경로를 부르고 있습니다. 오타인지, 서버 구현이 빠진 것인지 위 §3 목록으로 확인하십시오.`);
}
if (kinds.has("probe-failed")) {
  todo.push(`· 일부 라우트는 응답을 받지 못해 판정하지 못했습니다(위 §2). 네트워크를 확인하고 다시 실행하십시오 — 판정하지 못한 것을 "문제 없음" 으로 읽지 마십시오.`);
}
if (kinds.has("health") || kinds.has("front-unreachable") || kinds.has("front-status")) {
  todo.push(`· 서버가 정상 응답하지 않습니다. 위 §1·§4 를 먼저 해결하십시오 — 나머지 판정은 그다음입니다.`);
}

if (todo.length) {
  console.log("");
  for (const t of todo) console.log(t + "\n");
  console.log(`문제 ${problems.length}건. 문서가 뭐라고 적혀 있든 위 실측이 지금의 진실입니다.\n`);
  process.exit(1);
}

console.log(`\n문제 없습니다. 라이브 워커·프론트가 소스·정본과 일치합니다.`);
console.log(`(라우트 ${live.length}개 실측 확인${unknown.length ? ` · ${unknown.length}개는 안전상 부르지 않았습니다` : ""})\n`);
process.exit(0);
