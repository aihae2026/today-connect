/*
 * 매니페스트 회귀 테스트 — 2026-09-16 작성
 *
 * 왜 생겼나
 *   이 PWA 는 한 벌의 파일로 여러 기관을 서비스한다(/sample 샘플복지관, /demo 예시, 앞으로 더).
 *   그런데 deploy/manifest.webmanifest 에 `"start_url": "/sample"` 가 박혀 있어서, /demo 에서
 *   '홈 화면에 추가' 를 하면 앱이 '/sample' 로 열렸다. 단순한 혼동이 아니다 — /sample 표지는 로그인 없이
 *   GET /api/public/sample/classes 로 샘플복지관의 **실제 수업 이름**을 보여 준다. 평가자가 남의
 *   기관 실데이터를 보게 되므로, 데이터 분리를 요구조건으로 건 평가에서 그대로 결함이 된다.
 *
 * 고친 방법과, 이 검사가 지키는 것
 *   start_url 멤버를 **통째로 지웠다.** 멤버가 없으면 명세가 '매니페스트를 링크한 문서의 URL' 을
 *   기본값으로 쓰기 때문에(MDN, Web App Manifest > start_url), 설치한 자리가 곧 시작 주소가 된다.
 *   그래서 이 검사는 "값이 맞는가" 가 아니라 **기관 주소가 어디에도 박혀 있지 않은가** 를 본다 —
 *   start_url 을 되돌리는 것도, 대신 scope 에 슬러그를 박는 우회도 같이 막는다.
 *   그리고 지우다가 같이 날아가기 쉬운 필수 멤버와, 이 기본값 동작의 전제인 index.html 의
 *   <link rel="manifest"> 가 살아 있는지도 함께 본다(링크가 없으면 기본값 동작 자체가 성립하지 않는다).
 */
import fs from "node:fs";

const manifestPath = new URL("../deploy/manifest.webmanifest", import.meta.url);
const indexPath = new URL("../deploy/index.html", import.meta.url);
const raw = fs.readFileSync(manifestPath, "utf8");
const html = fs.readFileSync(indexPath, "utf8");

let pass = 0, fail = 0;
const section = t => console.log("\n▌" + t);
const ok = (c, m) => { c ? (pass++, console.log("  ✓ " + m)) : (fail++, console.log("  ✗ " + m)); };

section("1. 매니페스트가 읽히는 JSON 이다");
let manifest = null, parseError = null;
try { manifest = JSON.parse(raw); } catch (e) { parseError = e; }
ok(manifest !== null,
   "deploy/manifest.webmanifest 가 유효한 JSON 이다" +
   (parseError ? ` — JSON.parse 실패: ${parseError.message}. 멤버를 지울 때 앞뒤 쉼표가 남았는지 보라` : ""));
