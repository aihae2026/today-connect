// 동기화·자동문자 프로그램(server 모드) 적합성 시험 — rust/spec/sync.md.
// 실행(w15-rust 에서): TC_IMPL=js node --test rust/conformance/sync.test.mjs
//                      TC_BIN_SYNC=<exe> node --test rust/conformance/sync.test.mjs
// 데이터는 전부 가짜(홍길동·김가짜…, 010-0000-xxxx, *.example.invalid).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SKIP_SYNC, fakeApi, spawnImpl, client, rawRequest, freePort, normalize, golden, kstDate, tmpRoot, until } from './lib.mjs';

const KEY = 'tcsync_conformance_fake_key';
const BOM = '﻿';
const 명부 = BOM + '회원번호,이름,전화번호,수신거부\r\n90001,홍길동,010-0000-0001,\r\n90002,김가짜,010-0000-0002,\r\n90003,박가명,,\r\n90004,이수신,010-0000-0004,예\r\n090005,최보정,01000000005,\r\n90006,오번호,1000000006,\r\n';

function scenarioServer(t) {
  const D0 = kstDate(0), D1 = kstDate(-1), D2 = kstDate(-2);
  const ago = new Date(Date.now() - 3 * 3600e3).toISOString();
  const row = (날짜, 수업명, 수업ID, 회원번호, 상태, 결석계 = '', 회차 = 12) => ({ 날짜, 회차, 수업명, 수업ID, 회원번호, 상태, 결석계, 기록시각: ago });
  const rows = [
    row(D0, '노래교실', 'k1', '90001', '결석'), row(D0, '노래교실', 'k1', '90002', '결석', 'Y'),
    row(D0, '노래교실', 'k1', '90003', '결석'), row(D0, '노래교실', 'k1', '90004', '결석'),
    row(D0, '노래교실', 'k1', '90005', '결석'), row(D0, '노래교실', 'k1', '90006', '출석'),
    row(D0, '노래교실', 'k1', '99999', '결석'), row(D0, '체조교실', 'k2', '90001', '결석', '', 3),
    row(D1, '노래교실', 'k1', '90001', '결석', '', 11),
  ];
  return fakeApi(t, {
    'GET /api/export/sms-policy': () => [200, { ok: true, 정책: { 자동발송: { 사용: true, 지연분: 60, 하루최대: 2 }, 발송금지시간: { 시작: 0, 끝: 0 }, 기본문구: '[{기관}] {이름} 님, 오늘 {수업} 결석 안내(가짜)' } }],
    'GET /api/export/attendance': () => [200, { ok: true, rows, truncated: false }],
    'GET /api/export/attendance-keys': (req, u) => [200, { ok: true, from: u.searchParams.get('from'), to: D0, truncated: false, classIds: ['k1', 'k2'], keys: rows.map(r => [r.날짜, r.회차, r.회원번호, r.수업ID]) }],
    'GET /api/export/interventions': () => [200, { ok: true, rows: [{ 결석일: D0, 수업명: '노래교실', 수업ID: 'k1', 회원번호: '90003', 조치: '연락함', 기록시각: ago, 수정시각: ago, 삭제: '', 개입ID: 'iv-1' }], truncated: false }],
    'POST /api/sync/heartbeat': () => [200, { ok: true }],
    'GET /api/export/connection': () => [200, { ok: true, slug: 'inst-a' }],
    'POST /api/sms/send-auto': (req, u, body, st) => {
      const n = (st.sendCount = (st.sendCount || 0) + 1);
      const 제외 = (body.messages || []).filter(m => m.회원번호 === '90005').map(m => ({ 회원번호: m.회원번호, 수업ID: 'k1', 날짜: D0, 사유: '이미 조치된 결석입니다', 코드: 'INTERVENED' }));
      return [200, { ok: true, 보낸수: body.messages.length - 제외.length, 제외, requestId: `req-${n}` }];
    },
  }).then(api => ({ api, D0, D1, D2 }));
}

