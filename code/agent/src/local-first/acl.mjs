// Windows 에서 설정·원본 DB 를 "현재 Windows 사용자(+SYSTEM) 전용"으로 좁힌다.
// mode 0o600/0o700·chmod 는 Windows 에서 효과가 없으므로 icacls 를 쓴다. 다른 OS 에서는 아무것도 하지 않는다.
//
// 안전 원칙
//  1. 계정 이름 대신 SID(*S-1-5-…)로 부여한다 — 한국어 윈도우·도메인·Microsoft 계정에서도 이름 변환 실패가 없다.
//  2. 먼저 명시 권한을 부여(/grant:r)하고, 그것이 성공했을 때만 상속을 끊는다(/inheritance:r).
//     순서를 지키면 어떤 경우에도 현재 사용자가 스스로를 잠그지 않는다.
//  3. 실패해도 서비스는 계속한다. 경고 문구만 돌려준다(NAS·SMB 공유·FAT/exFAT 드라이브는 ACL 변경이 거부될 수 있다).
import { execFile } from 'node:child_process';

const SYSTEM_SID = 'S-1-5-18';
const ADMINS_SID = 'S-1-5-32-544';

function run(exec, file, args) {
  return new Promise((resolve, reject) => exec(file, args, { windowsHide: true, timeout: 15000 }, (err, stdout) => err ? reject(err) : resolve(String(stdout || ''))));
}

/** whoami /user 출력에서 현재 사용자 SID 를 꺼낸다. */
export function parseSid(text) {
  const m = /\bS-1-\d+(?:-\d+)+/.exec(String(text || ''));
  return m ? m[0] : null;
}

/**
 * @param {string} target 파일 또는 폴더 경로
 * @param {{ folder?: boolean, admins?: boolean, platform?: string, exec?: Function }} options
 * @returns {Promise<{ applied: boolean, warning: string | null }>}
 */
export async function restrictToCurrentUser(target, { folder = false, admins = false, platform = process.platform, exec = execFile } = {}) {
  if (platform !== 'win32') return { applied: false, warning: null };
  let sid;
  try { sid = parseSid(await run(exec, 'whoami', ['/user', '/fo', 'csv', '/nh'])); } catch { sid = null; }
  if (!sid) return { applied: false, warning: '현재 Windows 사용자를 확인하지 못해 폴더 권한을 좁히지 않았습니다. 폴더 접근 권한을 직접 확인해 주세요.' };
  const perm = folder ? '(OI)(CI)F' : 'F';
  const grants = [`*${sid}:${perm}`, `*${SYSTEM_SID}:${perm}`, ...(admins ? [`*${ADMINS_SID}:${perm}`] : [])];
  try {
    await run(exec, 'icacls', [target, ...grants.flatMap(g => ['/grant:r', g])]);
    await run(exec, 'icacls', [target, '/inheritance:r']);
    return { applied: true, warning: null };
  } catch {
    return { applied: false, warning: '이 위치에서는 Windows 폴더 권한을 바꾸지 못했습니다(공유 폴더·NAS 등). 이 폴더에 접근할 수 있는 사람을 기관에서 직접 제한해 주세요.' };
  }
}
