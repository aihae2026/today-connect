// 윈도우 가상 시험(WINSIM) 결함 D4·D5·D6·D11·D14·D15 재발 방지 시험.
// 실제 윈도우 없이 확인할 수 있는 부분만 다룬다(path.win32 규칙·주입한 rename/icacls·실제 프로세스 신호).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createLocalService, startLocalService, renameWithRetry, samePath, publicError } from '../src/local-first/service.mjs';
import { restrictToCurrentUser, parseSid } from '../src/local-first/acl.mjs';
import { randomKey } from '../src/local-first/crypto.mjs';
import { readKey } from '../src/local-first/session.mjs';
const auth = service => ({ 'x-tc-local-key': readKey(service.keyFile) });

const here = path.dirname(fileURLToPath(import.meta.url));
const serviceFile = path.join(here, '../src/local-first/service.mjs');
const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })); });
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
const freePort = () => new Promise(resolve => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const quiet = { log() {}, error() {}, warn() {} };
const offline = async () => { throw new Error('offline'); };

test('D5 rename 일시 오류(EPERM·EBUSY·EACCES)는 물러섰다 다시 시도하고, 그 밖의 오류는 즉시 던진다', async () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
    let calls = 0;
    await renameWithRetry('a', 'b', { delays: [1, 1, 1], rename: async () => { if (++calls < 3) throw Object.assign(new Error(code), { code }); } });
    assert.equal(calls, 3, `${code}: 두 번 실패 뒤 세 번째 성공`);
  }
  let calls = 0;
  await assert.rejects(renameWithRetry('a', 'b', { delays: [1, 1], rename: async () => { calls++; throw Object.assign(new Error('busy'), { code: 'EBUSY' }); } }), e => e.code === 'EBUSY');
  assert.equal(calls, 3, '재시도 횟수 상한(지연 2개 → 최대 3회)');
  calls = 0;
  await assert.rejects(renameWithRetry('a', 'b', { delays: [1, 1], rename: async () => { calls++; throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } }), e => e.code === 'ENOENT');
  assert.equal(calls, 1, 'ENOENT 는 재시도하지 않는다');
});

test('D11 백업=DB 같은 폴더 비교는 윈도우 규칙(대소문자·끝 구분자·슬래시 무시)으로 한다', () => {
  assert.equal(samePath('C:\\TC\\DB', 'c:\\tc\\db', 'win32'), true);
  assert.equal(samePath('C:\\TC\\DB\\', 'c:/tc/db', 'win32'), true);
  assert.equal(samePath('\\\\Server\\Share\\운영DB', '\\\\SERVER\\share\\운영db', 'win32'), true);
  assert.equal(samePath('C:\\TC\\DB', 'C:\\TC\\Backup', 'win32'), false);
  assert.equal(samePath('D:\\', 'd:\\', 'win32'), true, '드라이브 루트도 같은 것으로 본다');
  assert.equal(samePath('/srv/DB', '/srv/db', 'linux'), false, '대소문자 구분 파일시스템 규칙은 그대로');
  assert.equal(samePath('/srv/db/', '/srv/db', 'linux'), true);
});

test('D6 icacls: SID 로 먼저 부여하고 성공해야만 상속을 끊는다 · 실패는 경고로만 돌려준다 · 윈도우가 아니면 아무것도 안 한다', async () => {
  assert.equal(parseSid('"desktop-1\\홍 길동","S-1-5-21-111-222-333-1001"\r\n'), 'S-1-5-21-111-222-333-1001');
  const calls = [];
  const exec = (file, args, opts, cb) => { calls.push([file, ...args]); cb(null, file === 'whoami' ? '"pc\\u","S-1-5-21-1-2-3-1001"' : 'ok'); };
  const r = await restrictToCurrentUser('D:\\운영 DB', { folder: true, platform: 'win32', exec });
  assert.deepEqual(r, { applied: true, warning: null });
  assert.deepEqual(calls, [
    ['whoami', '/user', '/fo', 'csv', '/nh'],
    ['icacls', 'D:\\운영 DB', '/grant:r', '*S-1-5-21-1-2-3-1001:(OI)(CI)F', '/grant:r', '*S-1-5-18:(OI)(CI)F'],
    ['icacls', 'D:\\운영 DB', '/inheritance:r'],
  ]);
  const order = [];
  const failGrant = (file, args, opts, cb) => { order.push(args.join(' ')); if (file === 'whoami') return cb(null, 'S-1-5-21-1-2-3-1001'); cb(new Error('Access is denied')); };
  const bad = await restrictToCurrentUser('\\\\nas\\share\\db.sqlite', { platform: 'win32', exec: failGrant });
  assert.equal(bad.applied, false); assert.match(bad.warning, /권한/);
  assert.ok(!order.some(a => a.includes('/inheritance:r')), '부여가 실패하면 상속을 끊지 않는다(스스로 잠그지 않음)');
  const noSid = await restrictToCurrentUser('C:\\x', { platform: 'win32', exec: (f, a, o, cb) => cb(new Error('no whoami')) });
  assert.equal(noSid.applied, false); assert.match(noSid.warning, /사용자/);
  let touched = false;
  assert.deepEqual(await restrictToCurrentUser('/tmp/x', { platform: 'darwin', exec: () => { touched = true; } }), { applied: false, warning: null });
  assert.equal(touched, false);
});