async function fixture(t, api, { port = 0, patch = {} } = {}) {
  const root = await tmpRoot(t, 'tc-sync-conf-');
  const dir = path.join(root, '자료');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '회원명부.csv'), 명부);
  // 지난 날짜 줄(서버에서 사라짐 → 삭제대기)
  await fs.writeFile(path.join(dir, '출결_실명.csv'), BOM + `날짜,회차,수업명,회원번호,이름,상태,결석계,수업ID\r\n${kstDate(-2)},10,노래교실,90002,김가짜,출석,,k1\r\n`);
  const conf = {
    '//': '주석 키는 보존된다(가짜 설정)',
    기관: { 이름: '가짜기관', 주소: 'https://web.example.invalid/inst-a', 서버: api.base, 동기화키: KEY },
    폴더: { 경로: dir, 회원명부: '회원명부.csv' },
    동기화: { 주기: '0 0 1 1 *' },
    문자: { 사용: true, 모의발송: false, 자동발송: { 사용: false, 점검주기: '0 0 1 1 *' } },
    화면: { 포트: port || await freePort() },
    연결: { 토큰: 'tok-fake-conformance', slug: 'inst-a' },
    ...patch,
  };
  const file = path.join(root, 'config.json');
  await fs.writeFile(file, JSON.stringify(conf));
  const norm = v => normalize(v, { paths: [[dir, '<DIR>'], [root, '<ROOT>'], [api.base, '<API>']] });
  return { root, dir, file, conf, norm, port: conf.화면.포트, home: path.join(root, 'home') };
}
const readText = f => fs.readFile(f, 'utf8');
const reqs = (api, norm) => norm(api.st.requests.map(({ auth, ...r }) => r)).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

test('once — 동기화 1회: 파일·상태·서버 요청·설정 재저장', { skip: SKIP_SYNC }, async t => {
  const { api } = await scenarioServer(t);
  const f = await fixture(t, api);
  const p = await spawnImpl(t, 'sync', { args: ['--config', f.file, '--once'], cwd: f.root, env: { HOME: f.home, USERPROFILE: f.home, TC_CONFIG: f.file } });
  const e = await p.exit;
  assert.equal(e.code, 0, p.out());
  assert.match(p.out(), /동기화 완료 — 출결 8줄 · 오늘 발송 후보 5명/);
  assert.ok(api.st.requests.every(r => r.auth === `Bearer ${KEY}`), '모든 요청에 Bearer 동기화키');
  for (const name of ['출결_실명.csv', '문자_발송후보.csv', '개입기록.csv']) {
    const text = await readText(path.join(f.dir, name));
    assert.ok(text.startsWith(BOM), `${name} BOM`); assert.ok(!/[^\r]\n/.test(text), `${name} CRLF`);
    await golden(`sync/once/${name}`, f.norm(text));
  }
  await golden('sync/once/state.json', f.norm(JSON.parse(await readText(path.join(f.dir, '.동기화상태.json')))));
  await golden('sync/once/requests.json', reqs(api, f.norm));
  const confText = await readText(f.file);
  assert.ok(confText.startsWith('{\n  "//"'), '2칸 들여쓰기·키 순서 보존');
  const confJson = JSON.parse(confText); confJson.화면.포트 = '<PORT>';
  await golden('sync/once/config.json', f.norm(confJson));
});

