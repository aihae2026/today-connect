// 종단 시험 — **실제 Worker app**(backend-base/worker/src/index.js · D1 스텁 node:sqlite)을 node:http 로 띄우고 **실제 PC 앱**
// (startPcApp · 이행 CLI)을 붙인다. 2026-10-14 종단 검수(verifier-3)가 찾은 데이터 손실 결함이 다시 생기면 여기서 잡힌다:
//   · 엑셀 출결 수정이 서버에 BAD_ROUND 로 거절(roundNo 누락)        → 3
//   · 오프라인 복구·push 직전 웹 저장 때 C1 역전(PC 원본이 자기 수정을 잃음) → 4·4b·4d
//   · 새 참여자(tmp-) 가 서버에 안 가거나 PC 에 tmp 가 남음              → 3b
//   · 거절된 PC 수정이 있는 수업을 이관이 덮고 서버도 삭제               → 5b
//   · done 처리 중 들어온 웹 개입이 사라짐                               → done 경합
// 이름은 전부 가짜. 서버 장애는 hook(down/before)으로 흉내 낸다. 실서버·실 D1 에는 붙지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

globalThis.__TC_PC_POLL_MS__ = 30;
globalThis.__TC_PC_QUERY_WAIT_MS__ = 3000;
globalThis.__TC_PC_QUERY_TICK_MS__ = 20;

const AGENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(AGENT, '..');
const H = await import(path.join(ROOT, 'backend-base/worker/test/pcsync-helpers.mjs'));
const { startPcApp } = await import(path.join(AGENT, 'src/pc/app/index.mjs'));
const { openStore } = await import(path.join(AGENT, 'src/pc/store/index.mjs'));
const { handoverDigest } = await import(path.join(AGENT, 'src/pc/sync/apply.mjs'));
const { classSnapshot } = await import(path.join(ROOT, 'backend-base/worker/src/pc-queries.js'));
const { dbFor } = await import(path.join(ROOT, 'backend-base/worker/src/db.js'));
const E = await import(path.join(AGENT, 'src/pc/excel/index.mjs'));
const X = E.loadXlsx();
const { kst, TODAY } = H;
const PAST = kst(-7), PAST2 = kst(-14);
const quiet = { log() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeout = 10000) { const end = Date.now() + timeout; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(40); } }
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }
const SYNC_OPTS = { longPollSeconds: 2, minPollGapMs: 100, minBackoffMs: 200, maxBackoffMs: 1000, autoRetentionCheck: false, operatingHours: [0, 24], log: quiet };

/** 실제 Worker 를 http 로. hook.down=true 면 503(장애), hook.before(req,url,body) 가 값을 주면 그 응답. */
async function startWorker() {
  const S = await H.setup();
  const hook = { down: false, before: null };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const url = 'http://worker.local' + req.url;
    const send = (status, j) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(j)); };
    if (hook.down) return send(503, { ok: false, error: 'down', code: 'DOWN' });
    if (hook.before) { const r = await hook.before(req, url, body); if (r) return send(r.status, r.body); }
    const headers = {}; for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : v;
    try {
      const r = await S.app.fetch(new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), S.env);
      res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { send(500, { ok: false, error: e.message }); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { ...S, hook, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}
function runCli(args) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [path.join(AGENT, 'scripts/migrate-to-pc-original.mjs'), ...args], { cwd: AGENT, env: { ...process.env } });
    let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120e3);
    p.on('close', code => { clearTimeout(timer); let json = null; try { json = JSON.parse(out); } catch { /* */ } resolve({ code, out, err, json }); });
  });
}
async function setupPc(W, root, extraSeed = null) {
  const conf = { mode: 'pc', institution: 'sample', institutionName: '가상기관', db: path.join(root, '원본', 'sample.sqlite'), server: W.base, syncKey: W.insts.sample.key,
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort() };
  const cfgFile = path.join(root, 'pc-settings.json');
  await fs.writeFile(cfgFile, JSON.stringify(conf, null, 2));
  return { conf, cfgFile };
}

