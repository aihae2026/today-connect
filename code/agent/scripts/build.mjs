#!/usr/bin/env node
/* 배포용 묶음 만들기 —  npm run package  한 번으로 끝난다.
 *
 * 만들어지는 것
 *   dist/오늘의연결-동기화-설치본/   ← 이 폴더를 압축해 기관에 보낸다 (Windows)
 *   dist/확인용-macos/               ← 이 맥에서 실제로 돌려 보기 위한 것. 기관에 보내지 않는다
 *
 * ───────────────────────────────────────────────────────────────────────────
 * ★ 왜 pkg(@yao-pkg/pkg) 인가 — Node 내장 SEA 를 쓰지 않은 이유
 *
 *   Node 20+ 의 SEA(single executable application)가 "공식" 방법이지만
 *   **교차 빌드를 못 합니다.** 윈도우용 실행파일은 윈도우에서만 만들 수 있습니다.
 *   이 프로젝트의 개발·인수인계는 맥에서 이뤄지고, 기관 PC 는 전부 윈도우입니다.
 *   빌드를 위해 윈도우 PC 를 하나 더 관리해야 한다면 그 자체가 인수인계의 부담이 됩니다.
 *   pkg 는 대상 플랫폼의 Node 바이너리를 내려받아 붙이는 방식이라 맥에서 win-x64 를 만듭니다.
 *   (vercel/pkg 는 보관 상태라 유지보수 포크인 @yao-pkg/pkg 를 씁니다.)
 *
 * ★ 왜 esbuild 로 한 번 묶은 뒤 pkg 에 넣는가
 *
 *   pkg 를 소스(src/index.mjs)에 바로 걸어 보았더니 ESM 을 CJS 로 바꾸는 단계에서
 *   package.json 의 exports 하위경로(`csv-parse/sync` 등)를 못 찾아 실행 중 죽었습니다.
 *     Error: Cannot find module 'csv-parse/sync'
 *   esbuild 는 exports 맵을 정확히 해석하므로, 먼저 CJS 한 덩어리로 묶어 그것을 pkg 에 넘깁니다.
 *   덤으로 pkg 가 node_modules 를 훑을 필요가 없어져 빌드가 빨라지고 결과도 작아집니다.
 *
 * ★ import.meta.url 을 --define 으로 갈아 끼우는 이유
 *
 *   CJS 로 내보내면 esbuild 는 import.meta 를 빈 객체로 만듭니다(그리고 경고합니다).
 *   src/paths.mjs 는 자기 위치를 알아야 web/ 자산을 찾을 수 있으므로,
 *   묶음 파일 자신의 경로를 가리키는 값으로 바꿔 넣습니다.
 *   묶음 파일을 build/ 에 두는 것도 이 때문입니다 — 개발에서는 src/ 의 한 칸 위가 agent/,
 *   실행파일에서는 build/ 의 한 칸 위가 /snapshot/agent/ 로 **깊이가 같아집니다.**
 * ★ 빌드 중에 나오지만 무시해도 되는 경고 둘
 *
 *   "Cannot resolve 'mod'"  — express 의 뷰 엔진 로더(lib/view.js)가 확장자로 템플릿 엔진을
 *     동적 require 하는 자리입니다. 이 프로그램은 res.render 를 쓰지 않고 정적 파일과 JSON 만
 *     내보내므로 그 줄에 닿지 않습니다.
 *   "@sec-ant/readable-stream ... bytecode" — got 의 하위 의존성 하나가 최상위 await 를 써서
 *     pkg 가 바이트코드로 못 바꾼다는 말입니다. --public 이라 소스 그대로 실려 문제가 없습니다.
 *
 *   ★ 둘 다 "무시해도 된다"는 것을 맥용 실행파일을 실제로 돌려 확인했습니다.
 * ───────────────────────────────────────────────────────────────────────────
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWriteStream } from "node:fs";        /* 5단계 압축 — 스트림만 필요하다 */
/* archiver 8 은 ESM 이고 default export 가 없다 — 형식별 클래스를 직접 가져다 쓴다
   (ZipArchive 가 생성자에서 zip 모듈을 붙여 준다. Archiver 기반 클래스만 쓰면 모듈이 비어 죽는다). */
