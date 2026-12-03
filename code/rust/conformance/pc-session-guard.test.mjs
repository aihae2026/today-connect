// PC 원본 화면 세션 가드 — 2026-11-25 적대 검증 회귀 (agent/src/pc/app/web.mjs 가드경로 · rust/crates/tc-pc/src/app/web.rs guard_path).
//   ① 대소문자·`//`·`/%2F`·끝 `/`·`.`·`..` 로 세션 가드를 비켜 /api(연결코드·끄기)·화면 첫 장에 닿지 못한다.
//   ② 실행 링크·안내 주소는 127.0.0.1(localhost 는 브라우저가 [::1] 먼저 붙는다), [::1]:<포트> 도 같은 프로그램이 잡아 자리를 막는다.
//   ③ 로컬 가드 403 에도 no-store·nosniff.
//   실행: TC_IMPL=js node --test rust/conformance/pc-session-guard.test.mjs
//         TC_BIN_SYNC=<todaysconnection-sync> node --test rust/conformance/pc-session-guard.test.mjs
//   데이터는 전부 가짜. 브라우저를 열지 않는다(--open 을 쓰지 않고 열쇠 파일로 실행 토큰을 만든다).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { SKIP, fixture, launch, fakeSyncServer, rawRequest, agentImport, until } from './pc-lib.mjs';

const API_BYPASS = ['/API/state', '/Api/State', '/api/state/', '//api/state', '/./api/state', '/%2Fapi/state', '/api%2Fstate', '/%61pi/state', '/x/../api/state', '/API/state.', '/api/state::$DATA'];
const PAGE_BYPASS = ['/', '/index.html', '//', '///', '//index.html', '/INDEX.HTML', '/Index.html', '/index.html/', '/%2F', '/%2Findex.html', '/./index.html', '/index.html.', '/x/../index.html'];
const POST_BYPASS = ['/API/sync', '/API/backup/now', '/Api/pending-deletes/later', '/api/sync/', '//api/sync', '/API/shutdown', '/api/shutdown/'];

/** [::1] 로 붙는 원시 요청(rawRequest 는 127.0.0.1 고정). */
function raw6(port, { method = 'GET', path: p = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '::1', family: 6, port, method, path: p, headers, setHost: false }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', c => b += c);
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, text: b, body: json }); });
    });
    req.on('error', reject); req.end();
  });
}
async function ipv6Loopback() {
  const s = net.createServer();
  try { await new Promise((r, j) => { s.once('error', j); s.listen(0, '::1', r); }); await new Promise(r => s.close(r)); return true; } catch { return false; }
}

