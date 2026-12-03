// 차등 시험 — 같은 입력(가짜 기관 서버·명부·설정)으로 JS 동기화 프로그램과 Rust 실행 파일을 차례로 돌려
// 서버가 받은 요청 본문(send-auto·heartbeat 등), 자료 폴더의 파일(바이트), 기억 파일, 화면 API 응답을 비교한다.
//   node rust/crates/tc-sync/tests/harness/diff.mjs <rust 실행 파일> [시나리오이름]
// 시각(지금)에 따라 바뀌는 값은 <T> 로 바꿔 비교한다. 데이터는 전부 가짜(회원번호 9xxxx, 010-0000-xxxx).
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../../..');
const RUST_BIN = process.argv[2];
const ONLY = process.argv[3] || null;
const kst = (n = 0) => new Date(Date.now() + 9 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeServer(sc) {
  const log = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      log.push({ method: req.method, path: u.pathname, query: u.search, auth: req.headers.authorization, ctype: req.headers['content-type'] || '', body });
      const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(typeof obj === 'string' ? obj : JSON.stringify(obj)); };
      const p = u.pathname;
      if (p === '/api/export/attendance') {
        const pages = sc.attendancePages || [{ ok: true, rows: sc.attendance || [] }];
        const cursor = u.searchParams.get('cursor');
        const i = cursor ? Number(cursor) : 0;
        return send(200, pages[i] || { ok: true, rows: [] });
      }
      if (p === '/api/export/attendance-keys') return sc.keys ? send(sc.keys.status || 200, sc.keys.body) : send(404, { ok: false });
      if (p === '/api/export/interventions') return send(200, { ok: true, rows: sc.interventions || [] });
      if (p === '/api/export/sms-policy') return send(200, { ok: true, 정책: sc.policy || {} });
      if (p === '/api/export/connection') return send(200, { ok: true, slug: 'fake' });
      if (p === '/api/sync/heartbeat') return send(200, { ok: true });
      if (p === '/api/sms/send-auto') {
        const n = log.filter((x) => x.path === p).length - 1;
        const r = (sc.sendReplies || [])[n] || { ok: true, 보낸수: JSON.parse(body).messages.length, requestId: 'rq' + n };
        return send(r.__status || 200, r);
      }
      send(404, { ok: false, error: 'nope' });
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, log, port: srv.address().port })));
}

async function api(port, method, p, body, headers = {}) {
  const h = { 'content-type': 'application/json', ...headers };
  for (const k of Object.keys(h)) h[k] = String(h[k]).replace('<port>', port);
  const raw = typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined;
  const r = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...h } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, body: b, cors: res.headers['access-control-allow-origin'] || '', cc: res.headers['cache-control'] || '' }));
    });
    req.on('error', reject); if (raw) req.write(raw); req.end();
  });
  return { status: r.status, body: r.body.replace(/<pre>[^<]*<\/pre>/, (m) => m.startsWith('<pre>Cannot') || m.startsWith('<pre>Redirecting') ? m : '<pre>ERR</pre>') + ` [cors=${r.cors} cc=${r.cc}]` };
}

