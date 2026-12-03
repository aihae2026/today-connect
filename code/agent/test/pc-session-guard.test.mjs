// PC 원본 화면 세션 가드 — 2026-11-25 적대 검증 회귀(JS 판 안쪽 시험. 두 구현 공통은 rust/conformance/pc-session-guard.test.mjs).
//   ① 가드경로: 대소문자·`//`·`%2F`·끝 `/`·`.`/공백·`::$DATA`·`..`·`\` 를 한 정규형으로(Rust web.rs guard_path 와 같은 표).
//   ② 세션 없이 /API/state(연결코드)·/API/sync·/API/shutdown·`//`·/INDEX.HTML 이 통하지 않는다.
//   ③ --open 실행 링크는 127.0.0.1, 쿠키는 같은 호스트에. [::1]:<포트> 도 이 프로그램이 잡고(Host [::1] 403), 끄면 같이 닫는다.
//   ④ 로컬 가드 403 에도 no-store·nosniff.
//   실제 서버·브라우저에 닿지 않는다(브라우저 여는 함수는 가짜). 이름·번호는 대역.
//   실행: cd agent && node --test test/pc-session-guard.test.mjs   (변이: PC_APP_SRC=<복사본 src/pc/app 폴더>)
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = process.env.PC_APP_SRC ? pathToFileURL(path.resolve(process.env.PC_APP_SRC) + '/').href : pathToFileURL(path.join(HERE, '../src/pc/app/')).href;
const { startPcApp } = await import(APP + 'index.mjs');
const { PC원본실행 } = await import(APP + 'main.mjs');
const { 가드경로 } = await import(APP + 'web.mjs');
const S = await import(APP + 'session.mjs');
const { openStore } = await import('../src/pc/store/index.mjs');

const quiet = { log() {}, warn() {}, error() {} };
const FAST = { longPollSeconds: 1, minPollGapMs: 5, minBackoffMs: 20, maxBackoffMs: 50, operatingHours: [0, 24], autoRetentionCheck: false };
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
async function ipv6Loopback() { const s = net.createServer(); try { await new Promise((r, j) => { s.once('error', j); s.listen(0, '::1', r); }); await new Promise(r => s.close(r)); return true; } catch { return false; } }
const HAS6 = await ipv6Loopback();

/** 동기화 서버는 닿지 않는 주소(시험은 화면만 본다). 원본 DB 는 대역 자료로 이행 완료. */
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pcguard-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const db = path.join(root, '원본', 'inst-a.sqlite');
  const conf = { mode: 'pc', institution: 'inst-a', institutionName: '시험기관', db, server: 'http://127.0.0.1:9', syncKey: 'tcsync_guard_test_key',
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://institution.example/inst-a', port: await freePort() };
  const file = path.join(root, 'config.json');
  await fs.writeFile(file, JSON.stringify(conf));
  const st = openStore(db, 'inst-a');
  st.upsertMember({ memberNo: '000123', name: '가나다' }, { source: 'bootstrap' });
  st.setMeta('bootstrap_at', '2026-10-01T00:00:00Z');
  st.close();
  return { root, file, conf };
}
async function start(t, f) {
  const app = await startPcApp({ configFile: f.file, log: quiet, syncOptions: FAST, analysisSchedule: { initialDelayMs: 3600e3 }, autoSms: { enabled: false } });
  t.after(() => app.stop());
  return app;
}
/** 원시 요청 — 경로를 그대로(fetch·URL 은 `//`·`..` 를 풀어 버린다), host 는 '127.0.0.1' | '::1'. */
function raw(port, { method = 'GET', path: p = '/', headers = {}, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers }, setHost: false }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', c => b += c);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: b }));
    });
    req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
  });
}

