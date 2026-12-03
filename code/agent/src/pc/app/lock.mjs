// 단일 인스턴스 잠금 (pc-ui §4 수명주기). 원본 DB 옆 `<db>.lock` 에 pid 를 wx 로 쓴다.
//   · 파일이 있고 그 pid 가 살아 있으면 'running' 으로 거절한다(두 프로그램이 같은 원본을 열면 안 된다 — 설계 §2-7 "두 PC 가 동시에 원본").
//   · pid 가 죽어 있으면(강제 종료 잔재) 지우고 다시 잡는다.
//   · 포트 점유(EADDRINUSE)는 web.mjs 가 따로 본다 — 둘 다 걸어 둔다.
import fs from 'node:fs/promises';
import path from 'node:path';

/* 이 프로세스가 지금 쥐고 있는 잠금 — 같은 pid 라도 두 번째 기동은 거절한다(시험·재진입 방지). */
const held = new Set();

export class LockError extends Error { constructor(code, message, detail) { super(message); this.code = code; this.detail = detail; } }

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code === 'EPERM'; } // 살아 있지만 신호를 못 보내는 경우
}

/** 잠금을 잡지 않고 확인만 — 살아 있는 소유자가 있으면 { pid, at } 를, 없으면(파일 없음·죽은 잔재·깨진 파일) null. 이행 CLI 드라이런용. */
export async function lockHolder(file, { isAlive = pidAlive } = {}) {
  let prior = null;
  try { prior = JSON.parse(await fs.readFile(file, 'utf8')); } catch { return null; }
  return prior?.pid && isAlive(prior.pid) ? { pid: prior.pid, at: prior.at ?? null } : null;
}

/** 잠금을 잡는다. 반환 { file, release() }. */
export async function acquireLock(file, { pid = process.pid, isAlive = pidAlive } = {}) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const body = JSON.stringify({ pid, at: new Date().toISOString(), host: process.env.COMPUTERNAME || process.env.HOSTNAME || null });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.writeFile(file, body, { flag: 'wx', mode: 0o600 });
      let released = false; held.add(file);
      return { file, pid, release: async () => { if (released) return; released = true; held.delete(file); await fs.rm(file, { force: true }); } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let prior = null;
      try { prior = JSON.parse(await fs.readFile(file, 'utf8')); } catch { prior = null; }
      if (held.has(file) || (prior?.pid && prior.pid !== pid && isAlive(prior.pid))) throw new LockError('running', `이미 PC 원본 프로그램이 돌고 있습니다(pid ${prior?.pid ?? pid}). 두 번 켜지 마세요.`, { file, pid: prior?.pid ?? pid, at: prior?.at ?? null });
      await fs.rm(file, { force: true }); // 죽은 잔재 — 지우고 한 번 더
    }
  }
  throw new LockError('busy', '잠금 파일을 잡지 못했습니다.', { file });
}
