// 로컬 API 세션 — 같은 PC 의 다른 OS 계정이 127.0.0.1 API 로 명부를 보거나 기기를 승인하지 못하게 한다.
// rust/crates/tc-local/src/session.rs 와 같은 규칙·같은 토큰 형식.
//  1. 서비스가 켜질 때마다 32바이트 무작위 열쇠를 설정 폴더의 local-session.key 에 쓴다
//     (Unix 0600·폴더 0700, Windows 는 현재 사용자+SYSTEM 전용 ACL). 다른 OS 계정은 읽지 못한다.
//  2. 화면은 프로그램(--open)이 1회용 실행 토큰을 붙여 연다: http://127.0.0.1:<포트>/launch?t=<토큰>
//     이미 실행 중이면 두 번째 실행이 열쇠 파일을 읽어 토큰을 만든다.
//  3. /launch 는 토큰(2분·1회용)을 HttpOnly·SameSite=Strict 세션 쿠키로 바꾸고 / 로 보낸다.
//  4. /api/* 는 세션 쿠키 또는 X-TC-Local-Key(같은 계정의 로컬 스크립트용)가 있어야 한다(없으면 401).
//     /api/status 만은 세션 없이 {configured} 최소 응답(설치 스크립트 기동 대기용).
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';

export const KEY_FILE = 'local-session.key';
export const COOKIE = 'tc_local_sid';
export const KEY_HEADER = 'x-tc-local-key';
export const LAUNCH_TTL_MS = 120_000;
export const SESSION_TTL_MS = 12 * 3600 * 1000;
const MAX_SESSIONS = 64;
export const AUTH_REQUIRED = '이 화면을 연 계정의 세션이 없습니다. 바탕화면의 TodaysConnection Local 바로가기(또는 todaysconnection-local --open)로 화면을 다시 여세요.';
export const LAUNCH_INVALID = '화면 열기 링크가 만료되었거나 이미 사용되었습니다. 바탕화면의 TodaysConnection Local 바로가기(또는 todaysconnection-local --open)로 다시 여세요.';

const b64u = buf => Buffer.from(buf).toString('base64url');
const macInput = (nonce, exp) => `tc-launch-v1|${nonce}|${exp}`;
const hmac = (key, msg) => createHmac('sha256', Buffer.from(key, 'utf8')).update(msg).digest();
export function ctEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export const keyFileFor = configFile => path.join(path.dirname(configFile), KEY_FILE);

/** 열쇠로 1회용 실행 토큰 v1.<nonce>.<만료ms>.<mac> 을 만든다. */
export function mintLaunchToken(key, now = Date.now()) {
  const nonce = b64u(randomBytes(16)), exp = now + LAUNCH_TTL_MS;
  return `v1.${nonce}.${exp}.${b64u(hmac(key, macInput(nonce, exp)))}`;
}

/** 이미 실행 중인 서비스의 열쇠(같은 OS 계정만 읽을 수 있다). */
export function readKey(keyFile) {
  try { const s = readFileSync(keyFile, 'utf8').trim(); return s.length >= 43 ? s : null; } catch { return null; }
}

export function launchUrl(base, key) {
  return key ? `${base}/launch?t=${mintLaunchToken(key)}` : base;
}

/** 새 열쇠를 소유자 전용 파일로 쓴다. protect: Windows ACL(acl.mjs restrictToCurrentUser). */
export async function writeNewKey(keyFile, { protect } = {}) {
  await fs.mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
  const key = b64u(randomBytes(32));
  const temp = `${keyFile}.${randomUUID()}.tmp`;
  let warning = null;
  try {
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      // Windows: 내용을 쓰기 전에 빈 파일의 ACL 부터 좁힌다.
      if (protect) warning = (await protect(temp, { folder: false }))?.warning || null;
      await handle.writeFile(key); await handle.sync();
    } finally { await handle.close(); }
    await fs.rename(temp, keyFile);
    await fs.chmod(keyFile, 0o600);
  } finally { await fs.rm(temp, { force: true }); }
  return { key, warning };
}

export async function createAuth(keyFile, options) {
  const { key, warning } = await writeNewKey(keyFile, options);
  const usedNonces = new Map(), sessions = new Map();
  function redeem(token, now = Date.now()) {
    const parts = String(token || '').split('.');
    if (parts.length !== 4) return null;
    const [v, nonce, expText, mac] = parts;
    if (v !== 'v1' || !nonce || nonce.length > 64 || !/^\d+$/.test(expText)) return null;
    const exp = Number(expText);
    const want = b64u(hmac(key, macInput(nonce, exp)));
    if (!ctEq(mac, want) || exp <= now || exp > now + LAUNCH_TTL_MS + 5000) return null;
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

export const setCookieValue = sid => `${COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Strict`;
