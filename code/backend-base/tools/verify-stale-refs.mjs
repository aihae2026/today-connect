/*
 * 폐기된 자원 이름이 **실행 경로**에 남아 있는지 — 2026-09-11 신규.
 *
 * 왜 필요한가. 2026-09-09 에 원본 클라우드 세트(Pages `todaysconnection` · Worker
 * `todaysconnection-api` · D1 2개)를 지웠다. 코드는 클론(-pwa)으로 옮겼는데 **도구와
 * 주석의 기본값이 따라오지 않았다.** 그 결과:
 *   · verify-deploy-state.mjs 가 죽은 주소를 찔러 "라우트 61개 전부 없음" 을 냈다.
 *     문서가 "이것을 돌리십시오" 라고 지목한 검증이 개명 이후 계속 거짓 빨강이었다.
 *   · verify-screen-transitions.mjs 의 오리진 기대값 3건이 삭제된 pages.dev 를 요구해
 *     "등록됐는데 테스트가 실패" 인 상태로 남았다(verify-all 실패의 대부분).
 *   · sql 주석의 `todaysconnection-control` 은 붙여 쓰면 없는 DB 에 걸린다.
 * 사람이 눈으로 잡을 수 있는 종류가 아니다 — 빨강이 익숙해지면 아무도 안 본다.
 * 그래서 기계가 본다.
 *
 * 무엇을 잡나. 폐기 이름이 **코드 줄**에 있으면 실패다. 주석 줄은 통과시킨다 —
 * "그전 값은 …였다" 같은 이력은 남겨 두는 것이 맞고, 그것까지 막으면 사유를 지우게 된다.
 * 판정은 줄 첫 글자로 한다(//, *, /*, --, #) + JSON 의 "//키" 관례.
 *
 * 실행: node backend-base/tools/verify-stale-refs.mjs
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/* 2026-09-09 에 삭제한 자원. 되살릴 계획이 없으므로 코드가 가리킬 이유가 없다. */
const DEAD = [
  { name: "todaysconnection-api", now: "todaysconnection-pwa-api", what: "삭제된 원본 워커" },
  { name: "todaysconnection.pages.dev", now: "today.connectnai.com", what: "삭제된 원본 Pages" },
  { name: "todaysconnection-control", now: "todaysconnection-pwa-control", what: "삭제된 원본 컨트롤 D1" },
];
/* 앞의 이름이 뒤 이름의 접두어인 경우를 가려낸다(todaysconnection-api ⊂ todaysconnection-pwa-api 는 아니지만
   todaysconnection-control ⊂ todaysconnection-pwa-control 도 아니다 — 그래도 방어로 둔다). */
const isFalseHit = (line, i, name) => {
  const tail = line.slice(i + name.length);
  return /^[A-Za-z0-9-]/.test(tail[0] || "");
};

const SKIP_DIR = new Set(["node_modules", ".git", ".wrangler", "dist", "build", "backdata",
                          ".local-tool-state", "download", "archive", "reports", "incoming", "restored"]);
const EXT = new Set([".mjs", ".js", ".json", ".sh", ".toml", ".sql", ".html", ".ps1", ".bat", ".txt", ".webmanifest"]);

/* 이 파일 자신은 건너뛴다 — DEAD 목록에 그 이름들이 적혀 있어야 하므로 늘 걸린다. */
const SELF = path.resolve(fileURLToPath(import.meta.url));

const files = [];
(function walk(dir) {
  for (const e of readdirSync(dir)) {
    if (SKIP_DIR.has(e)) continue;
    const p = path.join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (EXT.has(path.extname(e)) && st.size < 4_000_000 && path.resolve(p) !== SELF) files.push(p);
  }
})(ROOT);

/* 주석 줄인가. 완벽한 파서가 아니다 — 이 검사가 잡으려는 것은
   `const API_BASE = "…삭제된 주소…"` 처럼 **코드 자리에 박힌 값**이다. */
const isComment = (line) => {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t.startsWith("--")
      || t.startsWith("#") || /^"\/\//.test(t);          /* JSON 의 "//기관": "…" 관례 */
};

let pass = 0, fail = 0;
const hits = [];
for (const f of files) {
  let text;
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  const lines = text.split("\n");
  for (const d of DEAD) {
    if (!text.includes(d.name)) continue;
    lines.forEach((line, n) => {
      const i = line.indexOf(d.name);
      if (i < 0 || isFalseHit(line, i, d.name)) return;
      if (isComment(line)) return;                        /* 이력 주석은 남겨 둔다 */
      hits.push({ file: path.relative(ROOT, f), line: n + 1, dead: d, text: line.trim().slice(0, 120) });
    });
  }
}

console.log("▌폐기된 자원 이름이 코드 자리에 남아 있는지 (2026-09-09 삭제분)");
for (const d of DEAD) {
  const mine = hits.filter((h) => h.dead.name === d.name);
  if (!mine.length) { pass++; console.log(`  ✓ ${d.name} — 코드 자리에 없음 (${d.what} → ${d.now})`); }
  else {
    fail++;
    console.log(`  ✗ ${d.name} — ${mine.length}곳. ${d.what}이라 부르면 죽은 주소를 찌른다 → ${d.now} 로 바꿀 것`);
    for (const h of mine) console.log(`      ${h.file}:${h.line}  ${h.text}`);
  }
}
console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 · 파일 ${files.length}개 훑음 ══`);
process.exit(fail ? 1 : 0);
