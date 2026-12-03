// PC 원본 모드 프로세스 적합성 — 실행 파일을 띄우고 HTTP 로 몬다 (rust/spec/pc.md §1~§7, §11, §16).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { IMPL, SKIP, AGENT, GOLDEN, ORIGIN, SLUG, SYNC_KEY, readGolden, fixture, launch, fakeSyncServer, rawRequest, until, freePort, agentImport } from './pc-lib.mjs';

const R = await readGolden('pc/routes.json');
const stop = async (p, sig = 'SIGTERM') => { p.child.kill(sig); return p.exit; };

test('--runtime-version 은 JSON 한 줄 {node, pcOk:true} 를 찍고 0 으로 끝난다', { skip: SKIP }, () => {
  const cmd = IMPL === 'js' ? process.execPath : process.env.TC_BIN_SYNC;
  const args = IMPL === 'js' ? [path.join(AGENT, 'src/index.mjs'), '--runtime-version'] : ['--runtime-version'];
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(typeof j.node, 'string'); assert.equal(j.pcOk, true);
});

test('준비 전(원본 DB 없음) — 안내 화면만, DB 를 만들지 않고, 토큰·설치ID 는 설정에 저장, 신호에 잠금 해제 후 0', { skip: SKIP }, async t => {
  const f = await fixture(t, { createDb: false });
  const p = await launch(t, f);
  const s = await p.api('/api/state');
  assert.equal(s.status, 200);
  assert.equal(s.body.ok, true); assert.equal(s.body.mode, 'pc'); assert.equal(s.body.준비, false);
  assert.equal(s.body.이유코드, 'no-db'); assert.equal(s.body.이유, R.setupReason['no-db']);
  assert.ok(s.body.이행?.안내?.미리보기?.includes('--config'), '이행 명령 안내');
  assert.equal(s.headers.get('cache-control'), 'no-store');
  assert.ok(!s.text.includes(SYNC_KEY), '동기화 키를 싣지 않는다');
  assert.equal(existsSync(f.db), false, '준비 전에는 원본 DB 를 만들지 않는다');
  assert.ok(existsSync(`${f.db}.lock`), '잠금 파일 <db>.lock');
  const lock = JSON.parse(await fs.readFile(`${f.db}.lock`, 'utf8'));
  assert.ok(Number.isInteger(lock.pid) && typeof lock.at === 'string');
  const n = await p.api('/api/sync', {});
  assert.equal(n.status, R.notReady.status); assert.equal(n.body.code, 'NOT_READY'); assert.equal(n.body.error, R.notReady.error);
  const cfg = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.match(cfg.pcInstallId, /^pc-[0-9a-f]{32}$/); assert.ok(cfg.bridgeToken?.length >= 32);
  assert.equal(cfg.기관, undefined, '옛 키를 써 넣지 않는다');
  const b = await p.api(`/bridge/status?slug=${SLUG}`, undefined, { origin: `${ORIGIN}`, authorization: `Bearer ${cfg.bridgeToken}` });
  assert.ok(b.status === 403 || b.status === 404, '준비 전에는 브릿지가 없다');
  const e = await stop(p);
  assert.equal(e.code, 0, p.out());
  assert.equal(existsSync(`${f.db}.lock`), false, '종료 때 잠금 해제');
});

test('준비 전(설정 모자람) — 이유코드 config, 빠진 값 한글 라벨', { skip: SKIP }, async t => {
  const f = await fixture(t, { createDb: false, confPatch: { server: '', excelDirectory: '' } });
  const p = await launch(t, f);
  const s = (await p.api('/api/state')).body;
  assert.equal(s.이유코드, 'config'); assert.equal(s.이유, R.setupReason.config);
  assert.deepEqual(s.설정필요.빠짐, ['서버 주소(server)', '엑셀 폴더(excelDirectory)']);
  await stop(p);
});