test('상주 — 로컬 API·발송·자동발송·브릿지·메모·지난 삭제', { skip: SKIP_SYNC }, async t => {
  const { api, D0 } = await scenarioServer(t);
  const f = await fixture(t, api);
  const p = await spawnImpl(t, 'sync', { args: ['--config', f.file], cwd: f.root, env: { HOME: f.home, USERPROFILE: f.home, TC_CONFIG: f.file }, waitFor: '담당자 화면' });
  const call = client(f.port);
  await until(async () => (await call('/api/state').catch(() => null))?.body?.마지막동기화, { what: '첫 동기화', timeout: 20000 });
  const out = {};

  // 가드
  out.badHost = await rawRequest(f.port, { path: '/api/state', headers: { host: `evil.example.invalid:${f.port}` } }).then(r => ({ status: r.status, body: r.body }));
  out.badOrigin = await rawRequest(f.port, { path: '/api/state', headers: { origin: 'https://evil.example.invalid' } }).then(r => ({ status: r.status, body: r.body }));
  out.noStore = (await call('/api/connection')).headers.get('cache-control');
  out.connection = (await call('/api/connection')).body;
  out.connection.코드 = out.connection.코드.replace(String(f.port), '<PORT>');
  out.connection.폴더선택가능 = out.connection.폴더선택가능 === (process.platform === 'win32') ? '<win32일 때만 true>' : out.connection.폴더선택가능;
  out.state1 = (await call('/api/state')).body;

  // 설정
  out.settingsBadKey = await call('/api/settings', { 바꿀것: { '기관.서버': 'x' } }).then(r => ({ status: r.status, body: r.body }));
  out.settingsBadVal = await call('/api/settings', { 바꿀것: { '문자.자동발송.지연분': 5 } }).then(r => ({ status: r.status, body: r.body }));

  // 자동발송 1회(하루최대 2 → 셋째 건 미발송, 90005 는 서버 제외)
  out.autoNow = (await call('/api/auto-now', {})).body;
  // 직접 발송: 체조교실 90001 은 한도 밖이었다 → 손으로 보낸다. 노래교실 90001 은 중복.
  out.send = (await call('/api/send', { 보낼것: [
    { 회원번호: '90001', 문구: '가짜 안내 문구입니다', 수업명: '체조교실', 날짜: D0 },
    { 회원번호: '90001', 문구: '가짜 안내 문구입니다', 수업명: '노래교실', 날짜: D0 },
    { 회원번호: '90003', 문구: '번호 없는 분' }] })).body;
  out.sendEmpty = await call('/api/send', { 보낼것: [] }).then(r => ({ status: r.status, body: r.body }));
  out.sendFreeShort = await call('/api/send-free', { 회원번호들: ['90001'], 문구: '짧음' }).then(r => ({ status: r.status, body: r.body }));
  out.sendFree = (await call('/api/send-free', { 회원번호들: ['90002', '90004', '90003'], 문구: '[{기관}] {이름} 님 휴강 안내(가짜) {수업}', 수업명: '노래교실' })).body;

  // 메모
  out.memo = (await call('/api/memo', { 결석일: D0, 수업명: '노래교실', 회원번호: '90001', 이름: '홍길동', 메모: '가짜 통화 메모', 적은사람: '담당A' })).body;
  out.memoEmpty = await call('/api/memo', { 회원번호: '90001', 메모: '  ' }).then(r => ({ status: r.status, body: r.body }));
  out.memoLong = await call('/api/memo', { 회원번호: '90001', 메모: '가'.repeat(201) }).then(r => ({ status: r.status, body: r.body }));

  // 지난 날짜 삭제
  const st2 = (await call('/api/state')).body;
  out.pastNoKeys = await call('/api/past-deletes/confirm', {}).then(r => ({ status: r.status, body: r.body }));
  out.pastLater = (await call('/api/past-deletes/later', {})).body;
  out.pastConfirm = (await call('/api/past-deletes/confirm', { 키들: st2.삭제대기.map(x => x.키) })).body;

  // 브릿지
  const bh = { origin: 'https://web.example.invalid', authorization: 'Bearer tok-fake-conformance' };
  out.bridgeStatus = await rawRequest(f.port, { path: '/bridge/status?slug=inst-a', headers: bh }).then(r => ({ status: r.status, body: r.body, cors: r.headers['access-control-allow-origin'] }));
  out.bridgeBadToken = await rawRequest(f.port, { path: '/bridge/status?slug=inst-a', headers: { ...bh, authorization: 'Bearer nope' } }).then(r => ({ status: r.status, body: r.body }));
  out.bridgeBadOrigin = await rawRequest(f.port, { path: '/bridge/status?slug=inst-a', headers: { ...bh, origin: 'https://evil.example.invalid' } }).then(r => ({ status: r.status, body: r.body }));
  out.bridgeBadSlug = await rawRequest(f.port, { path: '/bridge/status?slug=inst-b', headers: bh }).then(r => ({ status: r.status, body: r.body }));
  out.bridgeOptions = await rawRequest(f.port, { method: 'OPTIONS', path: '/bridge/status', headers: { origin: bh.origin } }).then(r => ({ status: r.status, methods: r.headers['access-control-allow-methods'], pna: r.headers['access-control-allow-private-network'] }));
  out.bridgeFileMissing = await rawRequest(f.port, { path: '/bridge/file/수업.csv?slug=inst-a'.replace('수업', encodeURIComponent('수업')), headers: bh }).then(r => ({ status: r.status, body: r.body }));
  out.bridgeFileBad = await rawRequest(f.port, { path: '/bridge/file/x.txt?slug=inst-a', headers: bh }).then(r => ({ status: r.status, body: r.body }));
  const put = await rawRequest(f.port, { method: 'PUT', path: `/bridge/file/${encodeURIComponent('수업.csv')}?slug=inst-a`, headers: { ...bh, 'content-type': 'application/octet-stream', 'x-tc-version': 'missing' }, body: Buffer.from('a,b\r\n') });
  out.bridgePut = { status: put.status, body: put.body };
  out.bridgePutStale = await rawRequest(f.port, { method: 'PUT', path: `/bridge/file/${encodeURIComponent('수업.csv')}?slug=inst-a`, headers: { ...bh, 'content-type': 'application/octet-stream', 'x-tc-version': 'missing' }, body: Buffer.from('c') }).then(r => ({ status: r.status, body: r.body }));

  out.reset = (await call('/api/send-reset', {})).body;
  out.state2 = (await call('/api/state')).body;

  await golden('sync/resident/api.json', f.norm(out));
  await golden('sync/resident/문자_발송이력.csv', f.norm(await readText(path.join(f.dir, '문자_발송이력.csv'))));
  await golden('sync/resident/연락메모.csv', f.norm(await readText(path.join(f.dir, '연락메모.csv'))));
  await golden('sync/resident/출결_실명.csv', f.norm(await readText(path.join(f.dir, '출결_실명.csv'))));
  await golden('sync/resident/state.json', f.norm(JSON.parse(await readText(path.join(f.dir, '.동기화상태.json')))));
  await golden('sync/resident/send-auto-requests.json', f.norm(api.st.requests.filter(r => r.path === '/api/sms/send-auto').map(r => ({ contentType: r.contentType, body: r.body }))));
  const conf = JSON.parse(await readText(f.file));
  assert.equal(conf.문자.자동발송.사용, true); assert.equal(conf.문자.자동발송.하루최대, 2);
});

