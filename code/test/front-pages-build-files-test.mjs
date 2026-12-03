// index.html 이 싣는 같은 사이트 스크립트·sw.js 셸 목록의 파일이 Pages 빌드(scripts/build-pages.mjs)에 빠짐없이 들어가는지 본다.
// 2026-10-14 tc-xlsx.js 가 PUBLIC 에 없어 라이브에서 index.html 이 대신 나가 엑셀이 죽은 사고의 재발 방지.
import fs from "node:fs";
import assert from "node:assert/strict";

const build = fs.readFileSync("scripts/build-pages.mjs", "utf8");
const listed = new Set([...build.matchAll(/^\s*"([^"]+)",/gm)].map((m) => m[1]));
const html = fs.readFileSync("deploy/index.html", "utf8");
const srcs = [...html.matchAll(/<script[^>]*\ssrc="\/([^"?#]+)"/g)].map((m) => m[1]);
const sw = fs.readFileSync("deploy/sw.js", "utf8");
const shell = [...sw.matchAll(/url\.pathname === "\/([^"]+\.js)"/g)].map((m) => m[1]);

let n = 0;
for (const f of new Set([...srcs, ...shell])) {
  assert.ok(fs.existsSync("deploy/" + f), `deploy/${f} 가 없다`);
  assert.ok(listed.has(f), `${f} 가 scripts/build-pages.mjs 의 공개 목록에 없다 — 라이브에서 index.html 이 대신 나간다`);
  n++;
}
assert.ok(srcs.includes("tc-xlsx.js") && n >= 2, "검사 대상 추출 실패");
console.log(`✓ front-pages-build-files: 사이트 스크립트 ${n}개 모두 Pages 빌드 목록에 있음`);
