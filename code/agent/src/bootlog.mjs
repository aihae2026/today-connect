// 창 없이 도는 실행(설치본의 숨김 시작기)용 로그 파일 — 2026-10-14 R4.
//   --background            → 실행 파일 옆 logs\오늘의연결.log (개발 실행이면 agent/logs/)
//   --log-file <경로>       → 그 파일
// 둘 다 없으면 아무것도 하지 않는다(콘솔로 그대로).
//
// 왜 프로그램이 직접 쓰나: 예전에는 시작기가 cmd 의 `>>` 로 콘솔 출력을 파일에 붙였다. 그러면 크기 상한을 "띄우기 직전" 에만
//   볼 수 있어서, 몇 달씩 꺼지지 않고 도는 PC 에서는 로그가 끝없이 커졌다(R4). 이제 쓰는 쪽이 줄마다 크기를 세고 상한(5MB)을
//   넘기 직전에 .1 로 돌린다(옛 .1 은 지움 → 최대 약 10MB). 줄마다 열고 닫는 appendFileSync 라 파일 핸들을 쥐고 있지 않아
//   Windows 에서도 이름 바꾸기가 된다. 돌리기가 실패하면(다른 프로그램이 잠금) 그 줄은 그대로 붙이고 다음 줄에서 다시 시도한다.
//
// ★ index.mjs 의 **첫 import** 여야 한다 — ES 모듈은 import 순서대로 평가되므로, 뒤 모듈을 불러오다 죽어도 그 오류가 이 파일에 남는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const LOG_MAX_BYTES = 5 * 1024 * 1024;

export function defaultLogFile({ execPath = process.execPath, packaged = !!process.pkg } = {}) {
  const root = packaged ? path.dirname(execPath) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  return path.join(root, 'logs', '오늘의연결.log');
}

export function logFileFromArgv(argv = process.argv) {
  const i = argv.indexOf('--log-file');
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')) return path.resolve(argv[i + 1]);
  if (argv.includes('--background')) return defaultLogFile();
  return null;
}

/** 크기 상한을 지키며 붙여 쓰는 함수를 돌려준다. write(text) */
export function createRotatingWriter(file, { maxBytes = LOG_MAX_BYTES } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let size = 0;
  try { size = fs.statSync(file).size; } catch { size = 0; }
  const rotate = () => {
    try { fs.rmSync(file + '.1', { force: true }); fs.renameSync(file, file + '.1'); size = 0; return true; }
    catch { return false; }
  };
  return function write(text) {
    const buf = Buffer.isBuffer(text) ? text : Buffer.from(String(text), 'utf8');
    if (size > 0 && size + buf.length > maxBytes) rotate();
    try { fs.appendFileSync(file, buf); size += buf.length; } catch { /* 디스크 문제 — 로그 때문에 프로그램을 죽이지 않는다 */ }
  };
}

/** process.stdout/stderr 를 파일로 돌린다(콘솔로는 내보내지 않는다 — 창이 없으므로). 설치한 파일 경로를 돌려준다. */
export function installLogFile(file, opts = {}) {
  const write = createRotatingWriter(file, opts);
  const stamp = () => new Date().toISOString();
  const hook = stream => { stream.write = (chunk, enc, cb) => { write(typeof chunk === 'string' ? chunk : Buffer.from(chunk)); if (typeof enc === 'function') enc(); else if (typeof cb === 'function') cb(); return true; }; };
  hook(process.stdout); hook(process.stderr);
  process.on('uncaughtException', e => { write(`[${stamp()}] 처리되지 않은 오류로 멈춥니다: ${e?.stack || e}\n`); process.exit(1); });
  process.on('unhandledRejection', e => { write(`[${stamp()}] 처리되지 않은 거절로 멈춥니다: ${e?.stack || e}\n`); process.exit(1); });   // Node 기본(거절 = 종료)과 같게
  write(`\n[${stamp()}] ── 시작 (pid ${process.pid}) ──\n`);
  return file;
}

const target = logFileFromArgv();
if (target) installLogFile(target);