test('세션 가드 우회 — 대소문자·// ·%2F·끝 /·. ·.. 경로로 /api·화면 첫 장에 닿지 못한다(세션 없음 401), 프로그램은 꺼지지 않는다', { skip: SKIP }, async t => {
  const S = await agentImport('src/pc/app/session.mjs');
  const srv = await fakeSyncServer(t);
  const f = await fixture(t, { server: srv });
  const p = await launch(t, f);
  const h = { host: `127.0.0.1:${p.port}` }, origin = `http://127.0.0.1:${p.port}`;
  for (const path of API_BYPASS) {
    const r = await rawRequest(p.port, { path, headers: h });
    assert.equal(r.status, 401, `GET ${path}: ${r.status} ${r.text.slice(0, 80)}`);
    assert.deepEqual(r.body, { ok: false, error: S.AUTH_REQUIRED, code: 'AUTH_REQUIRED' }, path);
    assert.ok(!r.text.includes('연결코드'), `${path}: 연결코드 유출`);
  }
  for (const path of PAGE_BYPASS) {
    const r = await rawRequest(p.port, { path, headers: h });
    assert.equal(r.status, 401, `GET ${path}: ${r.status}`);
    assert.ok(!String(r.headers['content-type']).includes('text/html'), `${path}: 첫 장(HTML) 유출`);
    assert.equal(r.text, S.AUTH_REQUIRED, path);
  }
  for (const path of POST_BYPASS) {
    const r = await rawRequest(p.port, { method: 'POST', path, headers: { ...h, origin, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401, `POST ${path}: ${r.status} ${r.text.slice(0, 80)}`);
  }
  /* 끄기 우회가 안 먹혔다 — 아직 돈다 */
  const alive = await Promise.race([p.exit.then(() => 'exited'), new Promise(r => setTimeout(() => r('alive'), 300))]);
  assert.equal(alive, 'alive', p.out());
  /* 세션(열쇠)이 있으면: 정확한 경로만 라우트(두 구현 같음 — 대소문자·끝 / 는 404) */
  const k = { ...h, 'x-tc-local-key': p.key() };
  const st = await rawRequest(p.port, { path: '/api/state', headers: k });
  assert.equal(st.status, 200); assert.ok(String(st.body.연결코드).startsWith(`${p.port}.`));
  const page = await rawRequest(p.port, { path: '/', headers: k });
  assert.equal(page.status, 200); assert.match(String(page.headers['content-type']), /^text\/html/);
  for (const path of ['/API/state', '/api/state/']) assert.equal((await rawRequest(p.port, { path, headers: k })).status, 404, `세션 있어도 ${path} 는 없는 경로`);
  const sd = await rawRequest(p.port, { method: 'POST', path: '/API/shutdown', headers: { ...k, origin, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(sd.status, 404, '대소문자 다른 끄기는 없는 경로');
});

test('로컬 가드 403(다른 Host·Origin 없는 POST)에도 no-store·nosniff', { skip: SKIP }, async t => {
  const f = await fixture(t);
  const p = await launch(t, f);
  for (const [what, req] of [['다른 Host', { path: '/api/state', headers: { host: `evil.example:${p.port}`, 'x-tc-local-key': p.key() } }],
    ['[::1] Host', { path: '/api/state', headers: { host: `[::1]:${p.port}`, 'x-tc-local-key': p.key() } }],
    ['Origin 없는 POST', { method: 'POST', path: '/api/sync', headers: { host: `127.0.0.1:${p.port}`, 'x-tc-local-key': p.key(), 'content-type': 'application/json' }, body: '{}' }]]) {
    const r = await rawRequest(p.port, req);
    assert.equal(r.status, 403, what);
    assert.equal(r.headers['cache-control'], 'no-store', `${what}: no-store`);
    assert.equal(r.headers['x-content-type-options'], 'nosniff', `${what}: nosniff`);
  }
});

test('화면 주소는 127.0.0.1 — 안내 문구, 실행 링크 → 쿠키가 같은 호스트(127.0.0.1)에 붙어 첫 장·API 가 열린다', { skip: SKIP }, async t => {
  const S = await agentImport('src/pc/app/session.mjs');
  const f = await fixture(t);
  const p = await launch(t, f);
  assert.ok(p.out().includes(`담당자 화면 : http://127.0.0.1:${p.port}`), p.out());
  assert.ok(!/http:\/\/localhost/.test(p.out()), `localhost 안내 금지\n${p.out()}`);
  const h = { host: `127.0.0.1:${p.port}` };
  const ln = await rawRequest(p.port, { path: `/launch?t=${S.mintLaunchToken(p.key())}`, headers: h });
  assert.equal(ln.status, 303); assert.equal(ln.headers.location, '/', '상대 경로 — 같은 호스트에 남는다');
  const sc = [].concat(ln.headers['set-cookie'])[0];
  assert.ok(!/domain=/i.test(sc), `Domain 없음(host-only): ${sc}`);
  const cookie = sc.split(';')[0];
  const page = await rawRequest(p.port, { path: '/', headers: { ...h, cookie } });
  assert.equal(page.status, 200); assert.match(String(page.headers['content-type']), /^text\/html/);
  assert.equal((await rawRequest(p.port, { path: '/api/state', headers: { ...h, cookie } })).status, 200);
});

test('[::1]:<포트> 도 같은 프로그램이 잡는다 — Host [::1] 은 403, localhost 는 같은 가드(세션 없음 401·열쇠 200)', { skip: SKIP || (!(await ipv6Loopback()) && '이 PC 에 IPv6 루프백 없음') }, async t => {
  const f = await fixture(t);
  const p = await launch(t, f);
  const r6 = await until(() => raw6(p.port, { path: '/api/state', headers: { host: `[::1]:${p.port}` } }).catch(() => null), { what: '[::1] 리스너', timeout: 5000 });
  assert.equal(r6.status, 403, 'Host [::1] 은 로컬 가드가 막는다');
  const lh = { host: `localhost:${p.port}` };
  const n = await raw6(p.port, { path: '/api/state', headers: lh });
  assert.equal(n.status, 401, 'localhost(::1 로 붙음) 세션 없음');
  for (const path of ['/API/state', '//']) assert.equal((await raw6(p.port, { path, headers: lh })).status, 401, `[::1] ${path}`);
  const y = await raw6(p.port, { path: '/api/state', headers: { ...lh, 'x-tc-local-key': p.key() } });
  assert.equal(y.status, 200); assert.ok(String(y.body.연결코드).startsWith(`${p.port}.`));
});

test('[::1]:<포트> 를 남이 먼저 잡아도 기동은 계속하고 [보안] 로그를 남긴다(127.0.0.1 화면은 정상)', { skip: SKIP || (!(await ipv6Loopback()) && '이 PC 에 IPv6 루프백 없음') }, async t => {
  const f = await fixture(t);
  const squat = net.createServer(s => s.destroy());
  await new Promise((r, j) => { squat.once('error', j); squat.listen(f.conf.port, '::1', r); });
  t.after(() => new Promise(r => squat.close(r)));
  const p = await launch(t, f);
  await until(() => p.out().includes('[보안] [::1]'), { what: `[보안] 로그\n${p.out()}`, timeout: 5000 });
  assert.equal((await rawRequest(p.port, { path: '/api/state', headers: { host: `127.0.0.1:${p.port}`, 'x-tc-local-key': p.key() } })).status, 200);
});
