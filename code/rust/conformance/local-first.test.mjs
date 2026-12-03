// local-first 서비스 적합성 시험 — rust/spec/local-first.md.
// 실행(w15-rust 에서): TC_IMPL=js node --test rust/conformance/local-first.test.mjs
//                      TC_BIN_LOCAL=<exe> node --test rust/conformance/local-first.test.mjs
// 중계는 가짜(이 시험이 봉투를 seal/open 한다 — 봉투 형식 자체가 계약). 데이터는 전부 가짜.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createDecipheriv, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SKIP_LOCAL, fakeApi, spawnImpl, client, rawRequest, freePort, normalize, golden, tmpRoot, until, agentImport } from './lib.mjs';

const { seal, open } = await agentImport('src/local-first/crypto.mjs');
const TOKEN = 'agent-token-fake-'.padEnd(40, 'x');

async function setupEnv(t) {
  const root = await tmpRoot(t, 'tc-local-conf-');
  const relay = { queue: [], results: [], polls: [] };
  const api = await fakeApi(t, {
    'POST /api/relay/inst-a/poll': (req, u, body) => { relay.polls.push({ auth: req.headers.authorization, body }); return [200, { messages: relay.queue.splice(0) }]; },
    'POST /api/relay/inst-a/result': (req, u, body) => { relay.results.push(body); return [200, { ok: true }]; },
  });
  const port = await freePort();
  const cfgFile = path.join(root, '설정', 'settings.json');
  const env = { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), TC_LOCAL_CONFIG: cfgFile, TC_LOCAL_PORT: String(port) };
  await fs.mkdir(env.HOME, { recursive: true });
  const norm = v => normalize(v, { paths: [[root, '<ROOT>'], [api.base, '<RELAY>']] });
  return { root, relay, api, port, cfgFile, env, norm };
}
const pick = r => ({ status: r.status, body: r.body ?? r.text });

