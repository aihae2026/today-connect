/* 오늘의연결 — 셸 캐시 버전 지킴이 (2026-09-16)
 *
 * 왜 있나 — deploy/sw.js 의 SHELL_CACHE 는 "담당자가 눌러야 하는 것을 고쳤으면
 * 함께 올린다" 는 규칙이 붙은 상수다. 올리지 않으면 셸이 StaleWhileRevalidate /
 * NetworkFirst 캐시에 남아, 배포한 뒤에도 담당자는 없어진 버튼을 누르는 옛 화면을
 * 본다. 같은 규칙을 사람이 기억하는 방식은 거듭 실패했으므로, 사람 대신
 * 이 검사가 잡는다.
 *
 * 감시 대상(2026-11-04 확대) — index.html 만이 아니라 **서비스워커가 셸 캐시(SHELL_CACHE)에 두는
 * 파일 전부**다. 목록은 손으로 적지 않고 deploy/sw.js 에서 읽는다: cacheName: SHELL_CACHE 인
 * registerRoute 의 url.pathname === "/…" 들("/" 와 navigate 는 index.html). 지금은
 * index.html · tc-sync.js · tc-xlsx.js · wasm/tc-web.js 다. (paper-flip.js · manifest.webmanifest 는
 * 셸 캐시 규칙에 없어 SW 가 붙잡지 않으므로 감시하지 않는다 — sw.js 에 규칙이 생기면 저절로 들어온다.)
 *
 * 판정 — 감시 파일 중 하나라도 "마지막으로 바뀐 시점" 이 "SHELL_CACHE 값이 마지막으로
 * 바뀐 시점" 보다 뒤면 실패다. 작업트리의 미커밋 변경을 가장 최신으로 친다.
 *   · 감시 파일과 상수가 함께 작업트리에서 바뀜 → 통과 (같은 판에 함께 고치는 중)
 *   · 감시 파일만 작업트리에서 바뀜            → 실패 (상수를 안 올렸다 — 어느 파일인지 찍는다)
 *   · 둘 다 커밋됨                            → 파일마다 마지막 커밋이 SHELL_CACHE 커밋의
 *                                               조상이거나 같은 커밋이면 통과
 *
 * 환경 때문에 빨개지지 않는다 — git 이 없거나, 저장소가 아니거나, 얕은 클론이라
 * 이력을 못 읽으면 조용히 건너뛰고 통과시킨다(CI 얕은 클론 등).
 *
 * 실행: node test/shell-cache-guard.mjs
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SW = "deploy/sw.js";
const HTML = "deploy/index.html";

const skip = (why) => { console.log(`셸 캐시 지킴이: 건너뜀 — ${why} (통과 처리)`); process.exit(0); };
const fail = (lines) => { console.error("\n셸 캐시 지킴이: 실패\n" + lines.join("\n") + "\n"); process.exit(1); };

/* git 호출 — 실패하면 null 을 돌려주고, 부르는 쪽이 건너뛸지 판단한다. */
function git(args) {
  let r;
  try { r = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }); }
  catch { return null; }
  if (!r || r.error || r.status !== 0) return null;
  return r.stdout.replace(/\n+$/, "");
}

/* SHELL_CACHE 값 한 개를 뽑는다. 못 찾으면 null. */
const readShell = (src) => {
  const m = src && src.match(/const\s+SHELL_CACHE\s*=\s*"([^"]+)"/);
  return m ? m[1] : null;
};

/* sw.js 에서 셸 캐시에 들어가는 파일 목록을 읽는다 — deploy/ 기준 경로 배열.
   registerRoute( … ) 한 덩어리씩 잘라, cacheName: SHELL_CACHE 인 것의 pathname 비교 문자열을 모은다. */