import { ZipArchive } from "archiver";
import * as esbuild from "esbuild";
import { exec as pkgExec } from "@yao-pkg/pkg";
import { execFileSync } from "node:child_process";
import { pcRuntimeOk, PC_NODE_MIN } from "../src/pc/runtime.mjs";
import { assertKnownDynamicRequires } from "./local-first-bundle.mjs";

const 뿌리 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const 짓기 = (...p) => path.join(뿌리, ...p);

/* pkg 가 붙일 Node 런타임. package.json 의 engines(>=20)보다 위여야 하고,
   pkg 가 미리 만들어 둔 바이너리가 있는 버전이어야 한다. */
/* ★ PC 원본 모드는 node:sqlite(DatabaseSync·backup)를 쓴다. backup() 은 Node 22.16+ / 23.8+ / 24+ 에만 있다.
   대상은 **node22** 다(2026-10-14 X2 — node24 로 올렸더니 설치본 zip 이 37.7MB 로 Cloudflare Pages 파일당 한도 25MiB 를
   넘었다. node22 판은 23.7MB). node22 가 22.16 이상인지는 "운"에 맡기지 않는다 — pkg 는 pkg-fetch 의 patches.json 에 적힌
   그 주 버전의 **정확한 패치 버전**(지금 v22.23.2)을 받아 붙이므로, 빌드 전에 그 값을 읽어 PC 원본 최소(${PC_NODE_MIN})를
   보장하는지 확인하고 모자라면 멈춘다. (verifier-3 가 pkg 의 v22.23.2 에 sqlite.backup 이 있음을 실측했다.)
   빌드 뒤에는 이 PC 에서 돌릴 수 있는 실행 파일을 --runtime-version 으로 붙은 런타임(process.versions.node)까지 직접 확인하고,
   실행 중에도 src/index.mjs 가 PC 원본 모드·--migrate 기동 전에 같은 검사(pc/runtime.mjs)로 막는다 — server 모드는 영향 없음. */
const 대상 = [
  { 이름: "node22-win-x64",      출력: "dist/오늘의연결-동기화-설치본/오늘의연결-동기화.exe", 이PC: process.platform === "win32" && process.arch === "x64" },
  { 이름: "node22-macos-arm64",  출력: "dist/확인용-macos/오늘의연결-동기화", 이PC: process.platform === "darwin" && process.arch === "arm64" },
];
/** pkg-fetch 가 그 주 버전에 붙일 정확한 Node 버전(patches.json 의 키). 못 찾으면 null. */
async function pkgNodeVersion(major) {
  try {
    const p = JSON.parse(await fs.readFile(짓기("node_modules/@yao-pkg/pkg-fetch/patches/patches.json"), "utf8"));
    const v = Object.keys(p).map((k) => k.replace(/^v/, "")).filter((k) => k.split(".")[0] === String(major)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).pop();
    return v || null;
  } catch { return null; }
}
for (const t of 대상) {
  const 주버전 = Number(/^node(\d+)-/.exec(t.이름)?.[1]);
  const 붙일버전 = await pkgNodeVersion(주버전);
  if (!붙일버전 || !pcRuntimeOk(붙일버전)) throw new Error(`pkg 대상 ${t.이름} 이 붙일 Node(${붙일버전 || "알 수 없음"})가 PC 원본 모드 최소(${PC_NODE_MIN}, node:sqlite backup)보다 낮거나 확인되지 않습니다. @yao-pkg/pkg-fetch 를 올리거나 대상을 바꾸십시오.`);
  t.노드 = 붙일버전;
}

const 보낼폴더 = 짓기("dist/오늘의연결-동기화-설치본");

const 알림 = (t) => console.log(t);

/* ── 1. 지난 결과 치우기 ─────────────────────────────────────────────── */
알림("[1/4] 지난 빌드 결과를 지웁니다");
await fs.rm(짓기("build"), { recursive: true, force: true });
await fs.rm(짓기("dist"), { recursive: true, force: true });

