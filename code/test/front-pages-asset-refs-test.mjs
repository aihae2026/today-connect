// 배포 산출물 틈 점검(2026-10-14, tc-xlsx.js 사고 후속) — **실제 Pages 빌드(scripts/build-pages.mjs) 결과 dist/** 를 임시 폴더에
// 만들고, index.html · redirect.html · sw.js · manifest.webmanifest · _redirects 가 가리키는 같은 사이트 파일이 전부 dist/ 에
// 있는지 본다. 없으면 Pages 의 마지막 규칙(/* → /index.html 200)이 index.html 을 대신 돌려줘 "개발에선 되는데 라이브에선 깨지는"
// 사고가 난다. 선택 파일(OPTIONAL — 설치본·매뉴얼·글꼴)은 deploy/ 에 없을 때만 빠져도 되고, 있으면 dist/ 에 있어야 한다.
// 또 index.html 의 같은 사이트 src/href 는 **절대 경로**여야 한다 — "./x.js" 는 /sample/ 같은 깊은 주소에서 /sample/x.js 로 풀려
// 역시 index.html 이 나간다(paper-flip.js 가 그랬다).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { configPath } from "../scripts/tc-config.mjs";

const ROOT = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-pages-build-"));
try {
  fs.symlinkSync(path.join(ROOT, "deploy"), path.join(tmp, "deploy"), "dir");
  /* 공개본에는 운영 설정·설치 ZIP 이 없다 — 예시 설정으로, ZIP 은 없으면 건너뛰게 빌드한다(운영본은 둘 다 있어 그대로). */
  execFileSync(process.execPath, [path.join(ROOT, "scripts/build-pages.mjs")], { cwd: tmp, stdio: "pipe",
    env: { ...process.env, TC_CONFIG: configPath({ allowExample: true }), TC_DOWNLOADS_OPTIONAL: "1" } });
  const DIST = path.join(tmp, "dist");
  const build = fs.readFileSync("scripts/build-pages.mjs", "utf8");
  const optional = new Set([...build.slice(build.indexOf("const OPTIONAL")).matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]));
  const read = (f) => fs.readFileSync(path.join("deploy", f), "utf8");
  const html = read("index.html"), sw = read("sw.js"), manifest = JSON.parse(read("manifest.webmanifest")), redirectHtml = read("redirect.html");

  /* 같은 사이트 참조 모으기 — 파일 확장자가 있는 것만(기관 주소 /sample 같은 SPA 경로는 제외) */
  const FILE = /\.(js|mjs|css|png|svg|ico|webmanifest|json|txt|zip|woff2?|html|xlsx)$/;
  const refs = new Map();   // 경로 → 출처
  const add = (p, from) => { p = p.split(/[?#]/)[0]; if (p.startsWith("/") && !p.startsWith("//") && FILE.test(p)) refs.set(p, refs.get(p) || from); };
  for (const [src, label] of [[html, "index.html"], [redirectHtml, "redirect.html"]]) {
    for (const m of src.matchAll(/\s(?:src|href)="([^"]+)"/g)) {
      const v = m[1];
      if (/^(https?:|data:|blob:|mailto:|tel:|#|javascript:)/.test(v)) continue;
      if (!v.startsWith("/") && FILE.test(v.split(/[?#]/)[0])) assert.fail(`${label} 의 같은 사이트 참조 "${v}" 가 상대 경로다 — /sample/ 같은 깊은 주소에서 index.html 이 대신 나간다. "/${v.replace(/^\.?\//, "")}" 로`);
      add(v, label);
    }
    for (const m of src.matchAll(/url\(\s*["']?(\/[^)"']+)["']?\s*\)/g)) add(m[1], label + " url()");
    for (const m of src.matchAll(/["'`](\/(?:download|fonts)\/[^"'`]+|\/[a-z0-9-]+\.(?:js|png|webmanifest|html|txt))["'`]/g)) add(m[1], label + " 문자열");
  }
  for (const m of sw.matchAll(/["'`](\/[^"'`\s]+)["'`]/g)) add(m[1], "sw.js");
  for (const ic of manifest.icons || []) add(ic.src, "manifest icons");
  for (const raw of read("_redirects").split("\n")) {
    const line = raw.trim(); if (!line || line.startsWith("#")) continue;
    const [, to, status] = line.split(/\s+/); if (status === "200" && !to.includes(":splat") && to !== "/index.html") add(to, "_redirects");
  }
  for (const f of ["index.html", "_headers", "_redirects"]) assert.ok(fs.existsSync(path.join(DIST, f)), `dist/${f} 가 없다`);

  let checked = 0, skipped = [];
  for (const [p, from] of refs) {
    const rel = p.slice(1), inDist = fs.existsSync(path.join(DIST, rel)), inDeploy = fs.existsSync(path.join("deploy", rel));
    if (inDist) { checked++; continue; }
    if ((optional.has(rel) || rel.startsWith("download/")) && !inDeploy) { skipped.push(rel); continue; }   // 선택 파일 · 공개본에 없는 설치 ZIP   // 아직 올라오지 않은 선택 파일 — 화면이 HEAD 로 확인한다
    assert.fail(`${from} 가 가리키는 ${p} 가 Pages 빌드 결과(dist/)에 없다${inDeploy ? " — deploy/ 에는 있으니 scripts/build-pages.mjs 목록에 넣어야 한다" : ""}`);
  }
  assert.ok(refs.has("/tc-xlsx.js") && refs.has("/paper-flip.js") && refs.has("/sw.js") && refs.has("/icon-192.png") && checked >= 8, "참조 추출이 모자라다: " + [...refs.keys()].join(" "));
  console.log(`✓ front-pages-asset-refs: 같은 사이트 참조 ${refs.size}개 중 ${checked}개 dist/ 확인${skipped.length ? ` · 아직 없는 선택 파일 ${skipped.length}개(${skipped.join(", ")})` : ""}`);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