const shellFiles = (src) => {
  const files = new Set([HTML.slice("deploy/".length)]);   /* navigate · "/" · "/index.html" 은 모두 index.html */
  const parts = src.split("workbox.routing.registerRoute(").slice(1);
  for (const part of parts) {
    const block = part.slice(0, part.indexOf(");") + 1);
    if (!/cacheName:\s*SHELL_CACHE\b/.test(block)) continue;
    for (const m of block.matchAll(/url\.pathname\s*===\s*"([^"]+)"/g)) {
      const p = m[1];
      files.add(p === "/" || p === "/index.html" ? "index.html" : p.replace(/^\//, ""));
    }
  }
  return [...files].map((f) => "deploy/" + f);
};

/* ── 0. 작업트리의 현재 상수 — 이건 git 없이도 읽을 수 있어야 한다 ───────── */
let swNow;
try { swNow = fs.readFileSync(path.join(ROOT, SW), "utf8"); }
catch { fail([`  ${SW} 를 읽지 못했습니다. 파일이 제자리에 있는지 확인하십시오.`]); }
const shellNow = readShell(swNow);
if (!shellNow) fail([
  `  ${SW} 에서 const SHELL_CACHE = "…" 를 찾지 못했습니다.`,
  `  상수 이름이나 따옴표 모양을 바꿨다면 이 검사도 함께 고쳐야 합니다.`,
]);
const FILES = shellFiles(swNow);
if (FILES.length < 2) fail([
  `  ${SW} 에서 셸 캐시 파일(cacheName: SHELL_CACHE 인 registerRoute 의 url.pathname === "/…")을 index.html 말고는 찾지 못했습니다.`,
  `  규칙 모양을 바꿨다면 이 검사의 shellFiles() 도 함께 고쳐야 합니다.`,
]);
for (const f of FILES) if (!fs.existsSync(path.join(ROOT, f))) fail([`  sw.js 가 셸 캐시에 두는 ${f} 가 저장소에 없습니다.`]);

/* ── 1. 건너뛸 환경인지 ───────────────────────────────────────────────── */
if (git(["--version"]) === null) skip("git 을 실행할 수 없다");
if (git(["rev-parse", "--git-dir"]) === null) skip("git 저장소가 아니다");
if (git(["rev-parse", "--is-shallow-repository"]) === "true") skip("얕은 클론이라 이력을 믿을 수 없다");
const HEADSHA = git(["rev-parse", "HEAD"]);
if (!HEADSHA) skip("HEAD 커밋이 없다");

const swHead = git(["show", `HEAD:${SW}`]);
const shellHead = readShell(swHead);
if (!shellHead) skip(`HEAD 의 ${SW} 에서 SHELL_CACHE 를 읽지 못했다`);

/* ── 1b. 배포되는 바이트로 비교(2026-11-05, 오픈소스 보완 A) ─────────────────
   deploy/index.html 은 예시 값이 든 원본이고 빌드가 config/deploy.json 값으로 자리를 채운다(scripts/tc-config.mjs).
   그래서 "운영값을 원본에서 예시로 바꾼" 변경처럼 **채운 결과가 같은** 변경은 셸이 바뀐 것이 아니다 — 같은 설정으로
   양쪽을 채워 같으면 그 파일은 안 바뀐 것으로 친다(채우지 못하는 옛 판은 다른 것으로 친다). */
const { renderIndexHtml, loadConfig } = await import("../scripts/tc-config.mjs");
const CFG = loadConfig({ allowExample: true });
const shipped = (text) => { try { return text == null ? null : renderIndexHtml(text, CFG); } catch { return null; } };
const sameShipped = (f, refA, refB) => {   /* ref 가 null 이면 작업트리 */
  if (f !== HTML) return false;
  /* git() 은 끝 줄바꿈을 지우므로 작업트리 쪽도 지워 맞춘다 */
  const at = (ref) => (ref ? git(["show", `${ref}:${f}`]) : fs.readFileSync(path.join(ROOT, f), "utf8"))?.replace(/\n+$/, "");
  const a = shipped(at(refA)), b = shipped(at(refB));
  return a !== null && a === b;
};

/* ── 2. 작업트리에 미커밋 변경이 있는가 ───────────────────────────────── */
const status = git(["status", "--porcelain", "--", ...FILES]);
if (status === null) skip("git status 를 읽지 못했다");
const dirty = status.split("\n").filter(Boolean).map((l) => l.slice(3).replace(/^.* -> /, ""))
  .filter((f) => !sameShipped(f, null, "HEAD"));   /* 채운 결과가 HEAD 와 같으면 셸 변경이 아니다(1b) */
const shellBumped = shellNow !== shellHead;

const HOWTO = [
  `  할 일: ${SW} 의 SHELL_CACHE 를 다음 번호로 올리고("${shellNow}" → 다음 번호),`,
  `         그 위에 기존 주석 양식(★ 날짜 v앞 → v뒤 — 사유)대로 이번 판에서`,
  `         담당자가 눌러야 하는 것이 무엇이 바뀌었는지 한 줄 적으십시오.`,
  `  왜: 올리지 않으면 배포 뒤에도 담당자 브라우저에 옛 셸이 남아,`,
  `      없어진 버튼을 누르는 화면을 보게 됩니다.`,
  `  감시 파일(sw.js 셸 캐시): ${FILES.join(" · ")}`,
];

if (dirty.length && !shellBumped) fail([
  `  작업트리에서 셸 파일이 바뀌었는데 SHELL_CACHE 는 HEAD 와 같습니다("${shellNow}").`,
  `  바뀐 파일: ${dirty.join(" · ")}`,
  ...HOWTO,
]);

if (dirty.length && shellBumped) {
  console.log(`셸 캐시 지킴이: 통과 — 작업트리에서 ${dirty.join(" · ")} 과 SHELL_CACHE("${shellHead}" → "${shellNow}") 가 함께 바뀌었습니다.`);
  process.exit(0);
}

/* ── 3. 커밋 이력 비교 ────────────────────────────────────────────────── */
/* SHELL_CACHE 값이 마지막으로 바뀐 커밋 — 값 문자열이 들어온 커밋을 pickaxe 로 찾는다.
   값은 저장소 전체에서 유일한 문자열이므로 이 방법이 정확하다. */
const shellCommit = git(["log", "-1", "--format=%H", "-S", `"${shellHead}"`, "--", SW]);
if (!shellCommit) skip(`SHELL_CACHE 값 "${shellHead}" 가 들어온 커밋을 이력에서 찾지 못했다`);

const desc = (sha) => git(["log", "-1", "--format=%h %ad %s", "--date=short", sha]) || sha;

/* 판이 처음 운영에 나간 커밋 — 이 커밋까지의 셸 파일은 그 SHELL_CACHE 값으로 **함께** 배포돼 라이브 확인을 마쳤다.
   그래서 SHELL_CACHE 커밋 뒤에 바뀌었어도 이 커밋의 조상이면 같은 판으로 친다(그 값으로 나간 옛 셸이 없다).
   ★ 확대 시점(2026-11-04)의 기준선 하나뿐이다: tc-shell-v62 는 v61 다음으로 1.0.0(8ccb202)에서 처음 운영에 나갔고,
     그 사이 tc-xlsx.js · wasm/tc-web.js 를 고친 49013f4 도 같은 배포에 실렸다. 앞으로는 셸 파일과 상수를 같은 판에서
     올리면 되므로 이 표에 줄을 더할 일이 없어야 한다. */
const RELEASED_WITH = { "tc-shell-v62": "8ccb2029a4c5b9e7318e8d4ac965e129e01f08d9" };
const releasedAt = RELEASED_WITH[shellHead] && git(["cat-file", "-t", RELEASED_WITH[shellHead]]) === "commit" ? RELEASED_WITH[shellHead] : null;
const isAnc = (a, b) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: ROOT, encoding: "utf8" }).status === 0;

