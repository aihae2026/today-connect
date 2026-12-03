// PC 원본 모드 자동 결석 문자 끝-끝 (2026-11-02 w16-pcsms).
//   실제 Worker(Hono app + D1 스텁, backend-base/worker/test/pcsync-helpers.mjs)를 http 로 띄우고
//   서버 모드 기관 → 이행 CLI --commit → PC 원본 앱 → 웹에서 오늘 결석 입력 → 자동문자 한 주기 → 서버 send-auto → (가짜 SENS) → PC sms_log → 하트비트.
//   SENS 는 Node fetch 가로채기(가짜) — 실제 문자는 나가지 않는다. 이름·번호는 전부 가짜(존재하지 않는 대역).
//   서버 판 선택: TC_E2E_BACKEND=<backend-base 폴더>(기본 이 저장소의 backend-base).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import { ROOT, runCli, tmpRoot, until, freePort, TODAY } from './e2e/lib.mjs';

const BACKEND = process.env.TC_E2E_BACKEND || ROOT + '/backend-base';
const H = await import(BACKEND + '/worker/test/pcsync-helpers.mjs');
const { saveSmsConf } = await import(BACKEND + '/worker/src/control.js');
const { sealSecret } = await import(BACKEND + '/worker/src/secretbox.js');
const { startPcApp } = await import(ROOT + '/agent/src/pc/app/index.mjs');
const E = await import(ROOT + '/agent/src/pc/excel/index.mjs');
const R = d => E.roundNoOfDate(d);
const quiet = { log() {}, warn() {}, error() {} };
const SYNC = { longPollSeconds: 1, minPollGapMs: 50, minBackoffMs: 100, maxBackoffMs: 500, autoRetentionCheck: false, operatingHours: [0, 24], log: quiet };
const kstHour = () => Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Seoul', hour: '2-digit', hour12: false })) % 24;

/* 가짜 SENS — sens.apigw.ntruss.com 만 가로챈다. 그 밖의 바깥 주소는 시험 실패. */
const sens = { calls: [] };
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url?.url || url);
  if (u.startsWith('https://sens.apigw.ntruss.com/')) {
    const body = JSON.parse(init?.body || '{}');
    sens.calls.push(body.messages || []);
    return new Response(JSON.stringify({ requestId: 'fake-' + sens.calls.length, statusCode: '202', statusName: 'success' }), { status: 202, headers: { 'content-type': 'application/json' } });
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost|worker\.local)[:/]/.test(u)) return origFetch(url, init);
  throw new Error('시험 중 예상 밖 외부 호출: ' + u);
};