test('포트 사용 중 — 오류 문구 후 exit 1', { skip: SKIP_SYNC }, async t => {
  const { api } = await scenarioServer(t);
  const holder = (await import('node:net')).createServer();
  await new Promise(r => holder.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => holder.close(r)));
  const f = await fixture(t, api, { port: holder.address().port });
  const p = await spawnImpl(t, 'sync', { args: ['--config', f.file], cwd: f.root, env: { HOME: f.home, USERPROFILE: f.home, TC_CONFIG: f.file } });
  const e = await p.exit;
  assert.equal(e.code, 1);
  assert.match(p.out(), new RegExp(`담당자 화면을 열지 못했습니다 — 포트 ${f.port} 을 다른 프로그램이 쓰고 있습니다\\.`));
  assert.match(p.out(), /"화면": \{ "포트": \.\.\. \} 를 다른 번호\(예: 8790\)로 바꿔 주십시오\./);
});

test('once — 서버 거절이면 exit 1 · 하트비트에 오류', { skip: SKIP_SYNC }, async t => {
  const api = await fakeApi(t, {
    'GET /api/export/sms-policy': () => [200, { ok: true, 정책: {} }],
    'GET /api/export/attendance': () => [200, { ok: false, error: '가짜 거절' }],
    'POST /api/sync/heartbeat': () => [200, { ok: true }],
  });
  const f = await fixture(t, api);
  const p = await spawnImpl(t, 'sync', { args: ['--config', f.file, '--once'], cwd: f.root, env: { HOME: f.home, USERPROFILE: f.home, TC_CONFIG: f.file } });
  assert.equal((await p.exit).code, 1);
  assert.match(p.out(), /동기화 실패 — 서버에서 출결을 받지 못했습니다: 가짜 거절/);
  const hb = api.st.requests.find(r => r.path === '/api/sync/heartbeat');
  assert.deepEqual(normalize(hb.body), { at: '<TS>', rows: 0, error: '가짜 거절' });
});