test('종단: 이행 → 웹↔PC → 엑셀(roundNo·새 참여자) → C1(막힘·받기 전·오프라인) → 이관(정상·PC 미확정 가드)', { timeout: 240e3 }, async t => {
  const W = await startWorker();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pc-e2e-'));
  let app = null;
  t.after(async () => { await app?.stop().catch(() => {}); await W.close(); await fs.rm(root, { recursive: true, force: true }); });
  const { call, seed, insts, getMode, count } = W;
  const raw = insts.sample.db._raw;
  const srvAtt = (cid, no, d) => { const r = raw.prepare('SELECT a.status, a.round_no, a.recorded_by FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id=? AND e.member_no=? AND a.session_date=?').get(cid, no, d); return r ? { ...r } : null; };
  const pcAtt = (cid, no, d) => app.store.getAttendance(cid, no, d);
  const hashSame = async cid => { const srv = await classSnapshot(W.env, dbFor(W.env, { instId: insts.sample.id, slug: 'sample' }).db, insts.sample.id, cid); const pc = handoverDigest(app.store, cid); return { same: srv.hash === pc.hash, srv: srv.counts, pc: pc.counts }; };

  await seed('sample', {
    classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00' }, { id: 'c2', name: '가상노래B', day: '수', time: '14:00' }, { id: 'c3', name: '가상종료C', day: '수', time: '16:00' }],
    members: [{ no: 'M001', name: '가나다' }, { no: 'M002', name: '라마바' }, { no: 'M003', name: '사아자' }, { no: 'M004', name: '차카타' }],
    enrollments: [{ classId: 'c1', no: 'M001' }, { classId: 'c1', no: 'M002' }, { classId: 'c2', no: 'M003' }, { classId: 'c3', no: 'M004' }],
  });
  assert.equal((await call('PUT', '/api/terms', { auth: 'adm:sample', body: { terms: [{ id: 't1', name: '2026 가을', start: '2026-09-01', end: '2026-12-31', breaks: [] }] } })).status, 200);
  const ROUND = d => E.roundNoOfDate(d);
  for (const [cid, d, rows] of [['c1', PAST2, [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '출석' }]], ['c1', PAST, [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }]], ['c2', PAST, [{ memberNo: 'M003', status: '출석' }]], ['c2', PAST2, [{ memberNo: 'M003', status: '출석' }]], ['c3', PAST, [{ memberNo: 'M004', status: '출석' }]]]) {
    assert.equal((await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: cid, roundNo: ROUND(d), sessionDate: d, rows } })).status, 200);
  }
  assert.equal((await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M002', sessionDate: PAST, action: '유선연락' } })).json?.ok, true);
  const { conf, cfgFile } = await setupPc(W, root);

  /* ── 1. 이행 ── */
  const code = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const dry = await runCli(['--config', cfgFile, '--from-server', '--approval-code', code]);
  assert.equal(dry.code, 0, dry.err + dry.out); assert.ok(!existsSync(conf.db), '드라이런은 원본을 만들지 않는다');
  const com = await runCli(['--config', cfgFile, '--from-server', '--approval-code', code, '--commit']);
  assert.equal(com.code, 0, com.err + JSON.stringify(com.json?.error)); assert.equal(getMode('sample').data_mode, 'pc'); assert.equal(count('sample', 'absence_interventions'), 0);
  assert.ok(!/가나다|라마바|사아자|차카타/.test(dry.out + dry.err + com.out + com.err) && !(com.out + com.err).includes(code), '출력에 실명·승인 코드 없음');
  app = await startPcApp({ configFile: cfgFile, log: quiet, syncOptions: SYNC_OPTS, analysisSchedule: { enabled: false } });
  assert.equal(app.mode, 'ready');
  await until(() => app.sync.status().lastPollAt);
  const local = async (p, body) => { const r = await fetch(`http://127.0.0.1:${conf.port}${p}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-tc-local-key': app.auth.key, ...(body === undefined ? {} : { origin: `http://127.0.0.1:${conf.port}` }) }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };
  const readXlsx = async () => X.xlsxParse(await fs.readFile(path.join(conf.excelDirectory, E.FILES.xlsx)));
  const editWorkbook = async edit => {
    const sheets = await readXlsx(); const { SH } = X;
    const rows = { cls: sheets.get(SH.cls).map(r => r.slice()), mem: sheets.get(SH.mem).map(r => r.slice()), att: sheets.get(SH.att).map(r => r.slice()) };
    edit(rows);
    const out = [{ name: SH.cls, rows: rows.cls }, { name: SH.mem, rows: rows.mem }, { name: SH.att, rows: rows.att }];
    for (const [name, r] of sheets) if (name.startsWith(X.BACKUP_PREFIX)) out.push({ name, rows: r });
    await fs.writeFile(path.join(conf.excelDirectory, E.FILES.xlsx), Buffer.from(await X.xlsxBlob(out, new Date()).arrayBuffer()));
  };
  const attRow = (rows, cid, no, d) => rows.att.find(x => String(x[0]).startsWith(d) && x[2] === cid && x[4] === no);
  const excel = async edit => { await local('/api/folder-sync', { scope: 'term' }); await editWorkbook(edit); const p = await local('/api/folder-sync', { scope: 'term' }); assert.ok(app.pending.plan, '계획: ' + JSON.stringify(p.json)); const r = await local('/api/folder-sync/apply', { planId: app.pending.plan.planId }); assert.equal(r.status, 200, JSON.stringify(r.json)); };
  const pushed = () => until(() => app.sync.status().outboxPending === 0, 8000);

  /* ── 2. 웹 → PC ── */
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: ROUND(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }] } });
  await call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:30', place: '2층', cap: 15 }] } });
  assert.ok(await until(() => pcAtt('c1', 'M002', TODAY)?.status === '결석' && app.store.getClass('c1')?.time === '10:30'), '웹 저장이 PC 에');
  assert.ok(await until(() => W.state('sample').last_ack_seq >= W.state('sample').head_seq), 'ack');
  for (const cid of ['c1', 'c2', 'c3']) assert.ok((await hashSame(cid)).same, `해시 ${cid}`);

  /* ── 3. 엑셀 출결·이름 → 서버 (roundNo·recordedAt 맞춤·거짓 충돌 없음) ── */
  await excel(rows => { const a = attRow(rows, 'c1', 'M001', PAST); a[6] = '공결'; const m = rows.mem.find(x => x[0] === 'M003'); m[1] = '사아자수정'; });
  await pushed();
  assert.deepEqual(srvAtt('c1', 'M001', PAST), { status: '공결', round_no: ROUND(PAST), recorded_by: 'pc:excel' }, '★ 서버 반영(BAD_ROUND 아님)');
  assert.equal(app.store.listConflicts({ limit: 50 }).length, 0, '거절·거짓 C1 통지 없음');
  await app.syncNow();
  for (const cid of ['c1', 'c2']) { const h = await hashSame(cid); assert.ok(h.same, `PC 변경 뒤 해시 ${cid} ${JSON.stringify(h)}`); }

  /* ── 3b. 엑셀 새 참여자(번호 없음)·새 수업 ── */
  await excel(rows => { rows.mem.push(['', '하가나', 'c1', '가상요가A']); rows.cls.push(['', '가상미술D', '목', '09:00-10:00', '1층', '', '', 8]); });
  await pushed();
  assert.equal(app.store.listConflicts({ limit: 50 }).filter(c => c.field === 'push.rejected').length, 0, '거절 없음');
  const nm = raw.prepare("SELECT member_no FROM enrollments WHERE class_id='c1' AND member_no NOT IN ('M001','M002')").all();
  assert.equal(nm.length, 1, '서버 c1 명단에 새 참여자'); assert.ok(!nm[0].member_no.startsWith('tmp-'));
  const pcNew = app.store._all("SELECT member_no FROM members WHERE name='하가나'");
  assert.deepEqual(pcNew.map(r => r.member_no), [nm[0].member_no], '★ PC 임시 번호 → 서버 번호(남은 tmp 없음)');
  assert.ok(raw.prepare("SELECT 1 FROM classes WHERE name='가상미술D'").get(), '새 수업 서버 반영');
  await app.syncNow();
  assert.ok((await hashSame('c1')).same, '새 참여자 뒤 c1 해시');

  /* ── 4. C1: push 가 막힌 동안 웹이 같은 칸 ── */
  W.hook.before = req => (req.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: 'push 막음', code: 'TEST_BLOCK' } } : null);
  await excel(rows => { attRow(rows, 'c1', 'M002', PAST)[6] = '출석'; });
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: ROUND(PAST), sessionDate: PAST, rows: [{ memberNo: 'M002', status: '공결' }] } });
  await sleep(800); W.hook.before = null;
  await pushed(); await app.syncNow();
  assert.equal(pcAtt('c1', 'M002', PAST).status, '출석'); assert.equal(srvAtt('c1', 'M002', PAST).status, '출석', 'C1: PC 값이 이기고 서버도 같은 값');
  const cf4 = app.store.listConflicts({ limit: 50 }).filter(c => c.key === `c1|M002|${PAST}` && c.field === 'status');
  assert.equal(cf4.length, 1, '충돌 한 건(중복 없음)'); assert.equal(cf4[0].web_value, '공결');

  /* ── 4b. 루프가 멈춘 사이 웹 저장 → PC 수정 → 재개(동봉 inbox 경로) ── */
  await app.sync.stop();
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: ROUND(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M002', status: '공결' }] } });
  await app.withLock(async () => app.store.transaction(st => {
    st.setAttendance({ classId: 'c1', memberNo: 'M002', sessionDate: PAST2, roundNo: ROUND(PAST2), status: '결석', recordedBy: 'pc' }, { source: 'pc' });
    st.enqueueOutbox({ opId: 'e2e-4b', kind: 'attendance.set', key: `c1|M002|${PAST2}`, payload: { roundNo: ROUND(PAST2), status: '결석', prevStatus: '출석' } });
  }));
  app.sync.start(); await pushed(); await sleep(300); await app.syncNow();
  assert.equal(pcAtt('c1', 'M002', PAST2).status, '결석', '★ 4b: PC 원본이 자기 수정을 잃지 않는다'); assert.equal(srvAtt('c1', 'M002', PAST2).status, '결석');

  /* ── 4d. 서버 장애(오프라인) 중 PC·웹이 같은 칸 → 복구 ── */
  W.hook.down = true; await sleep(2500);
  await app.withLock(async () => app.store.transaction(st => {
    st.setAttendance({ classId: 'c2', memberNo: 'M003', sessionDate: PAST, roundNo: ROUND(PAST), status: '공결', recordedBy: 'pc' }, { source: 'pc' });
    st.enqueueOutbox({ opId: 'e2e-4d', kind: 'attendance.set', key: `c2|M003|${PAST}`, payload: { roundNo: ROUND(PAST), status: '공결', prevStatus: '출석' } });
  }));
  W.hook.down = false;   /* 웹 저장은 서버 쪽 일 — 장애 흉내(hook)와 무관하게 app.request 로 바로 */
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: ROUND(PAST), sessionDate: PAST, rows: [{ memberNo: 'M003', status: '결석' }] } });
  await pushed(); await sleep(300); await app.syncNow();
  assert.equal(pcAtt('c2', 'M003', PAST).status, '공결', '★ 4d: PC 값 유지'); assert.equal(srvAtt('c2', 'M003', PAST).status, '공결', '서버도 같은 값');
  assert.ok(app.store.listConflicts({ limit: 50 }).some(c => c.key === `c2|M003|${PAST}` && c.web_value === '결석'), '덮인 웹 값이 충돌 기록에');
  for (const cid of ['c1', 'c2']) { const h = await hashSame(cid); assert.ok(h.same, `충돌 뒤 해시 ${cid} ${JSON.stringify(h)}`); }

  /* ── 5. 수업 삭제 → 이관 → 서버 삭제, PC 보존 ── */
  assert.equal((await call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c3'] } })).status, 200);
  assert.ok(await until(() => !raw.prepare("SELECT 1 FROM classes WHERE id='c3'").get(), 10000), '서버 c3 삭제(이관 ack)');
  /* 서버는 c3 를 지운 뒤 응답하고, PC 는 그 응답을 받아야 'acked' 로 적는다 — 서버 삭제를 본 직후엔 아직 'received' 일 수 있다(부하 시 경합). */
  assert.ok(await until(() => app.store.getHandover('c3')?.status === 'acked', 10000), `이관 ack 기록: ${app.store.getHandover('c3')?.status}`);
  assert.equal(app.store.getClass('c3').status, 'ended'); assert.equal(pcAtt('c3', 'M004', PAST).status, '출석');

  /* ── 5b. 서버가 거절한 PC 수정이 있는 수업을 웹이 삭제 → 이관이 덮지 않고 멈춤 ── */
  W.hook.before = (req, url, body) => {
    if (!req.url.startsWith('/api/pc/push')) return null;
    const b = JSON.parse(body.toString('utf8'));
    if (!b.ops.some(o => String(o.key).startsWith('c2|'))) return null;
    return { status: 200, body: { ok: true, results: b.ops.map(o => ({ opId: o.opId, status: 'rejected', code: 'TEST_REJECT', error: '시험 거절' })), inbox: { events: [], nextAfter: b.after, headSeq: b.after, queries: [] } } };
  };
  await excel(rows => { attRow(rows, 'c2', 'M003', PAST2)[6] = '결석'; });
  await pushed(); W.hook.before = null;
  assert.equal(app.sync.status().pushRejectedOpen, 1, '거절이 화면 상태에 보인다');
  assert.equal((await local('/api/state')).json.동기화.거절, 1);
  assert.equal(pcAtt('c2', 'M003', PAST2).dirty, 1); assert.equal(srvAtt('c2', 'M003', PAST2).status, '출석');
  assert.equal((await call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c2'] } })).status, 200);
  assert.ok(await until(() => app.store.getHandover('c2')?.status === 'mismatch', 10000), '이관 mismatch');
  assert.equal(app.sync.status().handovers.c2.reason, 'pc-unsynced');
  assert.equal(pcAtt('c2', 'M003', PAST2).status, '결석', '★ 5b: PC 원본의 수정 유지');
  assert.ok(raw.prepare("SELECT 1 FROM classes WHERE id='c2'").get(), '★ ack 하지 않아 서버도 지우지 않는다');
  /* 사람이 푼다: 화면 이관 카드에 PC 값·서버 값 → [PC 값을 다시 올리기](거절 사유가 풀린 뒤) → 이관 자동 재시도 */
  const card = (await local('/api/state')).json.이관.find(h => h.classId === 'c2');
  assert.deepEqual(card.미확정.map(u => [u.키, u.PC값, u.서버값]), [[`c2|M003|${PAST2}`, '결석', '출석']]);
  const fix = await local('/api/handover/unsynced', { classId: 'c2', key: `c2|M003|${PAST2}`, 선택: 'pc' });
  assert.equal(fix.status, 200, JSON.stringify(fix.json)); assert.equal(fix.json.남은칸, 0);
  assert.ok(await until(() => app.store.getHandover('c2')?.status === 'acked', 10000), '★ 다시 올린 뒤 이관 완료');
  assert.ok(!raw.prepare("SELECT 1 FROM classes WHERE id='c2'").get(), '서버 c2 삭제(그 전에 PC 값이 서버에 반영돼 대조 일치)');
  assert.equal(pcAtt('c2', 'M003', PAST2).status, '결석', 'PC 원본은 PC 값 그대로');
  assert.equal(app.sync.status().pushRejectedOpen, 0, '관련 거절 충돌도 닫힘');
});

test('종단: done 처리 중(재집계 뒤·모드 전환 전) 들어온 웹 개입이 사라지지 않고 PC 에 도착한다', { timeout: 120e3 }, async t => {
  const W = await startWorker();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pc-e2e-race-'));
  let app = null;
  t.after(async () => { await app?.stop().catch(() => {}); await W.close(); await fs.rm(root, { recursive: true, force: true }); });
  const { call, seed, env } = W;
  await seed('sample', { classes: [{ id: 'c1', name: '가상요가A', day: '수' }], members: [{ no: 'M001', name: '가나다' }], enrollments: [{ classId: 'c1', no: 'M001' }] });
  const { cfgFile } = await setupPc(W, root);
  const code = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const orig = env.CONTROL.prepare; let fired = null;
  env.CONTROL.prepare = sql => {
    const st = orig(sql);
    if (/SET data_mode = 'pc',/.test(sql) && !fired) {
      const run = st.run.bind(st), bind = st.bind.bind(st);
      st.bind = (...a) => { bind(...a); return st; };
      st.run = async () => { fired = await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '대면' } }); return run(); };
    }
    return st;
  };
  const r = await runCli(['--config', cfgFile, '--from-server', '--approval-code', code, '--commit']);
  env.CONTROL.prepare = orig;
  assert.equal(r.code, 0, r.err); assert.equal(fired?.json?.ok, true, '끼어든 개입 저장은 성공 응답');
  assert.equal(W.count('sample', 'absence_interventions'), 0);
  app = await startPcApp({ configFile: cfgFile, log: quiet, syncOptions: SYNC_OPTS, analysisSchedule: { enabled: false } });
  assert.ok(await until(() => app.store._one('SELECT COUNT(*) n FROM interventions WHERE member_no=? AND action=?', 'M001', '대면').n === 1, 8000), '★ 그 개입이 PC 원본에 도착');
});

/* 재검수(e3) 핵심 — 서버 appliedAtSeq 경계(4e)·옛 충돌 [웹 값으로] 거절과 수업 이름 충돌(8)·push 실패 중 폴더 동기화(3d).
   나머지 시나리오는 npm run test:e2e(test/e2e/pc-e2e-full.test.mjs). */
const { S, closeAll } = await import('./e2e/scenarios.mjs');
for (const k of ['3d', '4e', '4k', '8', 'cancelCD', 'e6cancelNewFile', 'g4restore']) {
  test(`종단(핵심) ${k}`, { timeout: 180e3 }, async () => { let c = null; try { c = await S[k](); } finally { await c?.close?.().catch(() => {}); await closeAll(); } });
}
