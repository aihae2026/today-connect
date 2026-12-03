// [::1] 선점 토큰 탈취 재발 방지(적대 검증 2026-11-25).
// 서비스는 127.0.0.1 에 붙는데 화면 주소가 http://localhost 이면 브라우저가 [::1] 을 먼저 시도한다.
// 다른 OS 계정이 [::1]:<포트> 를 먼저 잡으면 1회용 실행 토큰이 그쪽으로 가고, 공격자가 진짜 서비스에서 쿠키로 바꿀 수 있었다.
// 고친 뒤: ① 화면 주소는 127.0.0.1 ② 서비스가 [::1]:<포트> 도 함께 잡아 선점을 막는다(못 잡으면 안내만 남기고 계속).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { startLocalService, IPV6_IN_USE } from '../src/local-first/service.mjs';

const offline = async () => { throw new Error('offline'); };
const freePort = () => new Promise(resolve => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const ipv6 = await new Promise(resolve => { const s = net.createServer(); s.once('error', () => resolve(false)); s.listen(0, '::1', () => s.close(() => resolve(true))); });
const listenOn = (server, port, host) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve(server)); });
const tmp = async t => { const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-v6-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

// /launch → 303 / 로 따라가며 쿠키를 붙인다(브라우저 흉내). 쿠키가 127.0.0.1 호스트에서 일관되게 쓰이는지 본다.
async function browse(url) {
  const r = await fetch(url, { redirect: 'manual' });
  const cookie = r.headers.get('set-cookie')?.split(';')[0];
  const next = new URL(r.headers.get('location') || '/', url);
  const page = await fetch(next, { headers: cookie ? { cookie } : {} });
  const st = await fetch(new URL('/api/status', next), { headers: cookie ? { cookie } : {} });
  return { launchStatus: r.status, cookie, location: next.href, pageStatus: page.status, status: await st.json() };
}

test('화면 주소·실행 토큰 주소는 127.0.0.1 이고, /launch → / 뒤 같은 호스트에서 쿠키로 인증된다', async t => {
  const dir = await tmp(t); const port = await freePort(); const opened = [];
  const r = await startLocalService({ port, configFile: path.join(dir, 's.json'), open: true, openBrowser: u => opened.push(u), log: { log() {}, error() {} }, serviceOptions: { fetchImpl: offline } });
  assert.ok(r.server, r.error); t.after(() => r.shutdown());
  assert.equal(r.url, `http://127.0.0.1:${port}`);
  assert.equal(opened.length, 1);
  assert.match(opened[0], new RegExp(`^http://127\\.0\\.0\\.1:${port}/launch\\?t=v1\\.`));
  assert.doesNotMatch(opened[0], /localhost/);
  const b = await browse(opened[0]);
  assert.equal(b.launchStatus, 303); assert.ok(b.cookie, '쿠키 발급');
  assert.equal(b.location, `http://127.0.0.1:${port}/`, '리다이렉트도 같은 호스트');
  assert.equal(b.pageStatus, 200); assert.equal(b.status.authenticated, undefined, '쿠키 없는 최소 응답({authenticated:false})이 아님');
  assert.equal(typeof b.status.configured, 'boolean'); assert.ok('online' in b.status, '쿠키로 인증된 전체 상태');
});

test('서비스가 [::1]:<포트> 도 잡아 다른 프로그램(=다른 계정)의 선점 시도는 EADDRINUSE 로 실패한다', { skip: !ipv6 && 'IPv6 루프백 없음' }, async t => {
  const dir = await tmp(t); const port = await freePort(); const errors = [];
  const r = await startLocalService({ port, configFile: path.join(dir, 's.json'), log: { log() {}, error: m => errors.push(m) }, serviceOptions: { fetchImpl: offline } });
  assert.ok(r.server, r.error); t.after(() => r.shutdown());
  assert.ok(r.server6, '[::1] 리스너가 있다'); assert.deepEqual(errors, []);
  const evil = http.createServer((q, s) => s.end('evil'));
  t.after(() => new Promise(res => evil.listening ? evil.close(res) : res()));
  await assert.rejects(listenOn(evil, port, '::1'), e => e.code === 'EADDRINUSE');
  // 주소창에 localhost 를 직접 쳐서 [::1] 로 와도 같은 서비스(쿠키 없으면 최소 상태).
  const st = await new Promise((resolve, reject) => http.get({ host: '::1', port, path: '/api/status', headers: { host: `localhost:${port}` } }, res => { let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ code: res.statusCode, body: JSON.parse(d) })); }).on('error', reject));
  assert.equal(st.code, 200); assert.deepEqual(st.body, { configured: false, authenticated: false, devices: [] });
  await r.shutdown();
  // 종료하면 [::1] 도 놓는다.
  await listenOn(evil, port, '::1');
});

test('[::1] 을 먼저 빼앗겨도 기동은 계속되고, 실행 토큰은 127.0.0.1 로만 가서 탈취되지 않는다', { skip: !ipv6 && 'IPv6 루프백 없음' }, async t => {
  const dir = await tmp(t); const port = await freePort(); const errors = [], opened = []; let hits = 0;
  const evil = await listenOn(http.createServer((q, s) => { hits++; s.end('evil'); }), port, '::1');
  t.after(() => new Promise(res => { evil.close(res); evil.closeAllConnections(); }));
  const r = await startLocalService({ port, configFile: path.join(dir, 's.json'), open: true, openBrowser: u => opened.push(u), log: { log() {}, error: m => errors.push(m) }, serviceOptions: { fetchImpl: offline } });
  assert.ok(r.server, r.error); t.after(() => r.shutdown());
  assert.equal(r.server6, null);
  assert.deepEqual(errors, [IPV6_IN_USE(port)], '선점은 안내만 남긴다');
  const b = await browse(opened[0]);
  assert.equal(b.launchStatus, 303); assert.ok(b.cookie);
  assert.ok('online' in b.status, '소유자 브라우저가 진짜 서비스에서 인증됨');
  assert.equal(hits, 0, '공격자 [::1] 서버는 아무 요청도 받지 못했다');
});