test('로컬 가드 — Host·Origin 이 이 PC 화면이 아니면 403 문구', { skip: SKIP }, async t => {
  const f = await fixture(t, { createDb: false });
  const p = await launch(t, f);
  const bad1 = await rawRequest(p.port, { path: '/api/state', headers: { host: `evil.example:${p.port}` } });
  assert.equal(bad1.status, 403); assert.deepEqual(bad1.body, { ok: false, error: R.localGuard403 });
  const bad2 = await rawRequest(p.port, { path: '/api/state', headers: { host: `127.0.0.1:${p.port}`, origin: 'https://evil.example' } });
  assert.equal(bad2.status, 403);
  const ok1 = await rawRequest(p.port, { path: '/api/state', headers: { host: `localhost:${p.port}`, origin: `http://localhost:${p.port}`, 'x-tc-local-key': p.key() } });
  assert.equal(ok1.status, 200);
  await stop(p);
});

test('준비됨 — 동기화 헤더·사건 반영 → 백업(.tcbackup) → ack, 상태에 키 없음, 브릿지 가드, 종료 API', { skip: SKIP }, async t => {
  const srv = await fakeSyncServer(t);
  const f = await fixture(t, { server: srv });
  const p = await launch(t, f);
  await until(() => srv.st.requests.some(r => r.path === '/api/pc/inbox'), { what: 'inbox poll' });
  const h = srv.st.headers.find(x => x['x-pc-install']);
  assert.equal(h.authorization, `Bearer ${SYNC_KEY}`); assert.match(h['x-pc-install'], /^pc-[0-9a-f]{32}$/);
  const inboxReq = srv.st.requests.find(r => r.path === '/api/pc/inbox');
  assert.equal(inboxReq.query.limit, '500'); assert.ok('after' in inboxReq.query && 'wait' in inboxReq.query);

  srv.add('schedule.put', 'k1', { note: '가짜' });
  // 야간(KST 22~7시)에는 동기화 루프가 wait=0 + 5분 잠으로 돈다(client operatingHours) — 시각과 무관하게
  // 돌도록 야간이면 화면의 '지금 동기화'(POST /api/sync)로 한 사이클을 당긴다. 주간은 롱폴 깨움 경로 그대로.
  const kstH = (new Date().getUTCHours() + 9) % 24;
  if (kstH < 7 || kstH >= 22) assert.equal((await p.api('/api/sync', {})).status, 200);
  await until(() => srv.st.acks.length > 0, { what: 'ack' });
  const ack = srv.st.acks[0];
  assert.equal(ack.upTo, 1); assert.match(ack.dbHash, /^[0-9a-f]{64}$/); assert.ok(Date.parse(ack.backupAt));
  const files = (await fs.readdir(f.conf.backupDirectory)).filter(n => n.endsWith('.tcbackup'));
  assert.ok(files.length >= 1);
  assert.match(files[0], new RegExp(`^${SLUG}-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d-\\d{3}Z\\.tcbackup$`));
  const exp = await readGolden('pc/backup/sample-expected.json');
  const raw = await fs.readFile(path.join(f.conf.backupDirectory, files.at(-1)), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(raw)), exp.keyOrder, '.tcbackup 키 순서');
  const cfg = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.equal(Buffer.from(cfg.backupKey, 'base64').length, 32, 'backupKey 생성·저장');

  const s = await p.api('/api/state');
  assert.equal(s.body.준비, true); assert.equal(s.body.institution, SLUG);
  assert.equal(s.body.연결코드, `${f.conf.port}.${cfg.bridgeToken}`);
  for (const k of ['동기화', '백업', '충돌', '삭제대기', '이관', '정리', '폴더동기화', '분석']) assert.ok(k in s.body, k);
  assert.ok(!s.text.includes(SYNC_KEY) && !s.text.includes(cfg.backupKey), '키를 싣지 않는다');
  assert.ok(!s.text.includes('010-0000'), '전화번호를 싣지 않는다');

  // 화면 API 오류 문구
  const bad = await p.api('/api/conflicts/resolve', { id: 'x' });
  assert.equal(bad.status, 400); assert.equal(bad.body.error, R.api.find(a => a.path === '/api/conflicts/resolve').bad.error);
  const miss = await p.api('/api/conflicts/resolve', { id: 999, 선택: 'pc' });
  assert.equal(miss.status, 404);
  const pd = await p.api('/api/pending-deletes/decide', { 키들: ['k1|90001|2026-09-07'], 결정: 'delete' });
  assert.equal(pd.status, 409); assert.equal(pd.body.code, 'PENDING_STALE');
  const np = await p.api('/api/folder-sync/apply', { planId: 'x' });
  assert.equal(np.status, 409); assert.equal(np.body.code, 'NO_PLAN');
  const am = await p.api('/api/analysis/submit', { month: '2026-9' });
  assert.equal(am.status, 400); assert.equal(am.body.error, '달은 YYYY-MM 형식이어야 합니다.');
  const rc = await p.api('/api/retention/confirm', {});
  assert.equal(rc.status, 400);

  // 브릿지 가드
  const B = R.bridge, tok = cfg.bridgeToken, host = `127.0.0.1:${p.port}`, org = ORIGIN;
  const pre = await rawRequest(p.port, { method: 'OPTIONS', path: `/bridge/status?slug=${SLUG}`, headers: { host, origin: org } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], org);
  assert.equal(pre.headers['access-control-allow-headers'], B.corsAllowHeaders);
  assert.equal(pre.headers['access-control-allow-methods'], B.corsAllowMethods);
  assert.equal(pre.headers['access-control-allow-private-network'], 'true');
  const wrongOrigin = await rawRequest(p.port, { path: `/bridge/status?slug=${SLUG}`, headers: { host, origin: 'https://other.example.invalid', authorization: `Bearer ${tok}` } });
  assert.equal(wrongOrigin.status, 403); assert.equal(wrongOrigin.body.error, B.badOrigin.error);
  const wrongTok = await rawRequest(p.port, { path: `/bridge/status?slug=${SLUG}`, headers: { host, origin: org, authorization: 'Bearer nope' } });
  assert.equal(wrongTok.status, 401); assert.equal(wrongTok.body.error, B.badToken.error);
  const wrongSlug = await rawRequest(p.port, { path: '/bridge/status?slug=other', headers: { host, origin: org, authorization: `Bearer ${tok}` } });
  assert.equal(wrongSlug.status, 403); assert.equal(wrongSlug.body.error, B.badSlug.error);
  const wrongHost = await rawRequest(p.port, { path: `/bridge/status?slug=${SLUG}`, headers: { host: `evil.example:${p.port}`, origin: org, authorization: `Bearer ${tok}` } });
  assert.equal(wrongHost.status, 403);
  const auth = { host, origin: org, authorization: `Bearer ${tok}` };
  const st = await rawRequest(p.port, { path: `/bridge/status?slug=${SLUG}`, headers: auth });
  assert.equal(st.status, 200); assert.equal(st.body.ok, true); assert.equal(st.body.mode, 'pc'); assert.equal(st.body.slug, SLUG);
  for (const k of ['폴더', '마지막동기화', 'pendingPlan', 'lastBackupAt', 'lastAckSeq', 'serverConnected']) assert.ok(k in st.body, k);
  const sc = await rawRequest(p.port, { method: 'POST', path: `/bridge/folder-sync?slug=${SLUG}`, headers: { ...auth, 'content-type': 'application/json' }, body: { scope: 'year' } });
  assert.equal(sc.status, 400); assert.equal(sc.body.code, 'BAD_SCOPE'); assert.equal(sc.body.error, B.badScope.error);
  const iv = await rawRequest(p.port, { path: `/bridge/interventions?slug=${SLUG}`, headers: auth });
  assert.equal(iv.status, 400); assert.equal(iv.body.error, B.interventionsBad.error);
  const iv2 = await rawRequest(p.port, { path: `/bridge/interventions?slug=${SLUG}&date=2026-09-07`, headers: auth });
  assert.equal(iv2.status, 200); assert.deepEqual(iv2.body, { ok: true, items: [] });
  const fna = await rawRequest(p.port, { path: `/bridge/file/${encodeURIComponent('비밀.txt')}?slug=${SLUG}`, headers: auth });
  assert.equal(fna.status, 400); assert.equal(fna.body.error, B.fileNotAllowed.error);
  const fm = await rawRequest(p.port, { path: `/bridge/file/${encodeURIComponent('수업.csv')}?slug=${SLUG}`, headers: auth });
  assert.equal(fm.status, 404); assert.equal(fm.body.missing, true);

  // 정상 종료 요청
  const sd = await p.api('/api/shutdown', {});
  assert.equal(sd.status, 200); assert.deepEqual(sd.body, { ok: true, 종료: true });
  const e = await p.exit;
  assert.equal(e.code, 0, p.out());
  assert.equal(existsSync(`${f.db}.lock`), false);
});