const late = [];   /* SHELL_CACHE 보다 나중에 바뀐 파일들 */
for (const f of FILES) {
  const fileCommit = git(["log", "-1", "--format=%H", "--", f]);
  if (!fileCommit) { console.log(`셸 캐시 지킴이: ${f} 을 건드린 커밋을 이력에서 찾지 못해 이 파일은 건너뜀`); continue; }
  /* 파일 커밋이 SHELL_CACHE 커밋의 조상이거나 같은 커밋이면 통과. */
  const anc = spawnSync("git", ["merge-base", "--is-ancestor", fileCommit, shellCommit], { cwd: ROOT, encoding: "utf8" });
  if (anc.error) skip("merge-base 를 실행하지 못했다");
  if (anc.status === 0) continue;
  if (releasedAt && isAnc(fileCommit, releasedAt)) continue;   /* 그 판이 처음 나갈 때 이미 실려 있었다 */
  if (sameShipped(f, "HEAD", shellCommit)) continue;            /* 채운 결과가 SHELL_CACHE 커밋 때와 같다(1b) */
  if (anc.status !== 1) skip("merge-base 가 판정을 내지 못했다(이력이 잘렸을 수 있다)");
  const between = git(["log", "--format=%h %ad %s", "--date=short", `${shellCommit}..${fileCommit}`, "--", f]);
  late.push({ f, fileCommit, between });
}

if (!late.length) {
  console.log(`셸 캐시 지킴이: 통과 — SHELL_CACHE("${shellHead}")가 셸 파일 ${FILES.length}개(${FILES.map((f) => f.slice(7)).join(" · ")})의 마지막 변경 이후에 올라갔습니다.`);
  process.exit(0);
}

/* 사이에 낀 커밋들을 파일별로 보여 준다 — "무엇 때문에 올려야 하는지" 가 보이게. */
fail([
  `  셸 파일이 SHELL_CACHE 보다 나중에 바뀌었습니다: ${late.map((x) => x.f).join(" · ")}`,
  `    SHELL_CACHE "${shellHead}" 가 올라간 커밋 : ${desc(shellCommit)}`,
  ...late.flatMap(({ f, fileCommit, between }) => [
    `    ${f} 을 마지막으로 고친 커밋 : ${desc(fileCommit)}`,
    ...(between ? ["      그 사이 이 파일을 바꾼 커밋:", ...between.split("\n").map((l) => "        " + l)] : []),
  ]),
  ...HOWTO,
]);
