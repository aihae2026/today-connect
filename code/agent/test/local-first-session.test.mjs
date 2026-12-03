// 다른 OS 계정 차단(session.mjs) — 같은 PC 의 다른 Windows 계정은 설정 폴더의 열쇠 파일을 읽지 못한다.
// 여기서는 "열쇠 파일 내용을 모르는 클라이언트"로 다른 계정을 흉내 낸다(실제 Windows 다중 계정 시험은 범위 밖).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, access } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createLocalService } from '../src/local-first/service.mjs';
import { readKey, mintLaunchToken, launchUrl, createAuth, COOKIE, KEY_HEADER, AUTH_REQUIRED, LAUNCH_INVALID, LAUNCH_TTL_MS } from '../src/local-first/session.mjs';

const offline = async () => { throw new Error('offline'); };
const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })); });
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

async function env(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-sess-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'conf', 'settings.json');
  const service = await createLocalService({ configFile, fetchImpl: offline, protect: async () => ({}) });
  const l = await listen(service.app);
  t.after(async () => { await stop(l.server); await service.close(); });
  return { dir, configFile, service, l };
}

const SENSITIVE = [
  ['GET', '/api/view'], ['GET', '/api/view?action=roster.read&program=p1&session=s1'],
  ['POST', '/api/setup', {}], ['POST', '/api/devices', { role: 'admin' }], ['POST', '/api/devices/revoke', { id: 'x' }], ['POST', '/api/backup', {}], ['GET', '/api/nope'],
];

test('세션 없음·지어낸 쿠키·다른 열쇠 → 민감 경로 전부 401, /api/status 는 최소 응답만', async t => {
  const { dir, configFile, l } = await env(t);
  const other = await createAuth(path.join(dir, 'other', 'k'));
  const creds = [{}, { cookie: `${COOKIE}=${'A'.repeat(43)}` }, { [KEY_HEADER]: other.key }];
  for (const c of creds) {
    for (const [method, p, body] of SENSITIVE) {
      const init = method === 'GET' ? { headers: c } : { method, headers: { ...c, Origin: l.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
      const r = await fetch(l.url + p, init);
      assert.equal(r.status, 401, `${method} ${p} ${JSON.stringify(c)}`);
      assert.deepEqual(await r.json(), { error: AUTH_REQUIRED });
    }
    const s = await fetch(l.url + '/api/status', { headers: c });
    assert.equal(s.status, 200);
    assert.deepEqual(await s.json(), { configured: false, authenticated: false, devices: [] });
  }
  await assert.rejects(access(configFile), '설정·기기 승인이 일어나지 않았다');
  // 다른 열쇠로 만든 실행 토큰은 401, 쿠키 없음.
  const forged = await fetch(`${l.url}/launch?t=${mintLaunchToken(other.key)}`, { redirect: 'manual' });
  assert.equal(forged.status, 401); assert.equal(await forged.text(), LAUNCH_INVALID); assert.equal(forged.headers.get('set-cookie'), null);
  assert.equal((await fetch(`${l.url}/launch`, { redirect: 'manual' })).status, 401);
});

test('소유자: 열쇠 파일로 만든 실행 토큰 → HttpOnly·SameSite=Strict 쿠키, 토큰은 1회용, 세션이면 기존 동작', async t => {
  const { service, l } = await env(t);
  const key = readKey(service.keyFile);
  const url = launchUrl(l.url, key);
  const r = await fetch(url, { redirect: 'manual' });
  assert.equal(r.status, 303); assert.equal(r.headers.get('location'), '/');
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/); assert.match(set, /Path=\//);
  const cookie = set.split(';')[0];
  const again = await fetch(url, { redirect: 'manual' });
  assert.equal(again.status, 401, '같은 토큰 재사용 거절'); assert.equal(again.headers.get('set-cookie'), null);
  const st = await (await fetch(l.url + '/api/status', { headers: { cookie } })).json();
  assert.equal(st.configured, false); assert.equal(st.online, false); assert.ok('permissionWarning' in st);
  assert.deepEqual(await (await fetch(l.url + '/api/view', { headers: { cookie } })).json(), { error: '기관 설정이 필요합니다.' });
  const dev = await fetch(l.url + '/api/devices', { method: 'POST', headers: { cookie, Origin: l.url, 'Content-Type': 'application/json' }, body: '{"role":"admin"}' });
  assert.equal(dev.status, 400); assert.deepEqual(await dev.json(), { error: '기관을 먼저 연결해 주세요.' });
  // 세션이 있어도 Origin 검사는 그대로.
  assert.equal((await fetch(l.url + '/api/setup', { method: 'POST', headers: { cookie, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  // 같은 계정 로컬 스크립트용 열쇠 헤더.
  assert.equal((await fetch(l.url + '/api/view', { headers: { [KEY_HEADER]: key } })).status, 400);
});

test('토큰 만료·변조 거절, 서비스를 다시 켜면 열쇠가 바뀌어 이전 쿠키 무효', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-sess2-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const a = await createAuth(path.join(dir, 'k'));
  const now = 1_700_000_000_000;
  assert.equal(a.redeem(mintLaunchToken(a.key, now), now + LAUNCH_TTL_MS + 1), null, '만료');
  const p = mintLaunchToken(a.key, now).split('.'); p[2] = String(now + 3_600_000);
  assert.equal(a.redeem(p.join('.'), now + 10), null, '만료 시각 변조');
  const sid = a.redeem(mintLaunchToken(a.key, now), now);
  assert.ok(a.check(`${COOKIE}=${sid}`, undefined, now + 1));
  const b = await createAuth(path.join(dir, 'k'));
  assert.notEqual(a.key, b.key); assert.equal(readKey(path.join(dir, 'k')), b.key);
  assert.equal(b.check(`${COOKIE}=${sid}`, undefined, now + 1), false);
});

test('열쇠 파일은 소유자 전용(Unix 0600, 새 폴더 0700)', { skip: process.platform === 'win32' && 'Windows 는 ACL(acl.mjs) — 실기 확인 필요' }, async t => {
  const { service } = await env(t);
  assert.equal((await stat(service.keyFile)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(service.keyFile))).mode & 0o777, 0o700);
});