// 안전 — 이미 보낸 건(보낸것)·발송 확인불가 건(확인불가)은 자동발송에서도, 담당자 직접 발송에서도 다시 보내지 않는다.
// (위 상주 시험의 '중복'은 한 요청 안의 같은 건키라 이 상태 기반 차단을 시험하지 못한다 — R5 변이 검사에서 드러남)
test('중복 차단 — 보낸것·확인불가 키는 자동·직접 발송 모두 다시 보내지 않는다', { skip: SKIP_SYNC }, async t => {
  const { api, D0 } = await scenarioServer(t);
  const f = await fixture(t, api);
  const at = new Date(Date.now() - 3600e3).toISOString();
  await fs.writeFile(path.join(f.dir, '.동기화상태.json'), JSON.stringify({ 보낸것: { [`${D0}|노래교실|90001`]: at }, 확인불가: { [`${D0}|체조교실|90001`]: at } }));
  const p = await spawnImpl(t, 'sync', { args: ['--config', f.file], cwd: f.root, env: { HOME: f.home, USERPROFILE: f.home, TC_CONFIG: f.file }, waitFor: '담당자 화면' });
  const call = client(f.port);
  await until(async () => (await call('/api/state').catch(() => null))?.body?.마지막동기화, { what: '첫 동기화', timeout: 20000 });
  const sent = () => api.st.requests.filter(r => r.path === '/api/sms/send-auto').flatMap(r => r.body.messages || []);
  await call('/api/auto-now', {});
  assert.ok(!sent().some(m => m.회원번호 === '90001'), `자동발송이 보낸것·확인불가 건을 보냈다: ${JSON.stringify(sent())}`);
  for (const [수업명, why] of [['노래교실', '보낸것'], ['체조교실', '확인불가']]) {
    const before = sent().length;
    const r = await call('/api/send', { 보낼것: [{ 회원번호: '90001', 문구: '가짜 안내 문구입니다', 수업명, 날짜: D0 }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(sent().length, before, `${why} 건을 직접 발송에서 다시 보냈다`);
    assert.equal(r.body.보낸수, 0); assert.equal(r.body.중복건너뜀, 1); assert.deepEqual(r.body.중복키, [`${D0}|${수업명}|90001`]);
    assert.equal(r.body.결과, '생략');
  }
  const st = JSON.parse(await readText(path.join(f.dir, '.동기화상태.json')));
  assert.ok(st.보낸것[`${D0}|노래교실|90001`] && st.확인불가[`${D0}|체조교실|90001`], '기억이 그대로 남는다');
  void p;
});