async function startWorker() {
  const S = await H.setup();
  S.env.SENS_KEK = 'dGVzdC1rZWstMzJieXRlcy0wMTIzNDU2Nzg5YWJjZGU';
  const log = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    log.push({ m: req.method, p: req.url.split('?')[0], 회원: req.url.startsWith('/api/sms/send-auto') ? JSON.parse(body).messages.map(x => x.회원번호) : null });
    const headers = {}; for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : v;
    try {
      const r = await S.app.fetch(new Request('http://worker.local' + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), S.env);
      res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v)); res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message })); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { ...S, log, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

const PHONES = { M001: '01000000001', M002: '01000000002', M003: '01000000003', M004: '0200000004', M005: '01000000005' };

async function boot(문자) {
  const W = await startWorker();
  const { call, seed, insts } = W;
  const id = insts.sample.id;
  const seal = async (p, f) => (await sealSecret(W.env, p, id, f)).sealed;
  await saveSmsConf(W.env, id, { serviceId: 'ncp:sms:kr:000000001:fake', accessKeySealed: await seal('ACCESS-FAKE', 'access_key'), secretKeySealed: await seal('SECRET-FAKE', 'secret_key'), fromNumber: '0212345678', updatedBy: 'adm@sample-test.or.kr' });
  await seed('sample', {
    classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00' }],
    members: ['M001', 'M002', 'M003', 'M004', 'M005'].map((no, i) => ({ no, name: ['가나다', '라마바', '사아자', '차카타', '파하가'][i] })),
    enrollments: ['M001', 'M002', 'M003', 'M004', 'M005'].map(no => ({ classId: 'c1', no })),
  });
  const year = TODAY.slice(0, 4);
  await call('PUT', '/api/terms', { auth: 'adm:sample', body: { terms: [{ id: 't1', name: '학기', start: `${year}-01-01`, end: `${year}-12-31`, breaks: [] }] } });
  const root = await tmpRoot('autosms');
  const conf = { mode: 'pc', institution: 'sample', institutionName: '가상기관', db: path.join(root, '원본', 'sample.sqlite'), server: W.base, syncKey: insts.sample.key,
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort(), ...(문자 ? { 문자 } : {}) };
  const cfgFile = path.join(root, 'pc-settings.json'); await fs.writeFile(cfgFile, JSON.stringify(conf, null, 2));
  const code = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const com = await runCli(['--config', cfgFile, '--from-server', '--approval-code', code, '--commit']);
  if (com.code !== 0) throw new Error('migrate ' + com.err.slice(-500));
  const app = await startPcApp({ configFile: cfgFile, log: quiet, syncOptions: SYNC, analysisSchedule: { enabled: false }, autoSms: { enabled: false }, listen: false });
  await until(() => app.sync.status().lastPollAt);
  /* 전화·수신거부는 PC 원본에만 있다(서버 무보관) — 담당자가 엑셀·명부로 넣은 상태를 흉내. */
  await app.withLock(() => { for (const [no, p] of Object.entries(PHONES)) app.store._run('UPDATE members SET phone=?, opt_out=? WHERE member_no=?', p, no === 'M003' ? 1 : 0, no); });
  const policy = body => call('PUT', '/api/sms/policy', { auth: 'adm:sample', body: { quiet_from: 0, quiet_to: 0, ...body } });
  const raw = insts.sample.db._raw;
  const ctx = { W, app, conf, cfgFile, root, policy, raw, sendAutoCalls: () => W.log.filter(x => x.p === '/api/sms/send-auto').length,
    requested: () => W.log.filter(x => x.p === '/api/sms/send-auto').flatMap(x => x.회원),
    close: async () => { await app.stop().catch(() => {}); await W.close(); await fs.rm(root, { recursive: true, force: true }); } };
  return ctx;
}

/** 웹에서 오늘 결석 저장 + PC 반영 대기 + 기록 시각을 3시간 전으로(지연분 경과 흉내 — 서버 D1·PC 원본 둘 다). */
async function 오늘결석(c, rows, ivFor = []) {
  const r = await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  for (const no of ivFor) {
    const v = await c.W.call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: no, sessionDate: TODAY, action: '유선연락' } });
    assert.ok(v.status === 200 || v.status === 201, JSON.stringify(v.json));
  }
  assert.ok(await until(() => c.app.store._one("SELECT COUNT(*) n FROM attendance WHERE session_date=? AND status='결석'", TODAY).n === rows.filter(x => x.status === '결석').length
    && c.app.store._one('SELECT COUNT(*) n FROM interventions WHERE session_date=?', TODAY).n >= ivFor.length, { timeout: 8000 }), 'PC 반영');
  const ago = new Date(Date.now() - 180 * 60e3).toISOString();
  c.raw.prepare('UPDATE attendance SET recorded_at=? WHERE session_date=?').run(ago, TODAY);
  await c.app.withLock(() => c.app.store._run('UPDATE attendance SET recorded_at=? WHERE session_date=?', ago, TODAY));
}