test('D6 설정: 새 DB 폴더는 폴더째, 기존 폴더는 DB 파일만 보호 요청하고, 보호 실패는 설정을 막지 않고 경고로 보인다', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-acl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const existed of [false, true]) {
    const home = path.join(dir, `home-${existed}`, '.todaysconnection-local');
    const dbDir = path.join(dir, `db-${existed}`);
    if (existed) { await mkdir(dbDir, { recursive: true }); await writeFile(path.join(dbDir, '다른자료.txt'), 'keep'); }
    const asked = [];
    const service = await createLocalService({ configFile: path.join(home, 'settings.json'), fetchImpl: offline,
      protect: async (target, opts) => { asked.push([target, opts.folder]); return { applied: false, warning: '시험 경고' }; } });
    const l = await listen(service.app);
    try {
      const res = await fetch(l.url + '/api/setup', { method: 'POST', headers: { ...auth(service), Origin: l.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ institution: 'inst-a', relayUrl: 'https://relay.example.org', agentToken: randomKey(), databaseDirectory: dbDir }) });
      const body = await res.json();
      assert.equal(res.status, 200, body.error);
      assert.equal(body.warning, '시험 경고');
      assert.deepEqual(asked, [[home, true], existed ? [path.join(dbDir, 'institution.sqlite'), false] : [dbDir, true]]);
      const status = await (await fetch(l.url + '/api/status', { headers: auth(service) })).json();
      assert.equal(status.configured, true); assert.equal(status.permissionWarning, '시험 경고');
    } finally { await stop(l.server); await service.close(); }
  }
});

test('D11 /api/setup 은 대소문자만 다른 백업 폴더를 윈도우에서 같은 폴더로 거절한다(현재 OS 가 win32 일 때) · 다른 OS 에서는 samePath 규칙만 확인', async t => {
  if (process.platform !== 'win32') { assert.equal(samePath('C:\\TC\\DB', 'c:\\tc\\db', 'win32'), true); return; }
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-case-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const service = await createLocalService({ configFile: path.join(dir, 's.json'), fetchImpl: offline, protect: async () => ({}) });
  const l = await listen(service.app);
  try {
    const db = path.join(dir, 'DB');
    const res = await fetch(l.url + '/api/setup', { method: 'POST', headers: { ...auth(service), Origin: l.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ institution: 'inst-a', relayUrl: 'https://relay.example.org', agentToken: randomKey(), databaseDirectory: db, backupDirectory: db.toLowerCase() + '\\' }) });
    assert.equal(res.status, 400);
  } finally { await stop(l.server); await service.close(); }
});

test('D15 화면 파일: 설치 경로에 . 으로 시작하는 폴더가 있어도 열리고, 없으면 절대경로를 노출하지 않는다', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-web-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dotted = path.join(dir, '.hidden parent', 'web-local-first');
  await mkdir(dotted, { recursive: true });
  await writeFile(path.join(dotted, 'local.html'), '<!doctype html><title>ok</title>');
  for (const [webRoot, expect] of [[dotted, 200], [path.join(dir, 'missing'), 500]]) {
    const service = await createLocalService({ configFile: path.join(dir, `s-${expect}.json`), fetchImpl: offline, webRoot });
    const l = await listen(service.app);
    try {
      const res = await fetch(l.url + '/');
      const text = await res.text();
      assert.equal(res.status, expect, text);
      assert.ok(!text.includes(dir), '응답에 설치 절대경로가 없다');
      if (expect === 500) assert.match(JSON.parse(text).error, /web-local-first/);
    } finally { await stop(l.server); await service.close(); }
  }
});

