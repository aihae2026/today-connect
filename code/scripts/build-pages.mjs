/*
 * Cloudflare Pages 빌드 — deploy/ 에서 공개할 파일만 dist/ 로 옮긴다.
 *
 * Pages 설정
 *   빌드 명령       node scripts/build-pages.mjs
 *   빌드 출력 디렉터리  dist
 *
 * 배열은 두 개다 — 어느 쪽에 넣느냐가 "없을 때 어떻게 되는가" 를 정한다.
 *
 *   PUBLIC    반드시 있어야 하는 파일. 하나라도 없으면 빌드를 멈춘다(process.exit(1)).
 *             화면의 주요 버튼이 이 파일을 가리키므로, 없는 채로 배포되면 담당자가 404 를 받는다.
 *             404 를 내보내느니 배포를 막는 편이 낫다.
 *
 *   OPTIONAL  있으면 싣고, 없으면 건너뛴다(빌드는 계속된다).
 *             아직 최종본이 올라오지 않은 파일(예: 사용 매뉴얼)이 여기 들어간다.
 *             단, 빠진 것은 빌드 로그 끝에 반드시 이름을 찍는다 —
 *             조용히 빠지면 "링크가 왜 죽었는지" 를 나중에 아무도 알 수 없다.
 *
 * 운영값(2026-11-05) — deploy/index.html · deploy/_headers 는 **예시 값이 든 원본**이다. 복사한 뒤 그 두 파일만
 * config/deploy.json(또는 TC_CONFIG)의 값으로 정해진 자리를 바꿔 쓴다(scripts/tc-config.mjs RENDERED).
 * 설정 파일이 없으면 빌드를 멈춘다 — 예시 값이 운영에 조용히 나가지 않게.
 *
 * 공개할 파일이 생기면 둘 중 맞는 배열에 추가한다. PUBLIC 에도 OPTIONAL 에도 없는 파일은 올라가지 않는다.
 * 내려받을 파일(zip·매뉴얼)은 download/ 아래에 둔다 — deploy/sw.js 가 /download/ 아래를 통째로
 * 셸 캐시에서 빼고 항상 네트워크로 받게 한다(test/front-install-sw-test.mjs 가 두 목록을 대조한다).
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadConfig, configPath, RENDERED } from "./tc-config.mjs";

const SRC = "deploy";
const OUT = "dist";

const PUBLIC = [
  "index.html",
  "redirect.html",
  "robots.txt",
  "_headers",
  "_redirects",
  "manifest.webmanifest",
  "sw.js",
  "icon-512.png",
  "icon-192.png",
  "tc-sync.js",
  /* 엑셀 공유 모듈 — index.html 이 <script src="/tc-xlsx.js"> 로 싣는다. 빠지면 _redirects 가 index.html 을 돌려줘
     엑셀 내려받기·올리기가 죽는다(2026-10-14 배포에서 실제로 빠졌다 — test/front-pages-build-files-test.mjs). */
  "tc-xlsx.js",
  "paper-flip.js",
  /* ★ W16(2026-11-01) Rust(WASM) 판 — rust/wasm/tc-web/build.sh 가 만들어 **커밋한** 결과물이다(Pages 빌드 환경에는 cargo 가 없다).
     여기서는 복사만 한다. 빠지면 _redirects 가 index.html 을 돌려줘 스크립트 오류가 나고, 화면은 JS 판으로 돈다. */
  "wasm/tc-web.js",
  "download/todaysconnection-sync-installer.zip",
  /* 포터블본이 주 경로다 — 압축만 풀면 돌기 때문에 설치 권한이 없는 담당자 PC 에서도 막히지 않는다.
     화면의 [설치 없이 실행하기] 가 이 파일을 가리키므로 없으면 빌드를 멈춰야 한다. */
  "download/todaysconnection-local-first-portable.zip",
];

/* 선택 파일 — 없어도 배포는 된다.
   사용 매뉴얼은 담당자가 최종본을 직접 올릴 예정이라 지금 저장소에 없다.
   이것을 PUBLIC 에 두면 파일이 올라올 때까지 배포 전체가 막힌다.
   그래서 OPTIONAL 로 내리고, 화면에서는 파일 존재를 확인한 뒤에만 버튼을 켠다
   (deploy/index.html 의 checkManualReady() 참고 — 파일만 올리면 코드 수정 없이 켜진다). */