/* ── 2. esbuild — ESM 여러 파일 → CJS 한 덩어리 ──────────────────────── */
알림("[2/4] 소스를 한 덩어리로 묶습니다 (esbuild)");
const 묶음 = 짓기("build/bundle.cjs");
await esbuild.build({
  entryPoints: [짓기("src/index.mjs")],
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  outfile: 묶음,
  /* 묶음 파일 자신의 경로. paths.mjs 가 이 값으로 자산 위치를 잡는다(위 주석 참고). */
  define: { "import.meta.url": "__tc_bundle_url" },
  banner: { js: "const __tc_bundle_url = require('node:url').pathToFileURL(__filename).href;" },
  /* ★ 2026-11-25 — 묶지 않는 모듈(node: 내장)의 import() 는 CJS 묶음에 그대로 남는데, pkg 실행 파일 안에서는
     "A dynamic import callback was not specified." 로 죽는다(src/pc/app/session.mjs openBrowser 의 import('node:child_process') —
     --open·바탕화면 바로가기가 화면을 열다가 프로그램째 꺼졌다. 맥 확인용 실행 파일로 실측). require 로 바꿔 묶게 한다. */
  supported: { "dynamic-import": false },
  logLevel: "warning",
});
알림(`      → ${path.relative(뿌리, 묶음)} (${((await fs.stat(묶음)).size / 1024 / 1024).toFixed(1)} MB)`);
/* PC 원본 모드의 엑셀 공유 모듈(deploy/tc-xlsx.js)은 store-adapter 가 **정적 import** 하므로 위 묶음에 들어간다
   (예전: require(경로) 라 묶이지 않아 build/tc-xlsx.js 사본 + TC_XLSX_PATH 로 우회 — 2026-10-14 정식화로 사본 불필요).
   묶음에 실제로 들어갔는지 확인한다 — 빠지면 실행 파일의 폴더 동기화가 죽는다. TC_XLSX_PATH 는 여전히 덮어쓰기용으로 남아 있다. */