test('D15 시스템 오류(경로가 든 fs 오류)는 일반 문구로 바꿔 돌려준다', async t => {
  assert.equal(publicError(new Error('기관코드와 중계 연결키를 확인해 주세요.')), '기관코드와 중계 연결키를 확인해 주세요.');
  const fsErr = Object.assign(new Error("ENOTDIR: not a directory, mkdir '/secret/path'"), { code: 'ENOTDIR', syscall: 'mkdir', path: '/secret/path' });
  assert.doesNotMatch(publicError(fsErr), /secret/);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-err-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'afile'), 'x');
  const service = await createLocalService({ configFile: path.join(dir, 's.json'), fetchImpl: offline, protect: async () => ({}) });
  const l = await listen(service.app);
  try {
    const res = await fetch(l.url + '/api/setup', { method: 'POST', headers: { ...auth(service), Origin: l.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ institution: 'inst-a', relayUrl: 'https://relay.example.org', agentToken: randomKey(), databaseDirectory: path.join(dir, 'afile', 'db') }) });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.ok(!body.error.includes(dir), `절대경로 노출 없음: ${body.error}`);
    assert.match(body.error, /폴더/);
  } finally { await stop(l.server); await service.close(); }
});

test('D4 이미 실행 중이면 두 번째 실행은 안내 후 브라우저만 열고 정상 종료한다 · 다른 프로그램이 포트를 쓰면 한국어 오류', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-twice-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await freePort();
  const first = await startLocalService({ port, configFile: path.join(dir, 's.json'), log: quiet, serviceOptions: { fetchImpl: offline } });
  assert.ok(first.server, first.error);
  try {
    const logs = [], opened = [];
    const second = await startLocalService({ port, configFile: path.join(dir, 's.json'), open: true, openBrowser: u => opened.push(u), log: { log: m => logs.push(m), error: m => logs.push(m) } });
    assert.equal(second.alreadyRunning, true);
    // 화면은 1회용 실행 토큰을 붙여 연다(실행 중인 서비스의 열쇠 파일로 만든 토큰 — session.mjs).
    assert.equal(opened.length, 1);
    assert.match(opened[0], new RegExp(`^http://127\\.0\\.0\\.1:${port}/launch\\?t=v1\\.`));
    const launched = await fetch(opened[0], { redirect: 'manual' });
    assert.equal(launched.status, 303, '두 번째 실행이 만든 토큰을 첫 서비스가 받아 준다');
    assert.match(logs.join('\n'), /이미 실행 중/);
    const silent = [];
    const third = await startLocalService({ port, open: false, openBrowser: u => silent.push(u), log: quiet });
    assert.equal(third.alreadyRunning, true); assert.deepEqual(silent, [], '--open 없이(시작프로그램) 중복 실행되면 브라우저를 열지 않는다');
  } finally { await first.shutdown(); }
  const other = http.createServer((req, res) => { res.writeHead(404); res.end('not ours'); });
  await new Promise(r => other.listen(port, '127.0.0.1', r));
  try {
    const errors = [];
    const r = await startLocalService({ port, configFile: path.join(dir, 's2.json'), log: { log() {}, error: m => errors.push(m) }, serviceOptions: { fetchImpl: offline } });
    assert.equal(r.error, 'port_in_use');
    assert.match(errors.join('\n'), new RegExp(`포트 ${port}`));
  } finally { await new Promise(r => other.close(r)); }
});

for (const signal of ['SIGINT', 'SIGHUP']) {
  test(`D14 ${signal} 를 받으면 DB 를 닫고 정상 종료한다`, { skip: process.platform === 'win32' && signal === 'SIGHUP' ? '윈도우에서는 SIGHUP 를 보낼 수 없다' : false }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-sig-')); t.after(() => rm(dir, { recursive: true, force: true }));
    const port = await freePort();
    // 설정된 상태로 시작해 DB 가 열려 있게 한다.
    const dbPath = path.join(dir, 'db', 'institution.sqlite');
    await writeFile(path.join(dir, 's.json'), JSON.stringify({ institution: 'inst-a', relayUrl: 'http://127.0.0.1:9', agentToken: randomKey(), databasePath: dbPath, backupDirectory: '', backupKey: randomKey(), devices: [] }));
    const child = spawn(process.execPath, [serviceFile], { env: { ...process.env, TC_LOCAL_PORT: String(port), TC_LOCAL_CONFIG: path.join(dir, 's.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('시작 안 됨: ' + out)), 10000);
      child.stdout.on('data', () => { if (out.includes('로컬 DB 뷰어')) { clearTimeout(timer); resolve(); } });
    });
    const exited = new Promise(resolve => child.on('exit', (code, sig) => resolve({ code, sig })));
    child.kill(signal);
    const r = await Promise.race([exited, new Promise(r => setTimeout(() => r({ timeout: true }), 8000))]);
    if (r.timeout) child.kill('SIGKILL');
    assert.deepEqual(r, { code: 0, sig: null }, out);
    const left = await readdir(path.dirname(dbPath));
    assert.deepEqual(left.filter(f => f.endsWith('-journal')), [], '롤백 저널이 남지 않는다');
    assert.ok((await readFile(dbPath)).length > 0);
  });
}