test('단일 인스턴스 — 같은 원본 두 번째 실행은 running 안내 후 0, 포트 점유는 1', { skip: SKIP }, async t => {
  const f = await fixture(t, { createDb: false });
  const p1 = await launch(t, f);
  const p2 = await launch(t, f, { waitFor: null });
  const e2 = await p2.exit;
  assert.equal(e2.code, 0, p2.out()); assert.match(p2.out(), /이미 PC 원본 프로그램이 돌고 있습니다\(pid \d+\)/);
  // 같은 포트, 다른 원본
  const g = await fixture(t, { createDb: false, confPatch: { port: f.conf.port } });
  const p3 = await launch(t, g, { waitFor: null });
  const e3 = await p3.exit;
  assert.equal(e3.code, 1, p3.out()); assert.match(p3.out(), new RegExp(`포트 ${f.conf.port} 을 다른 프로그램이 쓰고 있습니다`));
  assert.equal(existsSync(`${g.db}.lock`), false, '포트 실패 때 잠금을 남기지 않는다');
  await stop(p1);
});

test('폴더 동기화 첫 실행 — 파일 재생성, 수업·참여자 CSV 는 골든과 바이트 동일(BOM·CRLF·수식 방어)', { skip: SKIP }, async t => {
  const srv = await fakeSyncServer(t);
  const f = await fixture(t, { server: srv, excelExtras: true });
  const p = await launch(t, f);
  const r = await p.api('/api/folder-sync', { scope: 'term' });
  assert.equal(r.status, 200, r.text); assert.equal(r.body.ok, true); assert.equal(r.body.계획, null); assert.equal(r.body.첫동기화, true);
  for (const n of ['수업.csv', '참여자.csv']) {
    const got = await fs.readFile(path.join(f.conf.excelDirectory, n));
    const want = await fs.readFile(path.join(GOLDEN, 'pc/excel', n));
    assert.ok(got.equals(want), `${n} 바이트 동일`);
  }
  const att = await fs.readFile(path.join(f.conf.excelDirectory, '출결.csv'), 'utf8');
  const gatt = await fs.readFile(path.join(GOLDEN, 'pc/excel/출결.csv'), 'utf8');
  assert.equal(att.split('\r\n')[0], gatt.split('\r\n')[0], '출결 머리글(BOM 포함)');
  for (const line of gatt.split('\r\n').filter(l => l.startsWith('2026-09-07'))) assert.ok(att.includes(line), `출결 행 ${line}`);
  const readme = await fs.readFile(path.join(f.conf.excelDirectory, '읽어주세요.txt'));
  assert.deepEqual([...readme.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const xl = await fs.readFile(path.join(f.conf.excelDirectory, '현재출석.xlsx'));
  assert.equal(xl.subarray(0, 2).toString(), 'PK');
  // 재생성 후 브릿지 파일 읽기 → version = sha256
  const cfg = JSON.parse(await fs.readFile(f.file, 'utf8'));
  const auth = { host: `127.0.0.1:${p.port}`, origin: ORIGIN, authorization: `Bearer ${cfg.bridgeToken}` };
  const g = await rawRequest(p.port, { path: `/bridge/file/${encodeURIComponent('수업.csv')}?slug=${SLUG}`, headers: auth });
  assert.equal(g.status, 200);
  assert.equal(Buffer.from(g.body.data, 'base64').toString('utf8'), (await fs.readFile(path.join(GOLDEN, 'pc/excel/수업.csv'), 'utf8')));
  const put = await rawRequest(p.port, { method: 'PUT', path: `/bridge/file/${encodeURIComponent('수업.csv')}?slug=${SLUG}`, headers: { ...auth, 'content-type': 'application/octet-stream', 'x-tc-version': 'stale' }, body: Buffer.from('x') });
  assert.equal(put.status, 409); assert.equal(put.body.error, R.bridge.fileVersion.error);
  await stop(p);
});

test('설치 ID 불일치 — 원본 DB 의 pc_install_id 와 설정이 다르면 기동 실패(1)', { skip: SKIP }, async t => {
  const srv = await fakeSyncServer(t);
  const f = await fixture(t, { server: srv, createDb: false, confPatch: { pcInstallId: 'pc-config-value' } });
  const { seedDb } = await import('./pc-lib.mjs');
  await seedDb(f.db, { installId: 'pc-other-value' });
  const p = await launch(t, f, { waitFor: null });
  const e = await p.exit;
  assert.equal(e.code, 1, p.out());
  assert.match(p.out(), /원본 DB 의 설치 ID 와 설정의 pcInstallId 가 다릅니다/);
});

test('스키마 — 구현이 만든 원본(이행 --commit)과 골든 sqlite_master 가 같다', { skip: SKIP }, async t => {
  const { createFakeServer } = await agentImport('src/pc/migration/fake-server.mjs');
  const fake = createFakeServer({ syncKey: SYNC_KEY, data: {
    classes: [{ id: 'k1', name: '가짜 노래교실', term: null, day: '월', recurrence: 'weekly', anchorDate: null, time: '10:00', startTime: null, endTime: null, place: '', tch: '', mgr: '', cap: 10, enr: 1, wait: 0, rowVersion: '2026-09-01 00:00:00' }],
    members: [{ memberNo: '90001', name: '홍길동' }],
    enrollments: [{ classId: 'k1', memberNo: '90001', status: 'active' }],
    attendance: [{ classId: 'k1', memberNo: '90001', roundNo: 36, sessionDate: '2026-09-07', status: '출석', recordedAt: '2026-09-07T01:00:00.000Z', recordedBy: 'tch@example.invalid' }],
  } });
  const base = await fake.listen(); t.after(() => fake.close());
  const f = await fixture(t, { createDb: false, confPatch: { server: base } });
  const cmd = IMPL === 'js' ? process.execPath : process.env.TC_BIN_SYNC;
  const pre = IMPL === 'js' ? [path.join(AGENT, 'src/index.mjs')] : [];
  const args = [...pre, '--migrate', '--config', f.file, '--institution', SLUG, '--db', f.db, '--from-server', '--server', base, '--backup-dir', f.conf.backupDirectory, '--approval-code', '12345678', '--commit'];
  await fs.mkdir(f.home, { recursive: true });
  const r = await new Promise(res => { const { spawn } = require_child(); const c = spawn(cmd, args, { cwd: f.root, env: { ...process.env, HOME: f.home, USERPROFILE: f.home, TC_SYNC_KEY: '' } }); let o = '', e = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d); c.on('exit', code => res({ code, o, e })); });
  assert.equal(r.code, 0, r.o + r.e);
  const rep = JSON.parse(r.o);
  assert.equal(rep.dryRun, false); assert.equal(rep.error, undefined); assert.equal(rep.integrity.integrity, 'ok');
  assert.equal(fake.state.mode, 'pc', 'done 이 서버에 닿았다'); assert.equal(fake.state.doneCalls.length, 1);
  const done = fake.state.doneCalls[0];
  assert.deepEqual(Object.keys(done.hashes).sort(), ['analysisContext', 'attendance', 'classes', 'enrollments', 'interventions', 'members', 'notices', 'terms']);
  const { DatabaseSync } = await import('node:sqlite');
  const d = new DatabaseSync(f.db, { readOnly: true });
  const master = d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map(x => ({ ...x }));
  const meta = Object.fromEntries(d.prepare('SELECT key, value FROM meta').all().map(x => [x.key, x.value]));
  const uv = d.prepare('PRAGMA user_version').get().user_version;
  d.close();
  const g = await readGolden('pc/schema.json');
  assert.equal(uv, g.userVersion);
  assert.deepEqual(master, g.sqliteMaster);
  assert.equal(meta.institution, SLUG); assert.equal(meta.schema, '2'); assert.ok(meta.bootstrap_at); assert.match(meta.pc_install_id, /^pc-[0-9a-f]{32}$/);
  const cfg = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.equal(cfg.pcInstallId, meta.pc_install_id, '설정·원본 같은 설치 ID');
  assert.equal(Buffer.from(cfg.backupKey, 'base64').length, 32);
});

import { createRequire } from 'node:module';
function require_child() { return createRequire(import.meta.url)('node:child_process'); }
void freePort;

/* 다른 OS 계정 차단(화면 세션) — 두 구현이 같은 규칙·같은 토큰 형식·같은 문구여야 한다.
   토큰은 agent 의 local-first mintLaunchToken(공용 형식 v1.<nonce>.<만료ms>.<HMAC>)으로 만들어 두 구현에 넣는다. */
test('화면 세션 — 열쇠 없음·지어낸 쿠키·다른 열쇠 토큰 401, Origin 없는 POST 403, 1회용 실행 링크 → HttpOnly·SameSite=Strict 쿠키', { skip: SKIP }, async t => {
  const S = await agentImport('src/pc/app/session.mjs');
  const f = await fixture(t);
  const p = await launch(t, f);
  const key = p.key();
  assert.ok(key.length >= 43, '설정 파일 옆 pc-session.key');
  if (process.platform !== 'win32') assert.equal((await fs.stat(path.join(path.dirname(f.file), 'pc-session.key'))).mode & 0o777, 0o600);
  const h = { host: `127.0.0.1:${p.port}` }, origin = `http://127.0.0.1:${p.port}`;
  for (const extra of [{}, { cookie: `tc_pc_sid=${'A'.repeat(43)}` }, { 'x-tc-local-key': 'B'.repeat(43) }]) {
    const r = await rawRequest(p.port, { path: '/api/state', headers: { ...h, ...extra } });
    assert.equal(r.status, 401, JSON.stringify(extra));
    assert.deepEqual(r.body, { ok: false, error: S.AUTH_REQUIRED, code: 'AUTH_REQUIRED' });
    const page = await rawRequest(p.port, { path: '/', headers: { ...h, ...extra } });
    assert.equal(page.status, 401); assert.equal(page.text, S.AUTH_REQUIRED);
    const sd = await rawRequest(p.port, { method: 'POST', path: '/api/shutdown', headers: { ...h, ...extra, origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(sd.status, 401, `shutdown ${JSON.stringify(extra)}`);
  }
  for (const route of ['/api/shutdown', '/api/sync', '/api/conflicts/resolve', '/api/pending-deletes/decide', '/api/retention/confirm']) {
    const r = await rawRequest(p.port, { method: 'POST', path: route, headers: { ...h, 'x-tc-local-key': key, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 403, `Origin 없는 ${route}`);
  }
  const forged = S.mintLaunchToken('C'.repeat(43));
  const fl = await rawRequest(p.port, { path: `/launch?t=${forged}`, headers: h });
  assert.equal(fl.status, 401); assert.equal(fl.text, S.LAUNCH_INVALID); assert.equal(fl.headers['set-cookie'], undefined);
  const t1 = S.mintLaunchToken(key);
  const ln = await rawRequest(p.port, { path: `/launch?t=${t1}`, headers: h });
  assert.equal(ln.status, 303); assert.equal(ln.headers.location, '/');
  const sc = [].concat(ln.headers['set-cookie'])[0];
  assert.match(sc, /^tc_pc_sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict$/);
  const cookie = sc.split(';')[0];
  const st = await rawRequest(p.port, { path: '/api/state', headers: { ...h, cookie } });
  assert.equal(st.status, 200); assert.ok(String(st.body.연결코드).startsWith(`${p.port}.`), '세션이 있으면 연결코드');
  assert.equal((await rawRequest(p.port, { path: `/launch?t=${t1}`, headers: h })).status, 401, '1회용');
  const sd = await rawRequest(p.port, { method: 'POST', path: '/api/shutdown', headers: { ...h, cookie, origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(sd.status, 200);
  assert.equal((await p.exit).code, 0, p.out());
});