test('PC 원본 자동문자 — 이행 → 오늘 결석 → 한 주기 발송 → sms_log·하트비트 → 재실행 재발송 없음', { timeout: 120e3 }, async () => {
  const c = await boot({ 사용: true, 모의발송: false });
  try {
    assert.equal(c.W.getMode('sample').data_mode, 'pc');
    assert.equal((await c.policy({ auto_on: true, delay_min: 60, daily_max: 50 })).status, 200);
    await 오늘결석(c, ['M001', 'M002', 'M003', 'M004', 'M005'].map(no => ({ memberNo: no, status: no === 'M005' ? '출석' : '결석' })), ['M002']);
    assert.equal(c.W.count('sample', 'absence_interventions'), 0, '서버에 개입 무보관');

    sens.calls.length = 0;
    const r1 = await c.app.autoSms.run();
    const sent = sens.calls.flat();
    /* M001 만: M002 개입(PC interventions) · M003 수신거부 · M004 집전화(서버가 BAD_PHONE 으로 뺌 — 1차 패치 서버) · M005 출석 */
    /* 운영판 서버(29007c1, 1차 패치 전)는 번호 형식을 보지 않는다 — 집전화도 SENS 로 넘긴다(서버 모드 PC 와 같은 동작). */
    const 일차패치 = (await fs.stat(BACKEND + '/worker/src/sms-auto-rules.js').catch(() => null)) !== null;
    assert.deepEqual(sent.map(m => m.to), 일차패치 ? [PHONES.M001] : [PHONES.M001, PHONES.M004], JSON.stringify(r1));
    assert.match(sent[0].content, /^가나다 님, 오늘 가상요가A 수업에/);
    assert.equal(r1.돌았나, true);
    assert.ok(!(r1.서버제외 || []).some(x => x.회원번호 === 'M002'), 'M002 는 PC 가 먼저 뺀다(서버 iv 검사는 PC 모드에서 거짓)');
    const key = `${TODAY}|가상요가A|M001`;
    assert.ok(c.app.store.smsLogGet(key)?.sent_at, 'PC sms_log 에 보낸 기록');
    assert.equal(c.app.store.smsLogGet(`${TODAY}|가상요가A|M002`), null);
    const asl = c.raw.prepare('SELECT member_no FROM auto_sent_log').all().map(x => x.member_no);
    assert.ok(asl.includes('M001') && !asl.includes('M002'), JSON.stringify(asl));
    const au = c.raw.prepare('SELECT * FROM auto_status WHERE id=1').get();
    assert.ok(au && au.auto_on === 1 && au.sent_today === sent.length, '하트비트 → auto_status ' + JSON.stringify(au));
    const pol = await c.W.call('GET', '/api/sms/policy', { auth: 'adm:sample' });
    assert.equal(pol.json?.auto?.sent_today, sent.length, '웹 자동 발송 장치 카드');

    /* 같은 주기 재실행 — M001 을 다시 요청하지 않는다(PC 가 sms_log 로 막는다). M004(집전화)는 서버 모드와 같이 매 주기 서버가 뺀다(문자는 안 나감). */
    const m001 = () => c.requested().filter(x => x === 'M001').length;
    sens.calls.length = 0;
    await c.app.autoSms.run();
    assert.equal(sens.calls.length, 0); assert.equal(m001(), 1, '재실행 시 M001 재요청 없음');
    /* 기억 파일을 지워도 sms_log(원본)가 막는다 */
    await fs.rm(path.join(c.app.autoSms.conf.폴더.경로, '.동기화상태.json'), { force: true });
    await c.app.autoSms.run();
    assert.equal(sens.calls.length, 0); assert.equal(m001(), 1, '기억 파일 없어도 M001 재요청 없음');
    const n0 = c.sendAutoCalls();

    /* 발송금지시간 — 서버 규칙으로 지금 시각을 금지로 → 서버를 부르지 않는다 */
    const h = kstHour();
    await c.policy({ quiet_from: h, quiet_to: (h + 1) % 24 });
    await 오늘결석(c, [{ memberNo: 'M005', status: '결석' }, { memberNo: 'M001', status: '결석' }, { memberNo: 'M002', status: '결석' }, { memberNo: 'M003', status: '결석' }, { memberNo: 'M004', status: '결석' }]);
    const r3 = await c.app.autoSms.run();
    assert.equal(r3.이유, '지금은 발송금지시간입니다');
    assert.equal(c.sendAutoCalls(), n0, '금지시간에 send-auto 요청 없음');
    /* 금지시간이 풀리면 새 결석(M005)만 */
    await c.policy({ quiet_from: 0, quiet_to: 0 });
    await c.app.autoSms.run();
    assert.deepEqual(sens.calls.flat().map(m => m.to), [PHONES.M005]);
  } finally { await c.close(); }
});

test('PC 원본 자동문자 — 설치 직후(문자 칸 없음)는 보내지 않는다 · 모의발송은 서버를 부르지 않는다', { timeout: 120e3 }, async () => {
  const c = await boot(null);
  try {
    await c.policy({ auto_on: true, delay_min: 60, daily_max: 50 });
    await 오늘결석(c, [{ memberNo: 'M001', status: '결석' }]);
    const r = await c.app.autoSms.run();
    assert.equal(r.이유, '문자 기능이 꺼져 있습니다');
    assert.equal(c.sendAutoCalls(), 0);
    /* 문자.사용만 켜면 모의발송이 기본 — sms_log 에 '모의' 로 남고 서버 발송은 없다 */
    c.app.autoSms.conf.문자.사용 = true;
    const r2 = await c.app.autoSms.run();
    assert.equal(r2.결과, '모의');
    assert.equal(c.sendAutoCalls(), 0);
    assert.ok(c.app.store.smsLogGet(`모의|${TODAY}|가상요가A|M001`)?.sent_at);
  } finally { await c.close(); }
});