if (manifest === null) { console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`); process.exit(1); }
ok(typeof manifest === "object" && !Array.isArray(manifest), "최상위가 객체다");

section("2. ★ start_url 멤버가 없다 — 이 검사의 핵심");
ok(!("start_url" in manifest),
   "★ start_url 멤버가 없다 — 다시 넣지 말 것. 이 PWA 는 한 벌의 파일로 여러 기관을 서비스한다" +
   "(/sample, /demo, 앞으로 더). start_url 을 적으면 그 값 하나가 모든 기관의 홈 화면 아이콘에 박혀서, " +
   "다른 기관에서 설치한 사용자가 앱을 열면 적힌 기관으로 끌려간다. /sample 표지는 로그인 없이 실제 수업 " +
   "이름을 보여 주므로 남의 기관 실데이터 노출로 이어진다. 멤버가 없으면 명세가 '매니페스트를 링크한 " +
   "문서의 URL' 을 기본값으로 쓰므로(MDN, Web App Manifest > start_url), 설치한 자리가 곧 시작 주소가 " +
   "된다 — 지금 값이 필요해 보인다면 그것이 바로 넣으면 안 되는 이유다. 자세한 내력은 매니페스트 맨 위 " +
   "_comment_start_url 에 있다" +
   ("start_url" in manifest ? ` (지금 들어 있는 값: ${JSON.stringify(manifest.start_url)})` : ""));

section("3. 어떤 멤버에도 기관 슬러그가 박혀 있지 않다 (우회 차단)");
// 알려진 슬러그는 이름으로 직접 막고, 모르는 슬러그는 '확장자 없는 경로 첫 칸' 규칙으로 막는다.
// (/icon-512.png 같은 정적 파일은 점이 있으므로 통과한다.)
const KNOWN_SLUGS = ["sample", "demo"];
const strings = [];
(function walk(node, path) {
  if (typeof node === "string") { strings.push({ path, value: node }); return; }
  if (Array.isArray(node)) { node.forEach((v, i) => walk(v, `${path}[${i}]`)); return; }
  if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith("_comment")) continue; // 설명 주석은 슬러그를 예시로 적으므로 검사 대상이 아니다
      walk(v, path ? `${path}.${k}` : k);
    }
  }
})(manifest, "");

const slugHits = strings.filter(s => KNOWN_SLUGS.some(g => new RegExp(`(^|/)${g}(/|$)`).test(s.value)));
ok(slugHits.length === 0,
   "★ 알려진 기관 슬러그(" + KNOWN_SLUGS.join(", ") + ")가 어떤 멤버 값에도 없다 — " +
   "start_url 을 지운 자리를 다른 멤버로 메우면 같은 사고가 그대로 돌아온다" +
   (slugHits.length ? ` (발견: ${slugHits.map(h => `${h.path}=${JSON.stringify(h.value)}`).join(", ")})` : ""));

const pathHits = strings.filter(s => {
  const m = /^\/([^/?#]+)/.exec(s.value);
  return m && !m[1].includes("."); // 첫 칸에 확장자가 없으면 파일이 아니라 기관 경로로 본다
});
ok(pathHits.length === 0,
   "★ 확장자 없는 경로 첫 칸(= 기관 주소로 보이는 값)이 어떤 멤버에도 없다 — 새 기관 슬러그도 여기서 걸린다" +
   (pathHits.length ? ` (발견: ${pathHits.map(h => `${h.path}=${JSON.stringify(h.value)}`).join(", ")})` : ""));

ok(manifest.scope === "/",
   "★ scope 가 \"/\" 다 — 특정 슬러그를 박으면 다른 기관 화면이 앱 범위 밖으로 튕긴다" +
   (manifest.scope === "/" ? "" : ` (지금 값: ${JSON.stringify(manifest.scope)})`));

section("4. 필수 멤버가 그대로 살아 있다 (지우다 같이 날리는 사고 방지)");
ok(manifest.name === "오늘의연결", `name 이 "오늘의연결" 이다 (지금: ${JSON.stringify(manifest.name)})`);
ok(manifest.short_name === "오늘의연결", `short_name 이 "오늘의연결" 이다 (지금: ${JSON.stringify(manifest.short_name)})`);
ok(manifest.display === "standalone", `display 가 "standalone" 이다 (지금: ${JSON.stringify(manifest.display)})`);
ok(typeof manifest.background_color === "string" && typeof manifest.theme_color === "string",
   "background_color · theme_color 가 남아 있다");
ok(Array.isArray(manifest.icons) && manifest.icons.length > 0, "icons 배열이 비어 있지 않다");
ok(manifest.icons.every(i => i && typeof i.src === "string" && typeof i.sizes === "string" && typeof i.type === "string"),
   "아이콘마다 src · sizes · type 이 있다");
ok(manifest.icons.some(i => (i.purpose || "").split(/\s+/).includes("maskable")),
   "maskable 아이콘이 하나 이상 있다 — 홈 화면 아이콘이 잘리지 않게 한다");
ok(typeof manifest._comment_start_url === "string" && manifest._comment_start_url.includes("start_url"),
   "★ start_url 을 왜 비워 뒀는지 적은 _comment_start_url 이 남아 있다 — 이게 없으면 다음 사람이 그냥 넣는다");

section("5. index.html 이 이 매니페스트를 링크한다 (기본값 동작의 전제)");
const linkTag = /<link[^>]+rel=["']?manifest["']?[^>]*>/i.exec(html);
ok(!!linkTag,
   "★ deploy/index.html 에 <link rel=\"manifest\"> 가 있다 — 이 링크가 없으면 브라우저가 매니페스트를 " +
   "읽지 않고, '링크한 문서의 URL 을 start_url 로 쓴다' 는 기본값 동작 자체가 성립하지 않는다");
ok(!!linkTag && /href=["']?\/manifest\.webmanifest["']?/i.test(linkTag[0]),
   "링크가 /manifest.webmanifest 를 가리킨다" + (linkTag ? ` (지금: ${linkTag[0]})` : ""));

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══`);
process.exit(fail ? 1 : 0);