const OPTIONAL = [
  /* ★ 2026-10-14 PC 원본 판 설치본(agent/scripts/build.mjs 결과물). 아직 deploy/download/ 에 없다 — Windows 실기 확인 뒤
     사용자가 넣는다. 없으면 현행 todaysconnection-sync-installer.zip 으로 배포가 그대로 진행되고(위 PUBLIC),
     화면은 HEAD 로 이 파일이 있는지 보고 있을 때만 카드를 바꾼다(index.html checkPcInstallerReady). */
  "download/todaysconnection-pc-original-installer.zip",
  "download/todaysconnection-local-first-manual.txt",
  "fonts/nanum-handwriting-grandpa-ks.woff2",
  "fonts/nanum-handwriting-grandpa-rest.woff2",
  "fonts/tc-square-round-regular.woff2",
  "fonts/tc-square-round-bold.woff2",
  "fonts/OFL.txt",
  /* 손글씨 폰트(나눔손글씨 할아버지의나눔). **두 벌인 것이 정상이다** —
     원본이 5.4MB 라 통째로 WOFF2 로 만들어도 2.86MB 다. 주 사용자가 현장에서 휴대폰으로
     출석을 찍는 강사라 그대로 얹을 수 없어, Google Fonts 가 한국어에 쓰는 방식대로
     unicode-range 로 쪼갰다(CSS 는 deploy/fonts/font-face.css 에 만들어 뒀다).
       · -ks    상용 음절 2,350자 + 영문·숫자·기호   560,592바이트 ← 사실상 이것만 받는다
       · -rest  나머지 음절 8,822자                2,474,812바이트 ← 희귀 음절이 나올 때만
     한글 11,172자를 **하나도 버리지 않았다**(2,350 + 8,822 = 11,172, 겹침 0).
     참여자 이름에 희귀 음절이 있어도 네모로 깨지지 않는다 — 그때 -rest 를 받아 온다.
     **둘 중 하나만 올리지 말 것.** -rest 가 빠지면 드문 이름만 골라서 깨지는데,
     그건 현장에서 재현도 안 되고 원인도 안 보이는 최악의 형태로 터진다.

     PUBLIC 이 아니라 여기에 둔 이유 —
     이 파일이 없어도 화면은 대체 글꼴로 **그대로 동작한다**. 글씨체만 바뀔 뿐 눌리는 버튼도,
     찍히는 출석도 그대로다. [설치본 받기] 가 404 를 뱉는 zip 과는 성격이 아예 다르다.
     급한 수정을 내보내야 하는 날에 글꼴 하나 때문에 배포 전체를 막을 이유가 없다.
     대신 **조용히 빠지지는 않는다** — 없으면 빌드 로그 맨 끝에 이름이 찍힌다(optionalMissing).
     글꼴이 통째로 사라진 화면은 누구 눈에나 띄지만 "왜" 는 아무도 모른다. 그 답을 로그가 말해 준다.

     OFL.txt 는 그 글꼴의 라이선스 전문이다. 웹폰트로 서빙하는 것은 SIL OFL 1.1 이 말하는
     재배포라서 "each copy contains the above copyright notice and this license" 가 걸린다.
     그래서 글꼴과 **같이 올라가야 한다** — 둘을 떼어 놓지 말 것.
     (다만 이것 하나가 빠졌다고 고지 의무가 곧장 깨지지는 않는다. OFL 은 라이선스를 "machine-readable
      metadata fields" 에 넣는 것도 인정하는데, woff2 파일 자체의 name 테이블에 저작권(nameID 0)과
      라이선스(nameID 13·14)를 넣어 두었다. OFL.txt 는 사람이 읽으라고 두는 두 번째 사본이다.)

     ★ 2026-09-16 — 서체가 **두 벌**이 됐다(tc-square-round-*). 화면이 이렇게 갈린다 —
       · 손글씨(nanum-handwriting-grandpa-*)  강사 동선: 진입 표지 · 공개 첫 화면 · 코드 게이트 · 출석부
       · 라운드(tc-square-round-*)            그 밖: 담당자·관리자·개발자 업무 화면
     라운드는 **-ks/-rest 로 쪼개지 않았다. 한 굵기에 파일 하나가 정상이다.**
     손글씨처럼 쪼갤 이유가 없었기 때문인데, 사유가 좀 뜻밖이다 —
     나눔스퀘어라운드 원본은 현대 한글 11,172자 중 **진짜 글리프가 2,479자뿐**이고
     나머지 8,693자는 cmap 에만 있고 속이 비어 있다(원본 8개 파일 전부 실측 확인).
     빈 글자를 실으면 네모조차 안 그려지고 **글자가 통째로 사라지므로**, 속이 찬 글자만 담았다.
     그래서 한 벌이 160KB 밖에 안 되고, 쪼개 봐야 이득이 10KB 미만이다.
       · tc-square-round-regular.woff2  159,772바이트  (weight 400)
       · tc-square-round-bold.woff2     164,764바이트  (weight 700) ← 이 한 벌이 합성 굵게를 없앤다
     **네 개 중 하나라도 빠지면 그 화면만 대체 글꼴로 돈다.** 동작은 그대로다.
     Bold 만 빠지는 경우가 제일 고약하다 — 글씨는 나오는데 굵은 자리가 도로 합성으로 뭉개진다.
     라운드도 OFL 1.1 이고 같은 OFL.txt 가 두 서체를 함께 덮는다(§ 로 나눠 적어 뒀다). */
];

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