let portSeq = 18800 + Math.floor(Math.random() * 500);
async function runImpl(kind, sc) {
  const fake = await fakeServer(sc);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tc-diff-${kind}-`));
  const data = path.join(dir, '자료');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, '회원명부.csv'), sc.roster);
  if (sc.state) fs.writeFileSync(path.join(data, '.동기화상태.json'), JSON.stringify(sc.state(), null, 2));
  for (const [n, c] of Object.entries(sc.files || {})) fs.writeFileSync(path.join(data, n), c);
  const port = portSeq++;
  const conf = {
    기관: { 이름: '가짜기관', 서버: `http://127.0.0.1:${fake.port}`, 동기화키: 'tcsync_FAKEKEY123' },
    폴더: { 경로: data, 회원명부: '회원명부.csv' },
    문자: { 사용: true, 모의발송: false, 기본문구: '[{기관}] {이름} 님, 오늘 {수업} 못 오셨네요.', 발송금지시간: { 시작: 0, 끝: 0 }, 자동발송: { 사용: true, 지연분: 60, 하루최대: 50 }, ...(sc.sms || {}) },
    연결: { 토큰: 'tok' },
    화면: { 포트: port },
  };
  if (sc.conf) sc.conf(conf);
  const cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify(conf, null, 2));
  const cmd = kind === 'js' ? process.execPath : RUST_BIN;
  const args = kind === 'js' ? [path.join(ROOT, 'agent/src/index.mjs')] : [];
  const child = spawn(cmd, args, { env: { ...process.env, TC_CONFIG: cfg, TZ: 'Asia/Seoul' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => (out += c)); child.stderr.on('data', (c) => (out += c));
  // 첫 동기화(하트비트)를 기다린다
  for (let i = 0; i < 100 && !fake.log.some((x) => x.path === '/api/sync/heartbeat'); i++) await sleep(100);
  await sleep(200);
  const responses = [];
  for (const step of sc.steps || [['POST', '/api/auto-now', {}]]) responses.push([step[0], step[1], await api(port, ...step)]);
  child.kill();
  await new Promise((r) => child.on('exit', r));
  fake.srv.close();
  const files = {};
  for (const n of fs.readdirSync(data).sort()) files[n] = fs.readFileSync(path.join(data, n), 'utf8');
  files['config.json'] = fs.readFileSync(cfg, 'utf8');
  return { log: fake.log, files, responses, out, dir };
}

const norm = (s, dir = '') => String(s).split(dir || '\u0000').join('<dir>')
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|\+09:00)/g, '<T>')
  .replace(/\.손상-\d{4}-\d{2}-\d{2}T\d{9}Z/g, '.손상-<T>')
  .replace(/"토큰": "[^"]*"/g, '"토큰": "<tok>"')
  .replace(/"포트": \d+/g, '"포트": <port>')
  .replace(/"경로": "[^"]*"/g, '"경로": "<dir>"')
  .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<p>')
  .replace(/localhost:\d+/g, 'localhost:<p>')
  .replace(/"코드":"\d+\./g, '"코드":"<p>.');

const S = {};
var R = '﻿회원번호,이름,전화번호,수신거부\r\n90001,가짜일,010-0000-0001,\r\n90002,가짜이,010-0000-0002,예\r\n90003,가짜삼,,\r\n90004,가짜사,12345,\r\n90005,가짜오,010-0000-0005,\r\n90006,가짜육,010-0000-0006,\r\n0090007,가짜칠,010-0000-0007,\r\n';
const absent = (no, o = {}) => ({ 날짜: kst(0), 회차: 3, 수업명: '노래교실', 수업ID: 'c1', 회원번호: no, 상태: '결석', 결석계: '', 기록시각: ago(180), ...o });
S.basic = {
  roster: R,
  policy: { 자동발송: { 사용: true, 지연분: 60, 하루최대: 50 }, 발송금지시간: { 시작: 0, 끝: 0 }, 기본문구: '[{기관}] {이름} 님, {수업} 결석 안내입니다.' },
  attendance: [absent('90001'), absent('90002'), absent('90003'), absent('90004'), absent('90005', { 수업명: '서예, "붓글씨"', 수업ID: 'c2' }),
    absent('90006', { 기록시각: ago(10) }), absent('7'), absent('99999'), { ...absent('90001'), 상태: '출석', 날짜: kst(-1), 기록시각: ago(1500) },
    absent('90001', { 수업명: '요가', 수업ID: 'c3', 결석계: '병원' }), absent('90005', { 수업명: '노래교실' })],
  interventions: [{ 결석일: kst(0), 수업명: '노래교실', 수업ID: 'c1', 회원번호: '90005', 조치: '연락함', 기록시각: ago(30), 수정시각: ago(30), 개입ID: 11 }],
  steps: [['POST', '/api/auto-now', {}], ['POST', '/api/auto-now', {}], ['GET', '/api/state'], ['POST', '/api/send-free', { 회원번호들: ['90001', '90006'], 문구: '{이름}님 {기관} 휴강 안내' }],
    ['POST', '/api/memo', { 결석일: kst(0), 수업명: '노래교실', 회원번호: '90001', 이름: '가짜일', 메모: '통화함, "다음주" 옴' }], ['POST', '/api/settings', { 바꿀것: { '문자.자동발송.지연분': 30 } }],
    ['GET', '/api/connection'], ['POST', '/api/send', { 보낼것: [{ 회원번호: '90006', 문구: '직접 안내', 수업명: '노래교실', 날짜: kst(0) }] }]],
};
S.excluded = {
  roster: R,
  attendance: [absent('90001'), absent('90001', { 수업명: '요가', 수업ID: 'c3' }), absent('90005'), absent('90006')],
  sendReplies: [{ ok: true, 보낸수: 1, requestId: 'r1', 제외: [{ 회원번호: '90001', 수업ID: 'c3', 날짜: kst(0), 사유: '결석이 아닙니다', 코드: 'NOT_ABSENT' }, { 회원번호: '90005', 사유: '이미 자동 발송되었습니다' }, { 회원번호: '90006', 사유: '하루 상한', 코드: 'DAILY_CAP' }] }],
  steps: [['POST', '/api/auto-now', {}], ['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.unknown = {
  roster: R,
  attendance: [absent('90001'), absent('90005')],
  sendReplies: [{ ok: false, 발송확인불가: 2, error: 'SENS 시간 초과', requestId: 'r9' }],
  steps: [['POST', '/api/auto-now', {}], ['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.cap = {
  roster: R,
  sms: { 자동발송: { 사용: true, 지연분: 60, 하루최대: 2 } },
  attendance: [absent('90001'), absent('90005'), absent('90006'), absent('7')],
  state: () => ({ 보낸것: { [`${kst(0)}|요가|90001`]: new Date().toISOString() }, 점검일: {}, 자동대상: { [kst(-1)]: { [`${kst(-1)}|노래교실|90001`]: { 날짜: kst(-1), 수업명: '노래교실', 수업ID: 'c1', 회원번호: '90001', 이름: '가짜일', 상태: '대기', 사유: '', 코드: '', 갱신: new Date().toISOString() } } } }),
  steps: [['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.fail = {
  roster: R,
  attendance: [absent('90001')],
  sendReplies: [{ __status: 502, ok: false, error: 'bad gateway' }],
  steps: [['POST', '/api/auto-now', {}], ['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.mock = {
  roster: R,
  sms: { 모의발송: true },
  attendance: [absent('90001'), absent('90005')],
  steps: [['POST', '/api/auto-now', {}], ['POST', '/api/auto-now', {}], ['POST', '/api/send', { 보낼것: [{ 회원번호: '90001', 문구: '직접', 수업명: '노래교실', 날짜: kst(0) }] }], ['POST', '/api/send-reset', {}], ['GET', '/api/state']],
};
S.pastdel = {
  roster: R,
  files: { '출결_실명.csv': `﻿날짜,회차,수업명,회원번호,이름,상태,결석계,수업ID\r\n${kst(-3)},1,노래교실,90001,가짜일,출석,,c1\r\n${kst(-3)},1,노래교실,90005,가짜오,결석,,c1\r\n${kst(-2)},1,요가,90006,가짜육,출석,,c9\r\n2020-01-01,1,옛반,90001,가짜일,출석,,c1\r\n` },
  keys: { body: { ok: true, from: kst(-60), to: kst(0), truncated: false, classIds: ['c1', 'c9'], keys: [[kst(-3), 1, '90001', 'c1'], [kst(-2), 1, '90006', 'c9']] } },
  attendance: [absent('90001')],
  steps: [['GET', '/api/state'], ['POST', '/api/past-deletes/later', {}], ['POST', '/api/past-deletes/confirm', {}], ['POST', '/api/past-deletes/confirm', { 키들: [`c1\u001f${kst(-3)}\u001f90005`] }], ['GET', '/api/state']],
};
S.paged = {
  roster: R,
  attendancePages: [{ ok: true, rows: [absent('90001')], truncated: true, nextCursor: '1' }, { ok: true, rows: [absent('90005')], truncated: false }],
  steps: [['GET', '/api/state']],
};
S.corrupt = {
  roster: R,
  files: { '.동기화상태.json': '{"커서": ', '출결_실명.csv': '﻿날짜,회차\r\n"bad,1\r\n' },
  attendance: [absent('90001')],
  steps: [['GET', '/api/state']],
};

const kstHour = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hour12: false })) % 24;
S.quiet = {
  roster: R,
  policy: { 발송금지시간: { 시작: kstHour, 끝: (kstHour + 1) % 24 } },
  attendance: [absent('90001'), absent('90005', { 기록시각: ago(5) })],
  state: () => ({ 자동대상: { [kst(0)]: { [`${kst(0)}|노래교실|90005`]: { 날짜: kst(0), 수업명: '노래교실', 수업ID: 'c1', 회원번호: '90005', 이름: '가짜오', 상태: '대기', 사유: '', 코드: '', 갱신: new Date().toISOString() } } } }),
  steps: [['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.pcoff = {
  roster: R,
  attendance: [absent('90001', { 날짜: kst(-1), 기록시각: ago(1600) }), absent('90005', { 날짜: kst(-1), 수업ID: '', 기록시각: ago(1600) }), absent('90006', { 날짜: kst(-1), 기록시각: ago(1600) }), absent('90002', { 날짜: kst(-1), 기록시각: ago(1600) })],
  state: () => ({ 보낸것: { [`${kst(-1)}|노래교실|90006`]: new Date(Date.now() - 864e5).toISOString() } }),
  steps: [['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.ivcancel = {
  roster: R,
  attendance: [absent('90001'), absent('90005'), absent('90006')],
  interventions: [{ 결석일: kst(0), 수업명: '노래교실', 수업ID: 'c1', 회원번호: '90005', 조치: '연락함', 기록시각: ago(30), 수정시각: ago(20), 삭제: 'Y', 개입ID: 1 },
    { 결석일: kst(0), 수업명: '노래교실', 수업ID: 'c1', 회원번호: '90006', 조치: '보류', 기록시각: ago(40), 수정시각: ago(40), 개입ID: 2 },
    { 결석일: kst(0), 수업명: '노래교실', 수업ID: 'c1', 회원번호: '90006', 조치: '대면함', 기록시각: ago(10), 수정시각: ago(10), 개입ID: 3 },
    { 결석일: kst(-500), 수업명: '옛반', 수업ID: 'c0', 회원번호: '90006', 조치: '대면함', 기록시각: ago(10), 수정시각: ago(10), 개입ID: 4 }],
  steps: [['POST', '/api/auto-now', {}], ['GET', '/api/state']],
};
S.guards = {
  roster: R,
  attendance: [absent('90001')],
  sms: { 사용: false },
  steps: [['GET', '/api/state', null, { origin: 'https://evil.example' }], ['GET', '/api/state', null, { host: 'evil:<port>' }], ['POST', '/api/send', {}],
    ['POST', '/api/send', { 보낼것: [{ 회원번호: '90001', 문구: 'x' }] }], ['POST', '/api/send-free', { 회원번호들: ['90001'], 문구: '짧' }],
    ['POST', '/api/memo', { 메모: '' }], ['POST', '/api/memo', { 메모: 'x'.repeat(201), 회원번호: '1' }], ['POST', '/api/memo', { 메모: 'ok' }],
    ['POST', '/api/settings', { 바꿀것: { '문자.사용': 'yes' } }], ['POST', '/api/settings', { 바꿀것: { 'x.y': 1 } }], ['POST', '/api/auto-stop', {}], ['POST', '/api/auto-now', {}],
    ['POST', '/api/auto-stop', { 정지: false }], ['POST', '/api/auto-now', {}], ['GET', '/nope'], ['GET', '/'], ['GET', '/pc'],
    ['POST', '/api/past-deletes/confirm', { 키들: [] }], ['POST', '/api/connection', { 주소: 'http://x' }], ['POST', '/api/connection', { 주소: 'https://x.org/abc', 동기화키: 'nope' }],
    ['POST', '/api/connection', { 주소: 'https://x.org/abc', 동기화키: 'tcsync_k', 폴더: 'rel' }], ['POST', '/api/folder/pick', {}], ['POST', '/API/STATE/', {}], ['GET', '/api/state/']],
};
S.bridge = {
  roster: R,
  attendance: [absent('90001')],
  files: { '수업.csv': 'a,b\r\n1,2\r\n', '.오늘의연결-기관.json': '{"slug":"abc"}' },
  conf: (c) => { c.기관.주소 = 'https://org.example/abc'; c.연결.slug = 'abc'; },
  steps: [['GET', '/bridge/status?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['GET', '/bridge/status?slug=abc', null, { origin: 'https://evil.example', authorization: 'Bearer tok' }],
    ['GET', '/bridge/status?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer nope' }],
    ['GET', '/bridge/status?slug=zzz', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['OPTIONS', '/bridge/file/%EC%88%98%EC%97%85.csv', null, { origin: 'https://org.example' }],
    ['GET', '/bridge/file/%EC%88%98%EC%97%85.csv?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['GET', '/bridge/file/%ED%9A%8C%EC%9B%90%EB%AA%85%EB%B6%80.csv?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['GET', '/bridge/file/%EC%B6%9C%EA%B2%B0.csv?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['PUT', '/bridge/file/%EC%B6%9C%EA%B2%B0.csv?slug=abc', 'x,y\r\n', { origin: 'https://org.example', authorization: 'Bearer tok', 'content-type': 'application/octet-stream', 'x-tc-version': 'missing' }],
    ['PUT', '/bridge/file/%EC%B6%9C%EA%B2%B0.csv?slug=abc', 'z\r\n', { origin: 'https://org.example', authorization: 'Bearer tok', 'content-type': 'application/octet-stream', 'x-tc-version': 'missing' }],
    ['PUT', '/bridge/file/%EC%B6%9C%EA%B2%B0.csv?slug=abc', 'z\r\n', { origin: 'https://org.example', authorization: 'Bearer tok', 'content-type': 'text/plain', 'x-tc-version': 'missing' }],
    ['POST', '/bridge/sync?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['GET', '/bridge/nothing?slug=abc', null, { origin: 'https://org.example', authorization: 'Bearer tok' }],
    ['GET', '/api/connection']],
};

let fails = 0;
for (const [name, sc] of Object.entries(S)) {
  if (ONLY && name !== ONLY) continue;
  const a = await runImpl('js', sc);
  const b = await runImpl('rust', sc);
  const diffs = [];
  const la = a.log.map((x) => `${x.method} ${x.path}${x.query} ${x.ctype.split(';')[0]} ${norm(x.body, a.dir)}`);
  const lb = b.log.map((x) => `${x.method} ${x.path}${x.query} ${x.ctype.split(';')[0]} ${norm(x.body, b.dir)}`);
  if (JSON.stringify(la) !== JSON.stringify(lb)) diffs.push(['server-requests', la, lb]);
  // send-auto 본문은 바이트 그대로 비교(시각 없음)
  const sa = a.log.filter((x) => x.path === '/api/sms/send-auto').map((x) => x.body);
  const sb = b.log.filter((x) => x.path === '/api/sms/send-auto').map((x) => x.body);
  if (JSON.stringify(sa) !== JSON.stringify(sb)) diffs.push(['send-auto bytes', sa, sb]);
  const names = new Set([...Object.keys(a.files), ...Object.keys(b.files)].map((n) => n.replace(/-\d{4}-\d{2}-\d{2}T\d{9}Z$/, '-<T>')));
  const fa = Object.fromEntries(Object.entries(a.files).map(([k, v]) => [k.replace(/-\d{4}-\d{2}-\d{2}T\d{9}Z$/, '-<T>'), v]));
  const fb = Object.fromEntries(Object.entries(b.files).map(([k, v]) => [k.replace(/-\d{4}-\d{2}-\d{2}T\d{9}Z$/, '-<T>'), v]));
  for (const n of names) if (norm(fa[n], a.dir) !== norm(fb[n], b.dir)) diffs.push(['file ' + n, fa[n], fb[n]]);
  for (let i = 0; i < a.responses.length; i++) {
    const [m, p, ra] = a.responses[i], rb = b.responses[i][2];
    if (ra.status !== rb.status || norm(ra.body, a.dir) !== norm(rb.body, b.dir)) diffs.push([`api ${m} ${p} #${i}`, ra.status + ' ' + norm(ra.body, a.dir), rb.status + ' ' + norm(rb.body, b.dir)]);
  }
  const oa = norm(a.out, a.dir).replace(/\d{4}\. \d{1,2}\. \d{1,2}\. 오[전후] \d{1,2}:\d{2}:\d{2}/g, '<시각>').split('\n').sort().join('\n');
  const ob = norm(b.out, b.dir).replace(/\d{4}\. \d{1,2}\. \d{1,2}\. 오[전후] \d{1,2}:\d{2}:\d{2}/g, '<시각>').split('\n').sort().join('\n');
  if (oa !== ob) diffs.push(['console', oa, ob]);
  if (diffs.length) {
    fails++;
    console.log(`✗ ${name}: ${diffs.length} 차이`);
    for (const [what, x, y] of diffs) console.log(`  ── ${what}\n   JS  : ${JSON.stringify(x)}\n   Rust: ${JSON.stringify(y)}`);
    if (process.env.SHOW_OUT) console.log('JS out:\n' + a.out + '\nRust out:\n' + b.out);
  } else console.log(`✓ ${name} (요청 ${a.log.length}건 · send-auto ${sa.length}건 · 파일 ${names.size}개 · API ${a.responses.length}개 동일)`);
}
process.exit(fails ? 1 : 0);
