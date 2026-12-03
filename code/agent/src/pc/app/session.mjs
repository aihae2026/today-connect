// PC 원본 화면 세션 — 같은 PC 의 다른 OS 계정이 127.0.0.1 화면 API 로 회원 자료·연결코드를 보거나
// 상태를 바꾸지(동기화·충돌 선택·삭제 결정·학기 정리·끄기) 못하게 한다.
// rust/crates/tc-pc/src/app/session.rs 와 같은 규칙. 토큰 형식·열쇠 파일 쓰기·Windows ACL 은 local-first 와 **공용**
// (../../local-first/session.mjs · acl.mjs — v1.<nonce>.<만료ms>.<HMAC-SHA256>, 2분·1회용).
// 다른 점: 열쇠 파일 pc-session.key, 쿠키 tc_pc_sid — 쿠키는 포트를 가리지 않으므로(127.0.0.1:8788/8789 가 같은 쿠키 통)
// local-first(tc_local_sid)와 이름이 겹치면 서로 덮어쓴다.
//  1. 프로그램이 켜질 때마다(단일 인스턴스 잠금을 잡은 뒤) 열쇠를 설정 파일 옆 pc-session.key 에 쓴다(0600 / 현재 사용자+SYSTEM ACL).
//  2. 화면은 프로그램(--open)이 1회용 실행 토큰을 붙여 연다: http://127.0.0.1:<포트>/launch?t=<토큰>
//     ★ localhost 가 아니다 — 브라우저는 localhost 를 [::1] 먼저 붙는데 화면은 127.0.0.1 에 열리므로, 다른 OS 계정이
//       [::1]:<포트> 를 먼저 잡으면 토큰을 가로챈다(2026-11-25 적대 검증). web.mjs 는 [::1]:<포트> 도 잡아 자리를 막는다.
//     쿠키는 Domain 없이(host-only) 127.0.0.1 에 붙고, /launch 는 상대 경로 / 로 보내므로 같은 호스트에 남는다.
//  3. /launch 는 토큰을 HttpOnly·SameSite=Strict 세션 쿠키로 바꾸고 / 로 보낸다.
//  4. /api/* 와 화면 첫 장(/ · /index.html)은 세션 쿠키 또는 X-TC-Local-Key(같은 계정의 설치·제거 스크립트용) 필수(401).
//     /bridge/* 는 지금처럼 Bearer(연결코드) — 연결코드는 세션이 있어야 보이는 /api/state 에만 나온다.
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { writeNewKey, readKey, mintLaunchToken, ctEq, LAUNCH_TTL_MS, SESSION_TTL_MS } from '../../local-first/session.mjs';
import { restrictToCurrentUser } from '../../local-first/acl.mjs';

export { readKey, mintLaunchToken, LAUNCH_TTL_MS, SESSION_TTL_MS };
export const KEY_FILE = 'pc-session.key';
export const COOKIE = 'tc_pc_sid';
export const KEY_HEADER = 'x-tc-local-key';
const MAX_SESSIONS = 64;
export const AUTH_REQUIRED = '이 화면을 연 계정의 세션이 없습니다. PC 원본 프로그램을 켠 Windows 계정에서 바탕화면의 오늘의연결 화면 열기 바로가기(또는 오늘의연결-동기화.exe --open)로 화면을 다시 여세요.';
export const LAUNCH_INVALID = '화면 열기 링크가 만료되었거나 이미 사용되었습니다. 바탕화면의 오늘의연결 화면 열기 바로가기(또는 오늘의연결-동기화.exe --open)로 다시 여세요.';

const b64u = buf => Buffer.from(buf).toString('base64url');
const macOf = (key, nonce, exp) => b64u(createHmac('sha256', Buffer.from(key, 'utf8')).update(`tc-launch-v1|${nonce}|${exp}`).digest());

export const keyFileFor = configFile => path.join(path.dirname(configFile || KEY_FILE), KEY_FILE);
/** 화면 주소 — 늘 127.0.0.1(위 2 참고). main.mjs 의 실행 링크·안내 문구가 이것을 쓴다(Rust session.rs screen_base). */
export const screenBase = port => `http://127.0.0.1:${port}`;
export const launchUrl = (base, key) => (key ? `${base}/launch?t=${mintLaunchToken(key)}` : base);
export const setCookieValue = sid => `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Strict`;

/** 기동마다 새 열쇠를 쓰고 세션 검사기를 돌려준다. */
export async function createPcAuth(keyFile, { protect = restrictToCurrentUser } = {}) {
  const { key, warning } = await writeNewKey(keyFile, { protect });
  const usedNonces = new Map(), sessions = new Map();
  function redeem(token, now = Date.now()) {
    const parts = String(token || '').split('.');
    if (parts.length !== 4) return null;
    const [v, nonce, expText, mac] = parts;
    if (v !== 'v1' || !nonce || nonce.length > 64 || !/^\d+$/.test(expText)) return null;
    const exp = Number(expText);
    if (!ctEq(mac, macOf(key, nonce, exp)) || exp <= now || exp > now + LAUNCH_TTL_MS + 5000) return null;
    for (const [n, e] of usedNonces) if (e <= now) usedNonces.delete(n);
    if (usedNonces.has(nonce)) return null;
    usedNonces.set(nonce, exp);
    for (const [s, e] of sessions) if (e <= now) sessions.delete(s);
    if (sessions.size >= MAX_SESSIONS) {
      let oldest = null; for (const [s, e] of sessions) if (!oldest || e < oldest[1]) oldest = [s, e];
      sessions.delete(oldest[0]);
    }
    const sid = b64u(randomBytes(32));
    sessions.set(sid, now + SESSION_TTL_MS);
    return sid;
  }
  function check(cookieHeader, keyHeader, now = Date.now()) {
    if (typeof keyHeader === 'string' && ctEq(keyHeader.trim(), key)) return true;
    if (typeof cookieHeader !== 'string') return false;
    for (const c of cookieHeader.split(';')) {
      const i = c.indexOf('=');
      if (i < 0 || c.slice(0, i).trim() !== COOKIE) continue;
      const value = c.slice(i + 1).trim();
      for (const [sid, exp] of sessions) if (exp > now && ctEq(sid, value)) return true;
    }
    return false;
  }
  return { key, keyFile, warning, redeem, check };
}

/** 기본 브라우저로 연다(local-first service.mjs 와 같은 방식). */
export async function openBrowser(url, { platform = process.platform } = {}) {
  const { spawn } = await import('node:child_process');
  const [cmd, args] = platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* 브라우저를 못 열어도 프로그램은 돈다 */ }
}
