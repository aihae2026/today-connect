// PC 원본 모드 자동 결석 문자 — 실행 파일 적합성(JS: TC_IMPL=js / Rust: TC_BIN_SYNC). agent/test/pc-auto-sms.test.mjs 의 끝-끝을 프로세스로.
//   실제 Worker(backend-base/worker/test/pcsync-helpers.mjs, D1 스텁)를 이 프로세스 안 http 로 띄우고, SENS 는 가짜(fetch 가로채기).
//   서버 모드 기관 → 이행 CLI --commit → 구현 실행(점검주기 2초) → 웹 오늘 결석 → 자동문자 → sms_log·하트비트 → 재발송 없음.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { IMPL, SKIP, ROOT, launch, until, freePort, sleep } from './pc-lib.mjs';

const H = await import(ROOT + '/backend-base/worker/test/pcsync-helpers.mjs');
const { saveSmsConf } = await import(ROOT + '/backend-base/worker/src/control.js');
const { sealSecret } = await import(ROOT + '/backend-base/worker/src/secretbox.js');
const { runCli, tmpRoot } = await import(ROOT + '/agent/test/e2e/lib.mjs');
const E = await import(ROOT + '/agent/src/pc/excel/index.mjs');
const TODAY = H.TODAY;

const sens = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url?.url || url);
  if (u.startsWith('https://sens.apigw.ntruss.com/')) { sens.push(...(JSON.parse(init?.body || '{}').messages || [])); return new Response(JSON.stringify({ requestId: 'fake', statusCode: '202', statusName: 'success' }), { status: 202 }); }
  if (/^https?:\/\/(127\.0\.0\.1|localhost|worker\.local)[:/]/.test(u)) return origFetch(url, init);
  throw new Error('예상 밖 외부 호출: ' + u);
};

test('PC 원본 자동문자 — 프로세스 끝-끝(발송·sms_log·하트비트·재발송 없음·개입/수신거부 제외)', { skip: SKIP, timeout: 120e3 }, async t => {
  const S = await H.setup();
  S.env.SENS_KEK = 'dGVzdC1rZWstMzJieXRlcy0wMTIzNDU2Nzg5YWJjZGU';
  const reqs = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    if (req.url.startsWith('/api/sms/send-auto')) reqs.push(JSON.parse(body).messages.map(m => m.회원번호));
    const headers = {}; for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : v;
    const r = await S.app.fetch(new Request('http://worker.local' + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), S.env);
    res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v)); res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = S.insts.sample.id;
  const seal = async (p, f) => (await sealSecret(S.env, p, id, f)).sealed;
  await saveSmsConf(S.env, id, { serviceId: 'ncp:sms:kr:000000001:fake', accessKeySealed: await seal('A', 'access_key'), secretKeySealed: await seal('S', 'secret_key'), fromNumber: '0212345678', updatedBy: 'adm@sample-test.or.kr' });
  const NOS = ['M001', 'M002', 'M003'];
  await S.seed('sample', { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00' }], members: NOS.map((no, i) => ({ no, name: ['가나다', '라마바', '사아자'][i] })), enrollments: NOS.map(no => ({ classId: 'c1', no })) });
  const y = TODAY.slice(0, 4);
  await S.call('PUT', '/api/terms', { auth: 'adm:sample', body: { terms: [{ id: 't1', name: '학기', start: `${y}-01-01`, end: `${y}-12-31`, breaks: [] }] } });
  await S.call('PUT', '/api/sms/policy', { auth: 'adm:sample', body: { auto_on: true, delay_min: 60, daily_max: 50, quiet_from: 0, quiet_to: 0 } });

  const root = await tmpRoot('autosms-conf'); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const conf = { mode: 'pc', institution: 'sample', institutionName: '가상기관', db: path.join(root, '원본', 'sample.sqlite'), server: base, syncKey: S.insts.sample.key,
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort(),
    문자: { 사용: true, 모의발송: false, 자동발송: { 점검주기: '*/2 * * * * *' } } };
  const file = path.join(root, 'config.json'); await fs.writeFile(file, JSON.stringify(conf));
  const code = (await S.call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const com = await runCli(['--config', file, '--from-server', '--approval-code', code, '--commit']);
  assert.equal(com.code, 0, com.err.slice(-400));
  { const db = new DatabaseSync(conf.db); const up = db.prepare('UPDATE members SET phone=?, opt_out=? WHERE member_no=?');
    up.run('01000000001', 0, 'M001'); up.run('01000000002', 0, 'M002'); up.run('01000000003', 1, 'M003'); db.close(); }

  const p = await launch(t, { root, file, conf, home: path.join(root, 'home') });
  const r = await S.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: E.roundNoOfDate(TODAY), sessionDate: TODAY, rows: NOS.map(memberNo => ({ memberNo, status: '결석' })) } });
  assert.equal(r.status, 200);
  await S.call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M002', sessionDate: TODAY, action: '유선연락' } });
  const ro = new DatabaseSync(conf.db, { readOnly: true });
  t.after(() => ro.close());
  assert.ok(await until(() => ro.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date=? AND status='결석'").get(TODAY).n === 3 && ro.prepare('SELECT COUNT(*) n FROM interventions').get().n >= 1, { timeout: 15000, what: 'PC 반영' }));
  /* 아직 지연분(60) 전 — 보내지 않는다 */
  await sleep(4500);
  assert.equal(sens.length, 0, '지연분 전에는 보내지 않는다');
  const ago = new Date(Date.now() - 180 * 60e3).toISOString();
  S.insts.sample.db._raw.prepare('UPDATE attendance SET recorded_at=? WHERE session_date=?').run(ago, TODAY);
  { const db = new DatabaseSync(conf.db); db.exec('PRAGMA busy_timeout=5000'); db.prepare('UPDATE attendance SET recorded_at=? WHERE session_date=?').run(ago, TODAY); db.close(); }
  assert.ok(await until(() => sens.length >= 1, { timeout: 15000, what: 'SENS 발송' }));
  assert.ok(await until(() => ro.prepare('SELECT 1 FROM sms_log WHERE key=?').get(`${TODAY}|가상요가A|M001`), { timeout: 8000, what: 'sms_log' }));
  await sleep(5000);   /* 두어 주기 더 */
  assert.deepEqual(sens.map(m => m.to), ['01000000001'], '한 번만 · M002(개입)·M003(수신거부) 제외');
  assert.deepEqual(reqs.flat(), ['M001'], 'send-auto 요청도 M001 한 번');
  const au = S.insts.sample.db._raw.prepare('SELECT auto_on, sent_today FROM auto_status WHERE id=1').get();
  assert.ok(au && au.auto_on === 1 && au.sent_today === 1, '하트비트 ' + JSON.stringify(au));
  assert.match(sens[0].content, /^가나다 님, 오늘 가상요가A 수업에/);
  p.child.kill('SIGTERM'); await p.exit;
  void IMPL;
});