/* ★ 2026-11-12 — 공개 저장소에는 설치 ZIP(download/*, 빌드 산출물)이 없다. 시험·공개본에서 Pages 빌드를 돌릴 수 있게
   TC_DOWNLOADS_OPTIONAL=1 이면 download/* 필수 파일이 없어도 멈추지 않고 빠진 이름을 끝에 찍는다.
   운영 배포(Pages 빌드·deploy 스크립트)는 이 값을 쓰지 않으므로 설치본 없이 배포되는 일은 그대로 막힌다. */
const DOWNLOADS_OPTIONAL = process.env.TC_DOWNLOADS_OPTIONAL === "1";
const downloadsSkipped = PUBLIC.filter((f) => DOWNLOADS_OPTIONAL && f.startsWith("download/") && !fs.existsSync(path.join(SRC, f)));
const missing = PUBLIC.filter((f) => !fs.existsSync(path.join(SRC, f)) && !downloadsSkipped.includes(f));
if (missing.length) {
  console.error("빌드 중단 — 없는 필수 파일:", missing.join(", "));
  process.exit(1);
}

/* 선택 파일은 있는 것만 싣는다. 빠진 것은 아래에서 이름을 찍는다. */
const optionalFound = OPTIONAL.filter((f) => fs.existsSync(path.join(SRC, f)));
const optionalMissing = OPTIONAL.filter((f) => !fs.existsSync(path.join(SRC, f)));

const COPY = [...PUBLIC.filter((f) => !downloadsSkipped.includes(f)), ...optionalFound];

let CFG;
try { CFG = loadConfig(); } catch (e) { console.error("빌드 중단 — " + e.message); process.exit(1); }

for (const f of COPY) {
  const to = path.join(OUT, f);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (RENDERED[f]) fs.writeFileSync(to, RENDERED[f](fs.readFileSync(path.join(SRC, f), "utf8"), CFG));
  else fs.copyFileSync(path.join(SRC, f), to);
}

/* 판 표시(2026-11-04) — 화면 아래 "v1.0.0 (8ccb202)" 의 원본. 루트 VERSION + 빌드한 커밋의 짧은 해시를
   dist/version.json 으로 **새로 만든다**(deploy/ 의 파일은 한 바이트도 바꾸지 않는다 — verify-live.sh 의
   "라이브 파일 = HEAD 파일" 해시 대조가 그대로 성립한다). 커밋은 Pages 가 주는 CF_PAGES_COMMIT_SHA 를 먼저,
   없으면 git, 그것도 없으면 "unknown". 화면은 이 파일을 못 읽으면 판 줄을 숨길 뿐이다. */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");   /* 시험은 다른 cwd 에서 이 스크립트를 부른다 */
const VERSION = fs.readFileSync(path.join(REPO, "VERSION"), "utf8").trim();
let commit = (process.env.CF_PAGES_COMMIT_SHA || "").slice(0, 7);
if (!commit) { try { commit = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { commit = "unknown"; } }
fs.writeFileSync(path.join(OUT, "version.json"), JSON.stringify({ version: VERSION, commit }) + "\n");
COPY.push("version.json");

const total = COPY.reduce((n, f) => n + fs.statSync(path.join(OUT, f)).size, 0);
console.log(`${OUT}/ 에 ${COPY.length}개 · ${(total / 1048576).toFixed(1)}MB`);
for (const f of PUBLIC) if (!downloadsSkipped.includes(f)) console.log("  " + f);
for (const f of optionalFound) console.log("  " + f + "   (선택 — 있어서 실었습니다)");
console.log(`  version.json   (빌드가 만듦 — v${VERSION} (${commit}))`);
console.log(`  설정: ${path.relative(REPO, configPath())} → ${Object.keys(RENDERED).join(" · ")} 의 운영값 자리를 채움`);

/* 조용한 실패 금지 — 빠진 선택 파일은 빌드 로그 맨 끝에 반드시 남긴다.
   화면의 [사용 매뉴얼] 버튼이 '준비 중' 으로 남아 있는 이유가 여기 적힌다. */
console.log("");
if (downloadsSkipped.length) {
  console.log(`설치 파일 ${downloadsSkipped.length}개가 없어 싣지 않았습니다(TC_DOWNLOADS_OPTIONAL=1 — 시험·공개본 빌드):`);
  for (const f of downloadsSkipped) console.log("  - " + f);
}
if (optionalMissing.length) {
  console.log(`선택 파일 ${optionalMissing.length}개가 없어 싣지 않았습니다 — 빌드는 정상입니다:`);
  for (const f of optionalMissing) console.log("  - " + f);
  console.log("  → deploy/ 아래 같은 경로에 파일을 올리고 다시 배포하면 저절로 반영됩니다.");
  console.log("    (매뉴얼은 화면의 버튼이 켜지고, 글꼴은 대체 글꼴에서 손글씨로 돌아옵니다.)");
} else {
  console.log("선택 파일이 모두 실렸습니다 — 빠진 것 없음.");
}