if (!(await fs.readFile(묶음, "utf8")).includes("fsPlanFromWorkbook")) throw new Error("엑셀 공유 모듈(tc-xlsx.js)이 묶음에 들어가지 않았습니다(store-adapter 의 import 확인).");
알림("      → 엑셀 공유 모듈(tc-xlsx.js) 묶음 포함 확인");
/* "Cannot resolve 'mod'" 경고의 출처가 express 뷰 엔진 로더 한 곳뿐인지 확인한다(그 밖의 동적 require 는 실행 파일에서 죽을 수 있다). */
assertKnownDynamicRequires(await fs.readFile(묶음, "utf8"));
/* 위 supported 설정이 빠지면 실행 파일에서 죽는 import() 가 다시 생긴다 — 묶음에 남았으면 멈춘다(주석 속 타입 표기 import('…') 는 제외). */
{
  const 남은import = (await fs.readFile(묶음, "utf8")).split("\n").filter((줄) => /(?:^|[^\w$.'"`])import\(\s*["'`]/.test(줄) && !/^\s*(?:\/\/|\*|\/\*)/.test(줄) && !/@type|@param|@returns/.test(줄));
  if (남은import.length) throw new Error(`묶음에 import() 가 남았습니다 — pkg 실행 파일에서 "A dynamic import callback was not specified" 로 죽습니다:\n${남은import.slice(0, 5).join("\n")}`);
}
알림("      → 실행 파일에서 죽는 import() 없음 확인");
알림("      → 동적 require 는 express 뷰 로더(render 미사용 — 닿지 않음) 하나뿐 확인");

/* ── 3. pkg — 대상마다 실행파일 하나 ─────────────────────────────────── */
알림("[3/4] 실행파일을 만듭니다 (pkg)");
for (const t of 대상) {
  const out = 짓기(t.출력);
  await fs.mkdir(path.dirname(out), { recursive: true });
  알림(`      · ${t.이름} (Node ${t.노드})`);
  /* -c package.json : 자산 목록(web/**)을 그 안의 "pkg" 항목에서 읽는다.
     자산 경로는 package.json 이 있는 폴더 기준이라 /snapshot/agent/web 에 실린다.
     --public : 우리 코드를 바이트코드로 감추지 않는다. 감출 이유가 없고(오픈소스),
                바이트코드 생성이 실패하는 의존성 하나 때문에 빌드가 흔들리는 것을 막는다. */
  await pkgExec(["--config", 짓기("package.json"), "--targets", t.이름, "--output", out, "--public", 묶음]);
  const st = await fs.stat(out).catch(() => null);
  if (!st) throw new Error(`${t.이름} 실행파일이 만들어지지 않았습니다.`);
  await fs.chmod(out, 0o755);
  알림(`        → ${path.relative(뿌리, out)} (${(st.size / 1024 / 1024).toFixed(1)} MB)`);
  if (t.이PC) { /* 붙은 런타임을 직접 확인(process.versions.node) — 이 PC 에서 돌릴 수 있는 대상만 */
    const 런타임 = JSON.parse(execFileSync(out, ["--runtime-version"], { encoding: "utf8", timeout: 60_000 }).trim().split("\n").pop());
    if (!런타임.pcOk) throw new Error(`${t.이름} 실행파일의 Node ${런타임.node} 는 PC 원본 모드 최소(${PC_NODE_MIN})보다 낮습니다.`);
    알림(`        → 런타임 Node ${런타임.node} (PC 원본 모드 가능)`);
  } else 알림(`        → 런타임 확인은 ${t.이름} 실기에서: 실행파일 --runtime-version`);
}

/* ── 4. 보낼 폴더 채우기 ─────────────────────────────────────────────── */
알림("[4/6] 설치본 폴더를 채웁니다");

/* 그대로 복사할 것 */
for (const [원본, 대상경로] of [
  ["config.example.json",              "config.example.json"],
  ["installer/설치.bat",               "설치.bat"],
  /* PC 원본 전환 기관용 — 같은 실행 파일, 설치 스크립트에 -PcMode 만 더한다(ASCII 전용 .bat). */
  ["installer/pc-original-install.bat", "pc-original-install.bat"],
  ["installer/제거.bat",               "제거.bat"],
  ["installer/회원명부-양식.csv",       "회원명부-양식.csv"],
  /* 오픈소스 배포본 — 라이선스·고지 파일을 함께 넣는다(local-first ZIP 과 같다). */
  ["../LICENSE",                       "LICENSE"],
  ["../NOTICE",                        "NOTICE"],
  ["../THIRD-PARTY-NOTICES.md",        "THIRD-PARTY-NOTICES.md"],
]) {
  const to = path.join(보낼폴더, 대상경로);
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.copyFile(짓기(원본), to);
}

/* 담당자가 메모장으로 여는 파일만 윈도우식으로 바꿔 넣는다 —
   BOM 이 없으면 옛 메모장이 한글을 깨뜨리고, 줄바꿈이 LF 뿐이면 한 줄로 붙어 보인다. */
const 안내 = await fs.readFile(짓기("installer/안내.txt"), "utf8");
await fs.writeFile(path.join(보낼폴더, "안내.txt"),
  "﻿" + 안내.replace(/\r?\n/g, "\r\n"), "utf8");

/* ★ .ps1 에도 **BOM 을 붙인다.** 여기 예전에 ".ps1 은 PowerShell 이 UTF-8 을 알아서 읽으므로
   손대지 않는다" 고 적혀 있었는데, 그것은 PowerShell Core(pwsh) 6+ 얘기다.
   이 설치본이 실제로 쓰는 것은 **Windows PowerShell 5.1** 이고(install.ps1 첫 줄이
   `#requires -version 5.1`, 설치.bat 도 `pwsh` 가 아니라 `powershell`), 5.1 은 BOM 없는
   .ps1 을 UTF-8 이 아니라 **시스템 ANSI 코드페이지(한국 윈도우 = CP949)로 읽는다.**
   깨지는 것이 화면 문구뿐이면 그나마 낫다 — 이 스크립트는 `$뿌리 = "C:\오늘의연결"`,
   `$실행파일이름 = "오늘의연결-동기화.exe"`, 작업 스케줄러 이름, 시작프로그램 바로가기 이름을
   **한글 문자열 리터럴**로 들고 있다. 그것이 깨지면 복사할 파일을 못 찾고, 설치 폴더와
   작업 이름이 깨진 이름으로 만들어지며, uninstall.ps1 도 그 폴더를 못 찾아 제거가 안 된다.
   설치.bat 을 ASCII 로만 쓴 이유(cmd 의 코드페이지)와 같은 문제가 한 단계 뒤에서 재발한 것이다.
   원본에 이미 BOM 이 있어도 두 번 붙지 않도록 먼저 걷어낸다. */
for (const 이름 of ["install.ps1", "uninstall.ps1"]) {
  const 본문 = (await fs.readFile(짓기("installer/scripts", 이름), "utf8")).replace(/^\uFEFF/, "");
  const to = path.join(보낼폴더, "scripts", 이름);
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.writeFile(to, "﻿" + 본문.replace(/\r?\n/g, "\r\n"), "utf8");
}

/* config.example.json 도 메모장으로 열어 고치는 파일이라 줄바꿈만 맞춰 준다.
   ★ BOM 은 붙이지 않는다 — 이 파일을 그대로 config.json 으로 복사해 쓰는 경로가 있고,
   프로그램은 BOM 을 걷어내지만 애초에 붙이지 않는 편이 안전하다. */
const 예시 = await fs.readFile(짓기("config.example.json"), "utf8");
await fs.writeFile(path.join(보낼폴더, "config.example.json"), 예시.replace(/\r?\n/g, "\r\n"), "utf8");

/* ── 5. 압축까지 여기서 만든다 ────────────────────────────────────────────
   ★ 왜 빌드가 압축까지 하나 — 이 zip 은 이제 **기관 관리자가 동기화 키 발급 창에서 직접
     내려받는 파일**이다(deploy/index.html 의 [설치본 받기] → GitHub Releases 자산).
     사람이 손으로 압축하면 이름이 매번 달라지고, 이름이 달라지면 그 링크가 조용히 404 가 된다.
   ★ 파일 이름을 ASCII 로 둔 이유 — GitHub 릴리스 자산 URL 에 그대로 실리는 이름이다.
     한글 이름은 퍼센트 인코딩으로 바뀌어 담당자가 주소를 눈으로 확인할 수 없다.
     압축 **안**의 이름은 한글 그대로다(담당자가 탐색기에서 보는 것들).

   ★★ 왜 `zip` 명령이 아니라 archiver 인가 — 여기서 실제로 깨졌다.
     macOS 의 zip(Info-ZIP 3.0)은 한글 이름을 UTF-8 바이트로 넣지만 **UTF-8 플래그(범용
     비트 11)를 세우지 않고**, 그 옵션(-UN=UTF8)도 이 빌드의 zip 에는 없다("short option
     'N' not supported"). 플래그가 없으면 한국 윈도우 탐색기가 그 바이트를 **CP949 로 읽어**
     이름이 깨진 채 풀린다. 그러면 install.ps1 이 한글 이름을 리터럴로 찾다가
     ("오늘의연결-동기화.exe") 못 찾고 첫 줄에서 죽는다 — 설치가 아예 안 된다.
     설치.bat 을 ASCII 로만 쓴 이유(cmd 의 코드페이지)와 같은 함정이 **압축 파일명 표**에서
     한 번 더 나온 것이다.
   ★ 이름을 NFC 로 맞추는 이유 — macOS 의 readdir 은 한글을 NFD(자모 분해)로 돌려준다.
     그대로 넣으면 윈도우에서 자모가 풀어진 이름으로 만들어지고, install.ps1 의 NFC 리터럴과
     **바이트가 달라** 같은 증상이 난다(윈도우 파일 조회는 정규화를 해 주지 않는다).
   ★ 다 만든 뒤 플래그를 **실제로 검사한다.** 이 조건이 조용히 깨지면 기관에서 설치가
     실패하는데 개발자 맥에서는 아무 증상이 없다. 검사에 걸리면 zip 을 지우고 빌드를 세운다. */
/* ★ 2026-10-14 — PC 원본 판(같은 실행 파일 + pc-original-install.bat)은 이름을 따로 둔다. 웹 다운로드 카드는 이 파일이
   deploy/download/ 에 있으면 그것을, 없으면 현행 todaysconnection-sync-installer.zip 을 가리킨다(index.html checkPcInstallerReady).
   그래서 이 빌드 결과를 deploy/download/ 에 복사해 배포하는 것이 곧 "사이트 설치본 교체" 다 — Windows 실기 확인 뒤에. */
const zip이름 = "todaysconnection-pc-original-installer.zip";
const zip경로 = 짓기("dist", zip이름);
알림("");
알림("[5/6] 설치본을 압축합니다");
await fs.rm(zip경로, { force: true });

/** 폴더를 훑어 파일 목록을 만든다(압축 항목 이름은 보낼폴더 이름부터 시작한다). */
async function 파일목록(뿌리폴더, 접두 = path.basename(뿌리폴더)) {
  const 것들 = await fs.readdir(뿌리폴더, { withFileTypes: true });
  const 결과 = [];
  for (const e of 것들.sort((a, b) => a.name.localeCompare(b.name))) {
    const 실제 = path.join(뿌리폴더, e.name);
    /* 압축 안의 경로는 항상 / 로 두고 NFC 로 정규화한다. */
    const 안이름 = `${접두}/${e.name}`.normalize("NFC");
    if (e.isDirectory()) 결과.push(...await 파일목록(실제, 안이름));
    else 결과.push({ 실제, 안이름 });
  }
  return 결과;
}

const 넣을것 = await 파일목록(보낼폴더);
await new Promise((resolve, reject) => {
  const out = createWriteStream(zip경로);
  const zip = new ZipArchive({ zlib: { level: 9 } });
  out.on("close", resolve);
  out.on("error", reject);
  zip.on("warning", (e) => 알림(`        ⚠ ${e.message}`));
  zip.on("error", reject);
  zip.pipe(out);
  for (const f of 넣을것) zip.file(f.실제, { name: f.안이름 });
  zip.finalize();
});

/* ── 압축 파일명 표를 실제로 검사한다 ──
   ★ 지역 헤더(PK\x03\x04)를 찾아 훑지 않는다 — 64MB 짜리 압축 데이터 안에서 그 네 바이트가
     우연히 나오면 엉뚱한 자리를 이름으로 읽어 **빌드가 이유 없이 실패한다.**
     그래서 꼬리의 EOCD(PK\x05\x06)에서 중앙 디렉터리 위치와 항목 수를 읽고, 그 수만큼만
     정확히 걸어간다. 이름은 항목마다 길이가 적혀 있어 추측할 자리가 없다. */
{
  const buf = await fs.readFile(zip경로);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) {
    알림("        ⚠ 압축 꼬리(EOCD)를 찾지 못해 파일명 검사를 건너뜁니다.");
  } else {
    const 항목수 = buf.readUInt16LE(eocd + 10);
    let p = buf.readUInt32LE(eocd + 16), 한글것 = 0, 문제 = [];
    for (let n = 0; n < 항목수; n++) {
      if (buf.readUInt32LE(p) !== 0x02014b50) { 문제.push("중앙 디렉터리가 예상과 다릅니다"); break; }
      const 플래그 = buf.readUInt16LE(p + 8);
      const [ln, le, lc] = [buf.readUInt16LE(p + 28), buf.readUInt16LE(p + 30), buf.readUInt16LE(p + 32)];
      const 이름 = buf.toString("utf8", p + 46, p + 46 + ln);
      if (/[^\x00-\x7F]/.test(이름)) {
        한글것++;
        if (!(플래그 & 0x800)) 문제.push(`UTF-8 플래그 없음: ${이름}`);
        if (이름.normalize("NFC") !== 이름) 문제.push(`이름이 NFC 가 아님: ${이름}`);
      }
      p += 46 + ln + le + lc;
    }
    if (문제.length) {
      for (const m of 문제) 알림(`        ✗ ${m}`);
      await fs.rm(zip경로, { force: true });
      throw new Error("압축 안의 한글 파일명이 윈도우에서 깨집니다 — zip 을 지웠습니다(위 주석 참고).");
    }
    알림(`        항목 ${항목수}개 · 한글 이름 ${한글것}건 UTF-8 플래그·NFC 확인`);
  }
}

const zst = await fs.stat(zip경로);
알림(`        → ${path.relative(뿌리, zip경로)} (${(zst.size / 1024 / 1024).toFixed(1)} MB)`);

/* ── 6. 앱과 함께 배포되도록 deploy/ 로 복사한다 ──────────────────────────
   ★ 왜 앱 안에 두나 — 기관 담당자는 GitHub 계정이 없다. 동기화 키를 발급받은 그 화면에서
     그대로 받아야 하므로, 같은 도메인(today.connectnai.com)에서 내려주는 것이 가장 짧다.
     외부 저장소를 거치면 그 저장소를 누가 공개로 유지하는지가 또 하나의 인수인계 항목이 된다.
   ★ Cloudflare Pages 는 파일당 25MiB 까지다. 지금 23MB 라 들어가지만 여유가 얼마 없고,
     실행파일은 Node 판이 올라갈 때마다 커진다. 그래서 **여기서 크기를 재고 넘으면 빌드를 세운다** —
     한도를 넘긴 채 배포하면 그 파일만 조용히 404 가 되고, 담당자에게는 "받기를 눌렀는데
     아무 일도 없다" 로만 보인다. 늦게 아는 것이 가장 나쁘다. */
const PAGES_한도 = 25 * 1024 * 1024;
const 배포자리 = path.join(뿌리, "..", "deploy", "download");
알림("");
알림("[6/6] 크기 확인 · 앱 배포 폴더로 복사(--publish 일 때만)");
if (zst.size > PAGES_한도) {
  throw new Error(
    `설치본이 ${(zst.size / 1024 / 1024).toFixed(1)}MB 로 Cloudflare Pages 한도(25MiB)를 넘었습니다.\n` +
    `  앱과 함께 배포할 수 없습니다 — 릴리스나 R2 같은 별도 자리로 옮기고 발급 창의 링크를 바꾸십시오\n` +
    `  (deploy/index.html 의 #agentDl · _redirects · sw.js 세 곳을 함께 고칩니다).`);
}
if (zst.size > PAGES_한도 * 0.92) {
  알림(`        ⚠ ${(zst.size / 1024 / 1024).toFixed(1)}MB — Pages 한도(25MiB)에 가깝습니다. 곧 옮길 자리를 준비하십시오.`);
}
/* ★ 2026-10-14 최종 검수 M4 — deploy/download/ 로의 복사는 **--publish 일 때만**. 이 zip 이 거기 놓이는 순간 다음 배포에서
   사이트 [설치본 받기]가 PC 원본 판으로 바뀐다(index.html checkPcInstallerReady). Windows 실기 확인 전에 빌드만 돌려도 사이트가
   바뀌면 안 되므로 기본은 agent/dist 에만 둔다. */
const 공개 = process.argv.includes("--publish");
if (공개) {
  await fs.mkdir(배포자리, { recursive: true });
  await fs.copyFile(zip경로, path.join(배포자리, zip이름));
  알림(`        → ${path.relative(path.join(뿌리, ".."), path.join(배포자리, zip이름))} (--publish)`);
} else 알림(`        → 복사하지 않음(기본). 사이트에 올리려면 Windows 실기 확인 뒤 --publish 로 다시 실행하십시오.`);

알림("");
알림("끝났습니다.");
알림(공개 ? `  담당자가 받는 것 : deploy/download/${zip이름}` : `  설치본 : ${path.relative(뿌리, zip경로)} (사이트에는 아직 없음)`);
알림(공개 ? `                     ← 앱과 함께 배포하면 발급 창의 [설치본 받기] 가 이 파일을 내려줍니다` : `                     ← 사이트 교체: npm run package -- --publish`);
알림(`  확인용(맥)     : ${path.relative(뿌리, 짓기("dist/확인용-macos"))}`);
알림("");
