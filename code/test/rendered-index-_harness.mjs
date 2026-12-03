/* 운영 설정을 채운 화면(2026-11-05, 오픈소스 보완 A) — deploy/index.html 은 예시 값이 든 원본이라,
 * 기관 주소 꾸밈(/<기관> 표지)·로그인 버튼(등록 원본)처럼 설정 값에 기대는 시험은 빌드와 같은 방식으로 채운 것을 띄운다.
 * 설정은 config/deploy.json(없으면 예시 config/deploy.example.json). */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { renderIndexHtml, loadConfig, configPath } from "../scripts/tc-config.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG = loadConfig({ allowExample: true });
export const renderedIndex = (cfg = CONFIG) => renderIndexHtml(fs.readFileSync(path.join(ROOT, "deploy/index.html"), "utf8"), cfg);
/* 로그인 버튼처럼 client ID 가 있어야 그려지는 것을 보는 시험용 — 비어 있는 ID(공개 예시 설정)만 가짜 값으로 채운다.
   운영 설정(config/deploy.json)이 있으면 그 값이 그대로 쓰인다. */
export const withTestClientIds = (cfg = CONFIG) => ({ ...cfg, web: { ...cfg.web, clientIds: Object.fromEntries(
  Object.entries(cfg.web.clientIds).map(([k, v]) => [k, v || `test-${k}-client-id`])) } });

/* 실제 Pages 빌드(scripts/build-pages.mjs)를 임시 폴더에 돌려 dist/ 경로를 돌려준다. 다 쓰면 cleanup(). */
export function buildDist(config = configPath({ allowExample: true })) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-dist-"));
  fs.symlinkSync(path.join(ROOT, "deploy"), path.join(tmp, "deploy"), "dir");
  execFileSync(process.execPath, [path.join(ROOT, "scripts/build-pages.mjs")], {
    cwd: tmp, stdio: "pipe", env: { ...process.env, TC_CONFIG: config, TC_DOWNLOADS_OPTIONAL: "1" },   /* 공개본에는 설치 ZIP 이 없다 */
  });
  return { dist: path.join(tmp, "dist"), cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}