test('가드경로 — 우회 모양을 한 정규형으로(Rust guard_path 와 같은 표)', () => {
  for (const [rawPath, want] of [
    ['/', '/'], ['//', '/'], ['///', '/'], ['/index.html', '/index.html'], ['//index.html', '/index.html'], ['/INDEX.HTML', '/index.html'],
    ['/index.html/', '/index.html'], ['/index.html.', '/index.html'], ['/index.html ', '/index.html'], ['/index.html::$DATA', '/index.html'],
    ['/API/state', '/api/state'], ['/Api/State/', '/api/state'], ['//api/state', '/api/state'], ['/./api/state', '/api/state'],
    ['/x/../api/state', '/api/state'], ['/a\\..\\API', '/api'], ['/launch', '/launch'], ['/bridge/status', '/bridge/status'],
    /* JS 는 req.path(%xx 그대로)를 받아 스스로 푼다 */
    ['/%2F', '/'], ['/%2Fapi/state', '/api/state'], ['/api%2Fstate', '/api/state'], ['/%61pi/state', '/api/state'], ['/%E0%A4%A', '/%e0%a4%a'],
  ]) assert.equal(가드경로(rawPath), want, rawPath);
});

test('세션 없이 /API/state(연결코드)·/API/sync·/API/shutdown·// ·/INDEX.HTML 은 401 — 세션이 있어도 대소문자 다른 경로는 없는 경로', async t => {
  const f = await fixture(t);
  const app = await start(t, f);
  const port = app.conf.port, origin = `http://127.0.0.1:${port}`;
  for (const p of ['/API/state', '/Api/State', '/api/state/', '//api/state', '/%2Fapi/state', '/x/../api/state']) {
    const r = await raw(port, { path: p });
    assert.equal(r.status, 401, `GET ${p}`); assert.ok(!r.text.includes('연결코드'), p);
  }
  for (const p of ['//', '//index.html', '/INDEX.HTML', '/Index.html', '/index.html/', '/%2F', '/index.html.']) {
    const r = await raw(port, { path: p });
    assert.equal(r.status, 401, `GET ${p}`); assert.equal(r.text, S.AUTH_REQUIRED, p);
  }
  let down = 0; app.requestShutdown = () => { down++; };
  for (const p of ['/API/sync', '/API/backup/now', '/Api/pending-deletes/later', '/API/shutdown']) {
    const r = await raw(port, { method: 'POST', path: p, headers: { origin, 'content-type': 'application/json' } });
    assert.equal(r.status, 401, `POST ${p}`);
  }
  await new Promise(r => setTimeout(r, 30));
  assert.equal(down, 0, '끄기 요청이 들어가지 않았다');
  const k = { [S.KEY_HEADER]: app.auth.key };
  assert.equal((await raw(port, { path: '/api/state', headers: k })).status, 200);
  for (const p of ['/API/state', '/api/state/']) assert.equal((await raw(port, { path: p, headers: k })).status, 404, `세션 있어도 ${p}`);
  assert.equal((await raw(port, { method: 'POST', path: '/API/shutdown', headers: { ...k, origin, 'content-type': 'application/json' } })).status, 404);
  assert.equal(down, 0);
});

test('로컬 가드 403 에도 no-store·nosniff', async t => {
  const f = await fixture(t);
  const app = await start(t, f);
  for (const req of [{ headers: { host: 'evil.example' } }, { headers: { host: `[::1]:${app.conf.port}` } }, { method: 'POST', path: '/api/sync', headers: { [S.KEY_HEADER]: app.auth.key } }]) {
    const r = await raw(app.conf.port, { path: '/api/state', ...req });
    assert.equal(r.status, 403, JSON.stringify(req));
    assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['x-content-type-options'], 'nosniff');
  }
});

test('--open 실행 링크는 127.0.0.1 — 303 상대 경로 / + host-only 쿠키로 같은 호스트의 첫 장·API 가 열린다(브라우저는 가짜)', async t => {
  const f = await fixture(t);
  const app = await start(t, f);
  const opened = [], logs = [];
  await PC원본실행(f.file, { log: { log: m => logs.push(m), warn() {}, error: m => logs.push(m) }, exit() {}, signals: false, open: true, browser: u => opened.push(u) });
  assert.equal(opened.length, 1);
  const u = new URL(opened[0]);
  assert.equal(u.host, `127.0.0.1:${app.conf.port}`, opened[0]);
  const r = await raw(app.conf.port, { path: u.pathname + u.search });
  assert.equal(r.status, 303); assert.equal(r.headers.location, '/');
  const sc = [].concat(r.headers['set-cookie'])[0];
  assert.ok(!/domain=/i.test(sc), sc);
  const cookie = sc.split(';')[0];
  assert.equal((await raw(app.conf.port, { path: '/', headers: { cookie } })).status, 200);
  assert.equal((await raw(app.conf.port, { path: '/api/state', headers: { cookie } })).status, 200);
});