test('local-first — 설정·기기·중계 명령·조회·백업 (스크립트 세션)', { skip: SKIP_LOCAL }, async t => {
  const E = await setupEnv(t);
  await spawnImpl(t, 'local', { env: E.env, cwd: E.root, waitFor: '로컬 DB 뷰어' });
  // 다른 OS 계정 차단(session): 같은 계정만 읽을 수 있는 설정 폴더의 열쇠 파일로 인증한다.
  const key = (await fs.readFile(path.join(path.dirname(E.cfgFile), 'local-session.key'), 'utf8')).trim();
  const authed = { 'x-tc-local-key': key };
  const base = client(E.port);
  const call = (p, body, headers = {}) => base(p, body, { ...authed, ...headers });
  const out = {};
  // 열쇠 없는 클라이언트(= 다른 OS 계정)는 민감 경로 401, 상태는 최소 응답.
  for (const [p, body] of [['/api/view'], ['/api/setup', {}], ['/api/devices', { role: 'admin' }], ['/api/devices/revoke', { id: 'x' }], ['/api/backup', {}]]) {
    assert.equal((await base(p, body)).status, 401, p);
  }
  assert.deepEqual((await base('/api/status')).body, { configured: false, authenticated: false, devices: [] });

  out.status0 = (await call('/api/status')).body;
  const st0 = await call('/api/status');
  out.headers = Object.fromEntries(['cache-control', 'x-content-type-options', 'referrer-policy', 'content-security-policy', 'x-powered-by'].map(h => [h, st0.headers.get(h)]));
  out.badHost = await rawRequest(E.port, { path: '/api/status', headers: { host: `evil.example.invalid:${E.port}` } }).then(r => ({ status: r.status, text: r.text }));
  out.postNoOrigin = await rawRequest(E.port, { method: 'POST', path: '/api/setup', headers: { 'content-type': 'application/json' }, body: '{}' }).then(r => ({ status: r.status, text: r.text }));
  out.postBadOrigin = await rawRequest(E.port, { method: 'POST', path: '/api/setup', headers: { 'content-type': 'application/json', origin: 'http://evil.example.invalid' }, body: '{}' }).then(r => ({ status: r.status, text: r.text }));
  out.badJson = await rawRequest(E.port, { method: 'POST', path: '/api/setup', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${E.port}`, ...authed }, body: '{bad' }).then(r => ({ status: r.status, body: r.body }));

  const dbDir = path.join(E.root, 'db'), bkDir = path.join(E.root, 'backup');
  const good = { institution: 'inst-a', relayUrl: `${E.api.base}/inst-a/`, agentToken: TOKEN, databaseDirectory: dbDir, backupDirectory: bkDir };
  out.devicesBeforeSetup = pick(await call('/api/devices', { role: 'admin' }));
  out.viewBeforeSetup = pick(await call('/api/view'));
  const bad = [
    ['inst', { ...good, institution: 'Inst_A' }], ['token', { ...good, agentToken: 'short' }],
    ['url-parse', { ...good, relayUrl: 'not a url' }], ['url-http', { ...good, relayUrl: 'http://relay.example.invalid' }],
    ['url-path', { ...good, relayUrl: `${E.api.base}/other` }], ['url-query', { ...good, relayUrl: `${E.api.base}/?a=1` }],
    ['rel-dir', { ...good, databaseDirectory: 'db' }], ['same-dir', { ...good, backupDirectory: dbDir + '/' }],
  ];
  out.setupErrors = {};
  for (const [name, body] of bad) out.setupErrors[name] = pick(await call('/api/setup', body));
  out.setup = pick(await call('/api/setup', good));
  out.setupAgain = pick(await call('/api/setup', good));

  out.deviceBad = pick(await call('/api/devices', { role: 'teacher', programs: [] }));
  const adminPair = JSON.parse((await call('/api/devices', { role: 'admin' })).body.pairing);
  const teacherPair = JSON.parse((await call('/api/devices', { role: 'teacher', programs: ['p1', 'p1'] })).body.pairing);
  out.pairingKeys = Object.keys(adminPair);
  out.teacherPairing = { ...teacherPair, deviceId: '<ID>', key: '<KEY>', relayToken: '<TOK>' };

  const settingsText = await fs.readFile(E.cfgFile, 'utf8');
  assert.ok(!settingsText.includes('\n') && !settingsText.startsWith('﻿'), '설정은 한 줄 JSON·BOM 없음');
  const settings = JSON.parse(settingsText);
  out.settingsShape = { keys: Object.keys(settings), deviceKeys: Object.keys(settings.devices[0]), relayUrl: settings.relayUrl, databasePath: settings.databasePath, backupKeyBytes: Buffer.from(settings.backupKey, 'base64').length, devices: settings.devices.map(d => ({ role: d.role, programs: d.programs })) };

  // ── 중계 명령 ────────────────────────────────────────────────
  let rid = 0;
  const send = async (pair, request) => {
    const requestId = `r${++rid}`;
    E.relay.queue.push(await seal(pair.key, { institution: 'inst-a', deviceId: pair.deviceId, requestId, direction: 'request', expiresAt: Date.now() + 30000 }, request));
    return requestId;
  };
  const A = (operationId, action, payload, baseVersion = 0) => ({ operationId, action, payload, baseVersion });
  const script = [
    [adminPair, A('op1', 'program.save', { code: 'p1', name: '가짜 노래교실', time: '월 10:00', place: '1층', instructor: '강사A', capacity: 1 })],
    [adminPair, A('op2', 'member.save', { no: 'm1', name: '홍길동', phone: '010-0000-0001' })],
    [adminPair, A('op3', 'member.save', { no: 'm2', name: '김가짜', phone: 'bad!' })],
    [adminPair, A('op4', 'member.save', { no: 'm2', name: '김가짜', phone: '' })],
    [adminPair, A('op5', 'session.save', { program: 'p1', id: 's1', starts: '2026-02-02T01:00:00.000Z', status: 'scheduled' })],
    [adminPair, A('op6', 'enrollment.change', { program: 'p1', member: 'm1', status: 'active', effective: '2026-01-05T00:00:00.000Z', reason: '가짜 등록' })],
    [adminPair, A('op7', 'enrollment.change', { program: 'p1', member: 'm2', status: 'active', effective: '2026-01-06T00:00:00.000Z' })],
    [adminPair, A('op8', 'enrollment.change', { program: 'p1', member: 'm2', status: 'waiting', effective: '2026-01-06T00:00:00.000Z' })],
    [teacherPair, A('op9', 'attendance.record', { session: 's1', member: 'm1', status: 'present' })],
    [teacherPair, A('op10', 'program.save', { code: 'p1', name: 'x', time: 'x', place: 'x', instructor: 'x', capacity: 5 }, 1)],
    [teacherPair, A('op9', 'attendance.record', { session: 's1', member: 'm1', status: 'present' })],
    [adminPair, A('op9', 'attendance.record', { session: 's1', member: 'm1', status: 'present' })],
    [adminPair, A('op11', 'intervention.create', { session: 's1', member: 'm1', id: 'iv1', action: '유선연락', reasons: ['건강', '건강'] })],
    [adminPair, A('op12', 'intervention.create', { session: 's1', member: 'm1', id: 'iv2', action: '없는조치' })],
    [adminPair, A('op13', 'program.save', { code: 'p1', name: '가짜 노래교실', time: '월 10:00', place: '1층', instructor: '강사A', capacity: 0 }, 1)],
    [adminPair, A('op14', 'nope.write', {})],
    [teacherPair, { action: 'catalog.read', payload: {} }],
    [teacherPair, { action: 'roster.read', payload: { program: 'p1', session: 's1' } }],
    [adminPair, { action: 'program.read', payload: { program: 'p1' } }],
  ];
  const ids = [];
  for (const [pair, req] of script) { ids.push([await send(pair, req), pair]); await until(() => E.relay.results.length === ids.length, { what: `중계 결과 ${ids.length}`, timeout: 10000 }); }
  const results = [];
  for (const [i, [requestId, pair]] of ids.entries()) {
    const env = E.relay.results.find(r => r.requestId === requestId);
    assert.deepEqual(Object.keys(env), ['v', 'institution', 'deviceId', 'requestId', 'direction', 'expiresAt', 'iv', 'ciphertext']);
    results.push({ step: i + 1, action: script[i][1].action, result: await open(pair.key, env, { institution: 'inst-a', deviceId: pair.deviceId, requestId, direction: 'response' }) });
  }
  out.relayResults = results;
  const poll = E.relay.polls.at(-1);
  assert.equal(poll.auth, `Bearer ${TOKEN}`);
  out.pollBody = poll.body.devices.map(d => ({ id: d.id === adminPair.deviceId ? '<ADMIN>' : '<TEACHER>', tokenHashOk: d.tokenHash === createHash('sha256').update(d.id === adminPair.deviceId ? adminPair.relayToken : teacherPair.relayToken).digest('base64') }));

  // ── 조회 ────────────────────────────────────────────────
  out.viewCatalog = (await call('/api/view')).body;
  out.viewProgram = (await call('/api/view?action=program.read&program=p1')).body;
  out.viewRoster = (await call('/api/view?action=roster.read&program=p1&session=s1')).body;
  out.viewBad = pick(await call('/api/view?action=x.read&program=p1'));
  out.viewNoSession = pick(await call('/api/view?action=roster.read&program=p1&session=zz'));

  // ── 백업 ────────────────────────────────────────────────
  const b = await call('/api/backup', {});
  out.backup = { ...b.body, path: path.relative(bkDir, b.body.path).replace(/\d{13}/, '<MS>') };
  const archive = JSON.parse(await fs.readFile(b.body.path, 'utf8'));
  assert.deepEqual(Object.keys(archive), ['v', 'institution', 'iv', 'tag', 'ciphertext']);
  const d = createDecipheriv('aes-256-gcm', Buffer.from(settings.backupKey, 'base64'), Buffer.from(archive.iv, 'base64'));
  d.setAAD(Buffer.from('tc-backup-v1:inst-a')); d.setAuthTag(Buffer.from(archive.tag, 'base64'));
  const plain = Buffer.concat([d.update(Buffer.from(archive.ciphertext, 'base64')), d.final()]);
  const snap = path.join(E.root, 'snap.sqlite'); await fs.writeFile(snap, plain);
  const db = new DatabaseSync(snap, { readOnly: true });
  out.backupContent = { meta: db.prepare('SELECT * FROM meta ORDER BY key').all(), members: db.prepare('SELECT no,name FROM members ORDER BY no').all(), operations: db.prepare('SELECT COUNT(*) n FROM operations').get().n,
    tables: db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() };
  db.close();
  const live = new DatabaseSync(settings.databasePath, { readOnly: true });
  out.pragmas = { journal_mode: live.prepare('PRAGMA journal_mode').get().journal_mode };
  live.close();

  out.revoke = pick(await call('/api/devices/revoke', { id: teacherPair.deviceId }));
  out.status1 = (await call('/api/status')).body;
  out.root = { status: (await call('/')).status, assetCss: (await call('/assets/style.css')).status };

  await golden('local-first/session.json', E.norm(out));
});

test('local-first — 이미 실행 중이면 안내 후 exit 0, 남의 포트면 exit 1', { skip: SKIP_LOCAL }, async t => {
  const E = await setupEnv(t);
  await spawnImpl(t, 'local', { env: E.env, cwd: E.root, waitFor: '로컬 DB 뷰어' });
  const second = await spawnImpl(t, 'local', { env: E.env, cwd: E.root });
  assert.equal((await second.exit).code, 0);
  assert.match(second.out(), new RegExp(`오늘의연결 로컬 DB가 이미 실행 중입니다\\. 화면 주소: http://127\\.0\\.0\\.1:${E.port}`));

  const socks = new Set();
  const holder = net.createServer(s => { socks.add(s); s.on('error', () => {}); s.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n'); });
  await new Promise(r => holder.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of socks) s.destroy(); return new Promise(r => holder.close(r)); });
  const busy = holder.address().port;
  const third = await spawnImpl(t, 'local', { env: { ...E.env, TC_LOCAL_PORT: String(busy) }, cwd: E.root });
  assert.equal((await third.exit).code, 1);
  assert.match(third.out(), new RegExp(`포트 ${busy}을\\(를\\) 다른 프로그램이 사용하고 있어 시작하지 못했습니다\\. 그 프로그램을 종료하거나 PC를 다시 시작한 뒤 다시 실행해 주세요\\.`));
});

// [::1] 선점 토큰 탈취 재발 방지: 화면 주소는 127.0.0.1, 서비스는 [::1]:<포트> 도 잡는다(못 잡으면 안내만 남기고 계속).
const IPV6 = await new Promise(r => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(0, '::1', () => s.close(() => r(true))); });
const listenV6 = (srv, port) => new Promise((res, rej) => { srv.once('error', rej); srv.listen(port, '::1', () => res(srv)); });
test('local-first — 화면 주소는 127.0.0.1, [::1] 도 잡아 선점을 막는다', { skip: SKIP_LOCAL || (!IPV6 && 'IPv6 루프백 없음') }, async t => {
  const E = await setupEnv(t);
  const p = await spawnImpl(t, 'local', { env: E.env, cwd: E.root, waitFor: '로컬 DB 뷰어' });
  assert.match(p.out(), new RegExp(`로컬 DB 뷰어: http://127\\.0\\.0\\.1:${E.port}\\n`));
  assert.doesNotMatch(p.out(), /\[::1\]/, '정상 기동이면 [::1] 안내 없음');
  const evil = net.createServer(s => s.destroy());
  t.after(() => new Promise(r => evil.listening ? evil.close(r) : r()));
  await assert.rejects(listenV6(evil, E.port), e => e.code === 'EADDRINUSE');
  // [::1] 로 들어온 요청(주소창 localhost)도 같은 서비스가 받는다.
  const st = await new Promise((res, rej) => { const c = net.connect(E.port, '::1', () => c.end(`GET /api/status HTTP/1.1\r\nHost: localhost:${E.port}\r\nConnection: close\r\n\r\n`)); let b = ''; c.on('data', d => b += d); c.on('close', () => res(b)); c.on('error', rej); });
  assert.match(st, /^HTTP\/1\.1 200/); assert.match(st, /"authenticated":false/);
});

test('local-first — [::1] 을 빼앗겨도 안내만 남기고 127.0.0.1 로 기동', { skip: SKIP_LOCAL || (!IPV6 && 'IPv6 루프백 없음') }, async t => {
  const E = await setupEnv(t);
  let hits = 0; const socks = new Set();
  const evil = await listenV6(net.createServer(s => { hits++; socks.add(s); s.on('error', () => {}); s.end('HTTP/1.1 200 OK\r\ncontent-length: 4\r\n\r\nevil'); }), E.port);
  t.after(() => { for (const s of socks) s.destroy(); return new Promise(r => evil.close(r)); });
  const p = await spawnImpl(t, 'local', { env: E.env, cwd: E.root, waitFor: '로컬 DB 뷰어' });
  await until(() => p.out().includes('[::1]'), { what: `[::1] 안내\n${p.out()}`, timeout: 5000 });
  assert.ok(p.out().includes(`[주의] [::1]:${E.port} 를 다른 프로그램이 사용하고 있습니다. 화면은 바로가기(127.0.0.1 주소)로만 여세요.`), p.out());
  assert.match(p.out(), new RegExp(`로컬 DB 뷰어: http://127\\.0\\.0\\.1:${E.port}\\n`));
  assert.equal((await client(E.port)('/api/status')).status, 200);
  assert.equal(hits, 0);
});

test('local-first — 깨진 설정 파일이면 시작 실패 exit 1', { skip: SKIP_LOCAL }, async t => {
  const E = await setupEnv(t);
  await fs.mkdir(path.dirname(E.cfgFile), { recursive: true });
  await fs.writeFile(E.cfgFile, '{broken');
  const p = await spawnImpl(t, 'local', { env: E.env, cwd: E.root });
  assert.equal((await p.exit).code, 1);
  assert.match(p.out(), /로컬 DB를 열지 못했습니다\. 설정·경로·실행 환경을 확인해 주세요\./);
});

test('local-first — SIGTERM 이면 정상 종료(exit 0)', { skip: SKIP_LOCAL || (process.platform === 'win32' && 'Windows 는 SIGTERM 없음') }, async t => {
  const E = await setupEnv(t);
  const p = await spawnImpl(t, 'local', { env: E.env, cwd: E.root, waitFor: '로컬 DB 뷰어' });
  p.child.kill('SIGTERM');
  assert.equal((await p.exit).code, 0);
});
