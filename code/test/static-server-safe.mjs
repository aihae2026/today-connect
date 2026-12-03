/* 시험용 정적 서버 공용 모듈 (2026-10-29, 외부 보안검토 1-5 대응)
 * - 127.0.0.1 에서만 받는다.
 * - URL 디코딩 실패 → 400 (서버는 계속 산다).
 * - path.resolve(ROOT, "." + p) → fs.realpathSync 실경로가 ROOT 밖이면 403 (../ · %2e%2e · 심볼릭 링크 탈출 차단).
 * - 없는 파일·폴더 요청은 ROOT 안의 index.html 로 대체(SPA 규칙). ROOT 밖을 가리키면 대체하지 않고 403.
 * 쓰는 곳: test/ux-persona-harness.mjs, test/front-help-layout-test.mjs, 시험: test/static-server-safety-test.mjs
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

/* ★ 2026-10-29 — 폰트가 octet-stream 으로 나가면 deploy/sw.js 의 isFontResponse 가 걸러 폰트 프리캐시가 0개가 된다. deploy/ 에서 쓰는 확장자를 함께 둔다. */
export const DEFAULT_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".zip": "application/zip",
};

const isInside = (rootReal, p) => p === rootReal || p.startsWith(rootReal + path.sep);

/** 요청 URL → { status, file }. status 200 이면 file 을 내보낸다. */
export function resolveStaticPath(root, reqUrl, { fallback = "index.html" } = {}) {
  const rootReal = fs.realpathSync(root);
  let p;
  try {
    p = decodeURIComponent(String(reqUrl || "/").split("?")[0]);
  } catch {
    return { status: 400 };
  }
  if (p.includes("\0")) return { status: 400 };
  const candidate = path.resolve(rootReal, "." + p);
  if (!isInside(rootReal, candidate)) return { status: 403 };
  let real = null;
  try { real = fs.realpathSync(candidate); } catch { real = null; }
  if (real !== null) {
    if (!isInside(rootReal, real)) return { status: 403 };
    if (fs.statSync(real).isFile()) return { status: 200, file: real };
  }
  // 없는 경로·폴더 → SPA 대체. 대체 파일도 ROOT 안인지 다시 확인한다.
  let fb;
  try { fb = fs.realpathSync(path.resolve(rootReal, fallback)); } catch { return { status: 404 }; }
  if (!isInside(rootReal, fb) || !fs.statSync(fb).isFile()) return { status: 404 };
  return { status: 200, file: fb };
}

export function createStaticServer(root, { mime = DEFAULT_MIME, fallback = "index.html" } = {}) {
  return http.createServer((req, res) => {
    let r;
    try { r = resolveStaticPath(root, req.url, { fallback }); } catch { r = { status: 500 }; }
    if (r.status !== 200) {
      res.writeHead(r.status, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(String(r.status));
      return;
    }
    res.writeHead(200, { "Content-Type": mime[path.extname(r.file)] || "application/octet-stream" });
    fs.createReadStream(r.file).on("error", () => res.destroy()).pipe(res);
  });
}

/** 127.0.0.1 임의 포트로 띄운다. */
export async function startStaticServer(root, opts) {
  const server = createStaticServer(root, opts);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server;
}