test('기동 안내 문구도 127.0.0.1(localhost 아님)', async t => {
  const f = await fixture(t);
  const logs = [];
  const app = await PC원본실행(f.file, { log: { log: m => logs.push(m), warn() {}, error() {} }, exit() {}, signals: false, open: false, syncOptions: FAST, analysisSchedule: { initialDelayMs: 3600e3 }, autoSms: { enabled: false } });
  t.after(() => app?.stop());
  const line = logs.find(l => String(l).includes('담당자 화면'));
  assert.ok(line?.includes(`http://127.0.0.1:${f.conf.port}`), line);
  assert.ok(!logs.join('\n').includes('http://localhost'), logs.join('\n'));
});

test('[::1]:<포트> 도 잡는다 — Host [::1] 403, localhost 는 같은 가드, 끄면 [::1] 도 닫힌다', { skip: !HAS6 && 'IPv6 루프백 없음' }, async t => {
  const f = await fixture(t);
  const app = await start(t, f);
  const port = app.conf.port;
  let r6 = null;
  for (let i = 0; i < 50 && !r6; i++) { r6 = await raw(port, { host: '::1', headers: { host: `[::1]:${port}` }, path: '/api/state' }).catch(() => null); if (!r6) await new Promise(r => setTimeout(r, 20)); }
  assert.ok(r6, '[::1] 에 붙지 못했다(리스너 없음)');
  assert.equal(r6.status, 403);
  const lh = { host: `localhost:${port}` };
  assert.equal((await raw(port, { host: '::1', headers: lh, path: '/api/state' })).status, 401);
  assert.equal((await raw(port, { host: '::1', headers: lh, path: '/API/state' })).status, 401);
  assert.equal((await raw(port, { host: '::1', headers: { ...lh, [S.KEY_HEADER]: app.auth.key }, path: '/api/state' })).status, 200);
  await app.stop();
  await assert.rejects(raw(port, { host: '::1', headers: lh, path: '/' }), /ECONNREFUSED|ECONNRESET/, '끈 뒤 [::1] 도 닫힘');
  /* 같은 포트로 다시 켜도 [::1] 을 다시 잡는다(앞 프로그램이 자리를 남기지 않았다) */
  const logs = [];
  const again = await startPcApp({ configFile: f.file, log: { log() {}, warn: m => logs.push(m), error: m => logs.push(m) }, syncOptions: FAST, analysisSchedule: { initialDelayMs: 3600e3 }, autoSms: { enabled: false } });
  t.after(() => again.stop());
  await new Promise(r => setTimeout(r, 50));
  assert.ok(!logs.some(l => String(l).includes('[::1]')), logs.join('\n'));
});

test('[::1]:<포트> 를 남이 먼저 잡았으면 기동은 계속하고 [보안] 로그', { skip: !HAS6 && 'IPv6 루프백 없음' }, async t => {
  const f = await fixture(t);
  const squat = net.createServer(s => s.destroy());
  await new Promise(r => squat.listen(f.conf.port, '::1', r));
  t.after(() => new Promise(r => squat.close(r)));
  const errs = [];
  const app = await startPcApp({ configFile: f.file, log: { log() {}, warn: m => errs.push(m), error: m => errs.push(m) }, syncOptions: FAST, analysisSchedule: { initialDelayMs: 3600e3 }, autoSms: { enabled: false } });
  t.after(() => app.stop());
  for (let i = 0; i < 50 && !errs.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.ok(errs.some(e => String(e).startsWith('[보안] [::1]')), errs.join('\n'));
  assert.equal((await raw(app.conf.port, { path: '/api/state', headers: { [S.KEY_HEADER]: app.auth.key } })).status, 200);
});
