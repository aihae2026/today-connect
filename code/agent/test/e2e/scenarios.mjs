// 종단 시나리오(verifier-3 재검수 e3 편입) — 시나리오마다 새 Worker·새 기관·새 PC 원본(순서 의존 없음). 이름은 전부 가짜.
// 실행: 핵심은 test/pc-e2e.test.mjs(node --test test/*.test.mjs), 전부는 npm run test:e2e(test/e2e/pc-e2e-full.test.mjs).
import path from 'node:path';
import fs from 'node:fs/promises';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { ROOT, startWorker, runCli, tmpRoot, ok, section, sleep, until, freePort, TODAY, kst } from './lib.mjs';

const { startPcApp } = await import(ROOT + '/agent/src/pc/app/index.mjs');
const { openStore } = await import(ROOT + '/agent/src/pc/store/index.mjs');
const { handoverDigest } = await import(ROOT + '/agent/src/pc/sync/apply.mjs');
const { classSnapshot } = await import(ROOT + '/backend-base/worker/src/pc-queries.js');
const { dbFor } = await import(ROOT + '/backend-base/worker/src/db.js');
const E = await import(ROOT + '/agent/src/pc/excel/index.mjs');
const X = E.loadXlsx();
const R = d => E.roundNoOfDate(d);
const PAST = kst(-7), PAST2 = kst(-14), SPRING = '2026-05-06';
/* offset 일 전이거나 그보다 앞선 가장 가까운 수요일(c1·c2·c3 은 수요일 수업) — 실행 요일에 따라 결과가 바뀌지 않게 한다. */
const wedOnOrBefore = offset => { for (let i = offset; i > offset - 7; i--) { const d = kst(i); if (new Date(d + 'T00:00:00Z').getUTCDay() === 3) return d; } throw new Error('no wed'); };
const quiet = { log() {}, warn() {}, error() {} };
const SYNC = { longPollSeconds: 2, minPollGapMs: 100, minBackoffMs: 200, maxBackoffMs: 1000, autoRetentionCheck: false, operatingHours: [0, 24], log: quiet };

async function boot() {
  const W = await startWorker();
  const { call, seed, insts } = W;
  await seed('sample', {
    classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00' }, { id: 'c2', name: '가상노래B', day: '수', time: '14:00' }, { id: 'c3', name: '가상종료C', day: '수', time: '16:00' }],
    members: [{ no: 'M001', name: '가나다' }, { no: 'M002', name: '라마바' }, { no: 'M003', name: '사아자' }, { no: 'M004', name: '차카타' }],
    enrollments: [{ classId: 'c1', no: 'M001' }, { classId: 'c1', no: 'M002' }, { classId: 'c2', no: 'M003' }, { classId: 'c3', no: 'M004' }],
  });
  await call('PUT', '/api/terms', { auth: 'adm:sample', body: { terms: [{ id: 't0', name: '2026 봄', start: '2026-03-01', end: '2026-06-30', breaks: [] }, { id: 't1', name: '2026 가을', start: '2026-09-01', end: '2026-12-31', breaks: [] }] } });
  for (const [cid, d, rows] of [['c1', SPRING, [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }]], ['c1', PAST2, [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '출석' }]], ['c1', PAST, [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }]], ['c2', PAST, [{ memberNo: 'M003', status: '출석' }]], ['c2', PAST2, [{ memberNo: 'M003', status: '출석' }]], ['c3', PAST, [{ memberNo: 'M004', status: '출석' }]]]) {
    const r = await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: cid, roundNo: R(d), sessionDate: d, rows } }); if (r.status !== 200) throw new Error('prep ' + JSON.stringify(r.json));
  }
  await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M002', sessionDate: PAST, action: '유선연락' } });
  const root = await tmpRoot('e3');
  const conf = { mode: 'pc', institution: 'sample', institutionName: '가상기관', db: path.join(root, '원본', 'sample.sqlite'), server: W.base, syncKey: insts.sample.key,
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort() };
  const cfgFile = path.join(root, 'pc-settings.json'); await fs.writeFile(cfgFile, JSON.stringify(conf, null, 2));
  const code = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const com = await runCli(['--config', cfgFile, '--from-server', '--approval-code', code, '--commit']);
  if (com.code !== 0) throw new Error('migrate ' + com.err.slice(-500));
  const ctx = { W, conf, cfgFile, root, code, com };
  ctx.start = async () => { ctx.app = await startPcApp({ configFile: cfgFile, log: quiet, syncOptions: SYNC, analysisSchedule: { enabled: false } }); await until(() => ctx.app.sync.status().lastPollAt); return ctx.app; };
  await ctx.start();
  const raw = insts.sample.db._raw; ctx.raw = raw;
  ctx.srvAtt = (cid, no, d) => { const r = raw.prepare('SELECT a.status, a.round_no, a.recorded_by FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id=? AND e.member_no=? AND a.session_date=?').get(cid, no, d); return r ? { ...r } : null; };
  ctx.pcAtt = (cid, no, d) => ctx.app.store.getAttendance(cid, no, d);
  ctx.local = async (p, body, headers = {}) => { const r = await fetch(`http://127.0.0.1:${conf.port}${p}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-tc-local-key': ctx.app.auth.key, ...(body === undefined ? {} : { origin: `http://127.0.0.1:${conf.port}` }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };
  ctx.hash = async cid => { const srv = await classSnapshot(W.env, dbFor(W.env, { instId: insts.sample.id, slug: 'sample' }).db, insts.sample.id, cid); const pc = handoverDigest(ctx.app.store, cid); return { same: srv.hash === pc.hash, srv: srv.counts, pc: pc.counts }; };
  const readXlsx = async () => X.xlsxParse(await fs.readFile(path.join(conf.excelDirectory, E.FILES.xlsx)));
  ctx.editWorkbook = async edit => {
    const sheets = await readXlsx(); const { SH } = X;
    const rows = { cls: sheets.get(SH.cls).map(r => r.slice()), mem: sheets.get(SH.mem).map(r => r.slice()), att: sheets.get(SH.att).map(r => r.slice()) };
    edit(rows);
    const out = [{ name: SH.cls, rows: rows.cls }, { name: SH.mem, rows: rows.mem }, { name: SH.att, rows: rows.att }];
    for (const [name, r] of sheets) if (name.startsWith(X.BACKUP_PREFIX)) out.push({ name, rows: r });
    await fs.writeFile(path.join(conf.excelDirectory, E.FILES.xlsx), Buffer.from(await X.xlsxBlob(out, new Date()).arrayBuffer()));
  };
  ctx.attRow = (rows, cid, no, d) => rows.att.find(x => String(x[0]).startsWith(d) && x[2] === cid && x[4] === no);
  ctx.excel = async edit => { await ctx.local('/api/folder-sync', { scope: 'term' }); await ctx.editWorkbook(edit); const p = await ctx.local('/api/folder-sync', { scope: 'term' }); if (!ctx.app.pending.plan) return { noplan: p.json }; return ctx.local('/api/folder-sync/apply', { planId: ctx.app.pending.plan.planId }); };
  ctx.pushed = () => until(() => ctx.app.sync.status().outboxPending === 0, 8000);
  ctx.pcEdit = (cid, no, d, status, opId, extra = {}) => ctx.app.withLock(async () => ctx.app.store.transaction(st => {
    const prior = st.getAttendance(cid, no, d);
    st.setAttendance({ classId: cid, memberNo: no, sessionDate: d, roundNo: R(d), status, recordedBy: 'pc' }, { source: 'pc' });
    st.enqueueOutbox({ opId, kind: 'attendance.set', key: `${cid}|${no}|${d}`, payload: { roundNo: R(d), status, prevStatus: prior?.status ?? null, ...extra } });
  }));
  ctx.close = async () => { await ctx.app?.stop().catch(() => {}); await W.close(); await fs.rm(root, { recursive: true, force: true }); };
  opened.push(ctx);
  return ctx;
}

export const S = {};
/* 시나리오가 단언에서 던지면 ctx 를 돌려주지 못한다 — 띄운 것(Worker·PC 앱)을 여기 모아 두고 러너가 closeAll 로 반드시 닫는다(안 닫으면 node --test 가 끝나지 않는다). */
const opened = [];
export async function closeAll() { while (opened.length) { const c = opened.pop(); await c.close?.().catch(() => {}); } }
S['1'] = async () => { const c = await boot(); section('1. 이행');
  ok('done·모드 pc·서버 개입 0', c.W.getMode('sample').data_mode === 'pc' && c.W.count('sample', 'absence_interventions') === 0);
  ok('출력에 실명·코드 없음', !/가나다|라마바|사아자|차카타/.test(c.com.out + c.com.err) && !(c.com.out + c.com.err).includes(c.code));
  ok('PC 앱 ready·미확인 0', c.app.mode === 'ready' && c.app.sync.status().inboxUnacked === 0);
  for (const cid of ['c1', 'c2', 'c3']) { const h = await c.hash(cid); ok(`이행 직후 해시 ${cid}`, h.same, h); }
  return c; };
S['2'] = async () => { const c = await boot(); section('2. 웹 → PC'); const { call } = c.W;
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }] } });
  await call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:30', place: '2층', cap: 15 }] } });
  const ro = await call('PUT', '/api/classes/c2/roster', { auth: 'adm:sample', body: { members: [{ name: '파하가' }], removes: [] } }); const nn = ro.json?.assigned?.[0]?.memberNo;
  await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M002', sessionDate: TODAY, action: '유선연락' } });
  await until(() => c.pcAtt('c1', 'M002', TODAY)?.status === '결석' && c.app.store.getClass('c1')?.time === '10:30' && c.app.store.getMember(nn) && c.app.store._one('SELECT COUNT(*) n FROM interventions').n >= 2);
  ok('출결·수업·명단·개입 PC 반영', c.pcAtt('c1', 'M002', TODAY)?.status === '결석' && c.app.store.getClass('c1')?.place === '2층' && c.app.store.getMember(nn)?.name === '파하가' && c.app.store._one('SELECT COUNT(*) n FROM interventions').n === 2);
  await until(() => c.W.state('sample').last_ack_seq === c.W.state('sample').head_seq);
  ok('ack = head · 서버 개입 0', c.W.state('sample').last_ack_seq === c.W.state('sample').head_seq && c.W.count('sample', 'absence_interventions') === 0);
  for (const cid of ['c1', 'c2', 'c3']) { const h = await c.hash(cid); ok(`해시 ${cid}`, h.same, h); }
  const g = await call('GET', `/api/interventions?date=${TODAY}`, { auth: 'adm:sample' }); ok('웹 개입 조회 = PC 대행', g.json?.source === 'pc' && g.json.items.length === 1, g.json);
  return c; };
S['3'] = async () => { const c = await boot(); section('3. 엑셀 → 서버(출결 roundNo·이름)');
  const r = await c.excel(rows => { c.attRow(rows, 'c1', 'M001', PAST)[6] = '공결'; rows.mem.find(x => x[0] === 'M003')[1] = '사아자수정'; });
  ok('반영 200', r.status === 200, r.json); await c.pushed();
  ok('서버 출결 공결·회차 일치', c.srvAtt('c1', 'M001', PAST)?.status === '공결' && c.srvAtt('c1', 'M001', PAST)?.round_no === R(PAST), c.srvAtt('c1', 'M001', PAST));
  const ros = await c.W.call('GET', '/api/classes/c2/roster', { auth: 'adm:sample' }); ok('서버 이름 수정', JSON.stringify(ros.json).includes('사아자수정'));
  ok('거절·충돌 0', c.app.store.listConflicts({ limit: 50 }).length === 0, c.app.store.listConflicts({ limit: 50 }));
  await c.app.syncNow(); for (const cid of ['c1', 'c2']) { const h = await c.hash(cid); ok(`해시 ${cid}`, h.same, h); }
  /* 빈 칸(새 날짜) 채우기 — 기존 행이 없어 계산 회차로 */
  /* ★ 2026-10-29 — 예전엔 kst(-21) 을 그대로 썼다. c2 는 수요일 수업이라 엑셀에 수요일 칸만 생기는데, 이 시험을 쓴 날(10-14)이 마침
     수요일이어서만 통과했다(다른 요일엔 칸이 없어 아무것도 안 바뀌고 [null,null]). 오늘 기준 21~27일 전 수요일로 고르고, 칸이 없으면 바로 실패시킨다. */
  const WED3 = wedOnOrBefore(-21);
  let found = false;
  const r2 = await c.excel(rows => { const a = c.attRow(rows, 'c2', 'M003', WED3); if (a) { a[6] = '결석'; found = true; } });
  ok(`c2 ${WED3}(수) 칸이 엑셀에 있다`, found, WED3);
  await c.pushed(); ok('빈 칸 새 출결 → 서버 회차=웹 식', c.srvAtt('c2', 'M003', WED3)?.round_no === R(WED3), [c.srvAtt('c2', 'M003', WED3), r2.json?.ok]);
  return c; };
S['3b'] = async () => { const c = await boot(); section('3b. 엑셀 새 참여자(번호 없음)·새 수업');
  await c.excel(rows => { rows.mem.push(['', '하가나', 'c1', '가상요가A']); rows.cls.push(['', '가상미술D', '목', '09:00-10:00', '1층', '', '', 8]); });
  await c.pushed();
  const nm = c.raw.prepare("SELECT member_no FROM enrollments WHERE class_id='c1' AND member_no NOT IN ('M001','M002')").all();
  ok('서버 명단에 정식 번호로', nm.length === 1 && !nm[0].member_no.startsWith('tmp-'), nm);
  ok('서버에 tmp 회원 없음', c.raw.prepare("SELECT COUNT(*) n FROM members WHERE member_no LIKE 'tmp-%'").get().n === 0);
  const pc = c.app.store._all("SELECT member_no FROM members WHERE name='하가나'");
  ok('PC tmp → 정식 번호', pc.length === 1 && pc[0].member_no === nm[0]?.member_no, pc);
  ok('새 수업 서버', !!c.raw.prepare("SELECT 1 FROM classes WHERE name='가상미술D'").get());
  /* 새 참여자에 바로 출결까지(같은 폴더 동기화 안) → tmp 키 출결이 remap 후 서버에 */
  await c.excel(rows => { rows.mem.push(['', '거너더', 'c1', '가상요가A']); });
  await c.pushed();
  const tmpNo = c.app.store._one("SELECT member_no FROM members WHERE name='거너더'")?.member_no;
  ok('둘째 새 참여자 정식 번호', tmpNo && !tmpNo.startsWith('tmp-'), tmpNo);
  await c.excel(rows => { const a = c.attRow(rows, 'c1', tmpNo, PAST); if (a) a[6] = '출석'; });
  await c.pushed(); ok('새 참여자 출결 서버 반영', c.srvAtt('c1', tmpNo, PAST)?.status === '출석', c.srvAtt('c1', tmpNo, PAST));
  ok('push 거절 0', c.app.sync.status().pushRejectedOpen === 0, c.app.store.listConflicts({ limit: 20 }));
  const web = await c.W.call('PUT', '/api/classes/c2/roster', { auth: 'adm:sample', body: { members: [{ name: '웹사람' }], removes: [] } });
  ok('그 뒤 웹 새 회원 번호 규칙 유지(M 접두)', /^M\d+$/.test(web.json?.assigned?.[0]?.memberNo || ''), web.json?.assigned);
  return c; };
S['3c'] = async () => { const c = await boot(); section('3c. tmp 번호 + 같은 묶음 안 출결 (오프라인 중 새 참여자 등록 후 출결)');
  c.W.hook.before = req => (req.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: '막음', code: 'X' } } : null);
  await c.excel(rows => { rows.mem.push(['', '머버서', 'c1', '가상요가A']); });
  const tmp = c.app.store._one("SELECT member_no FROM members WHERE name='머버서'")?.member_no;
  ok('push 막힘: tmp 번호', tmp?.startsWith('tmp-'), tmp);
  await c.pcEdit('c1', tmp, PAST, '결석', 'v3-3c-att'); /* 폴더 동기화는 push 실패 중 멈추므로(X2) 화면 저장 꼴로 */
  ok('tmp 출결 PC 에', c.pcAtt('c1', tmp, PAST)?.status === '결석');
  c.W.hook.before = null; await c.pushed(); await c.app.syncNow();
  const no = c.app.store._one("SELECT member_no FROM members WHERE name='머버서'")?.member_no;
  ok('복구 뒤 정식 번호', no && !no.startsWith('tmp-'), no);
  ok('출결이 정식 번호로 서버에', c.srvAtt('c1', no, PAST)?.status === '결석', c.srvAtt('c1', no, PAST));
  ok('PC 에 tmp 행 잔재 없음', c.app.store._one("SELECT COUNT(*) n FROM attendance WHERE member_no LIKE 'tmp-%' AND deleted_at IS NULL").n === 0 && c.app.store._one("SELECT COUNT(*) n FROM enrollments WHERE member_no LIKE 'tmp-%'").n === 0);
  const h = await c.hash('c1'); ok('해시 c1', h.same, h);
  return c; };
/* N4 — push 가 막힌 동안에도 [폴더 동기화]는 받기를 하고 계획을 만든다(올림 실패는 경고). 복구되면 미전송이 오른다. */
S['3d'] = async () => { const c = await boot(); section('3d. push 실패 중 [폴더 동기화]');
  await c.local('/api/folder-sync', { scope: 'term' });
  c.W.hook.before = req => (req.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: 'push 막음', code: 'TEST_BLOCK' } } : null);
  await c.pcEdit('c2', 'M003', PAST2, '결석', 'v3-3d-pending');   /* 미전송 하나(push 실패 상태) */
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M001', status: '공결' }] } });
  await c.editWorkbook(rows => { c.attRow(rows, 'c1', 'M002', PAST)[6] = '출석'; });
  const r = await c.local('/api/folder-sync', { scope: 'term' });
  ok('★ push 실패에도 폴더 동기화 200 + 올림 경고 + 계획', r.status === 200 && !!r.json?.올림경고 && !!r.json?.계획, r.json);
  ok('받기는 됨(웹 저장 PC 반영)', c.pcAtt('c1', 'M001', TODAY)?.status === '공결');
  const ap = await c.local('/api/folder-sync/apply', { planId: c.app.pending.plan.planId }); ok('반영 200', ap.status === 200, ap.json);
  c.W.hook.before = null; await c.pushed(); await c.app.syncNow();
  ok('복구 뒤 미전송 둘 다 서버에', c.srvAtt('c2', 'M003', PAST2)?.status === '결석' && c.srvAtt('c1', 'M002', PAST)?.status === '출석', [c.srvAtt('c2', 'M003', PAST2), c.srvAtt('c1', 'M002', PAST)]);
  return c; };
S['4'] = async () => { const c = await boot(); section('4. C1(엑셀, push 막힘) / C2');
  c.W.hook.before = req => (req.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: 'push 막음', code: 'TEST_BLOCK' } } : null);
  await c.excel(rows => { c.attRow(rows, 'c1', 'M002', PAST)[6] = '출석'; c.attRow(rows, 'c1', 'M001', PAST2)[6] = '결석'; });
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M002', status: '공결' }, { memberNo: 'M001', status: '결석' }] } });
  await sleep(1500); c.W.hook.before = null; await c.pushed(); await c.app.syncNow();
  ok('C1 같은 칸: PC=서버=출석', c.pcAtt('c1', 'M002', PAST)?.status === '출석' && c.srvAtt('c1', 'M002', PAST)?.status === '출석', [c.pcAtt('c1', 'M002', PAST)?.status, c.srvAtt('c1', 'M002', PAST)?.status]);
  ok('C1 웹 값 충돌 기록', c.app.store.listConflicts({ limit: 50 }).some(x => x.key === `c1|M002|${PAST}` && x.web_value === '공결'));
  ok('C2 PC 칸 유지', c.pcAtt('c1', 'M001', PAST2)?.status === '결석' && c.srvAtt('c1', 'M001', PAST2)?.status === '결석');
  ok('C2 웹 칸 유지', c.pcAtt('c1', 'M001', PAST)?.status === '결석' && c.srvAtt('c1', 'M001', PAST)?.status === '결석');
  const h = await c.hash('c1'); ok('해시 c1', h.same, h);
  return c; };
S['4b'] = async () => { const c = await boot(); section('4b·4d. 받기 전 PC 수정 / 오프라인 복구');
  await c.app.sync.stop();
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M002', status: '공결' }] } });
  await c.pcEdit('c1', 'M002', PAST2, '결석', 'v3-4b');
  c.app.sync.start(); await c.pushed(); await sleep(300); await c.app.syncNow();
  ok('4b PC=서버=결석', c.pcAtt('c1', 'M002', PAST2)?.status === '결석' && c.srvAtt('c1', 'M002', PAST2)?.status === '결석', [c.pcAtt('c1', 'M002', PAST2)?.status, c.srvAtt('c1', 'M002', PAST2)?.status]);
  c.W.hook.down = true; await sleep(3500);
  await c.pcEdit('c2', 'M003', PAST, '출석', 'v3-4d', {});
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M003', status: '결석' }] } });
  await sleep(800); c.W.hook.down = false; await c.pushed(); await sleep(300); await c.app.syncNow();
  ok('4d PC=서버=출석', c.pcAtt('c2', 'M003', PAST)?.status === '출석' && c.srvAtt('c2', 'M003', PAST)?.status === '출석', [c.pcAtt('c2', 'M003', PAST)?.status, c.srvAtt('c2', 'M003', PAST)?.status]);
  const cf = c.app.store.listConflicts({ limit: 50 }).filter(x => x.key === `c2|M003|${PAST}`); ok('4d 충돌 1건(중복 없음)', cf.length === 1, cf.map(x => [x.field, x.pc_value, x.web_value]));
  for (const cid of ['c1', 'c2']) { const h = await c.hash(cid); ok(`해시 ${cid}`, h.same, h); }
  return c; };
/* 새 순서(동봉 inbox 를 markPushed 전 반영)가 **push 뒤에** 생긴 웹 저장까지 "PC 에 진 것"으로 다루는가 */
S['4e'] = async () => { const c = await boot(); section('4e. push 처리 직후(서버가 PC 값 적용 뒤·동봉 inbox 수집 전) 웹 저장');
  const db = c.W.insts.sample.db; const orig = db.prepare, ob = db.batch; let fired = null, arm = false;
  db.batch = async stmts => { const r = await ob(stmts); if (c.__armed && !fired && stmts.some(x => /pc_applied_ops/.test(x._sql || ''))) arm = true; return r; };
  db.prepare = sql => { const st = orig(sql); st._sql = sql; if (arm && !fired && /SELECT head_seq, query_seq/.test(sql)) { arm = false; const first = st.first.bind(st), bind = st.bind.bind(st); st.bind = (...a) => { bind(...a); return st; }; st.first = async () => { fired = await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M003', status: '공결' }] } }); return first(); }; } return st; };
  c.__armed = true;
  await c.pcEdit('c2', 'M003', PAST2, '결석', 'v3-4e');
  await c.pushed(); db.prepare = orig; db.batch = ob; await sleep(300); await c.app.syncNow(); await sleep(300); await c.app.syncNow();
  void ('   끼어든 웹 저장 응답', fired?.status);
  const p = c.pcAtt('c2', 'M003', PAST2)?.status, s = c.srvAtt('c2', 'M003', PAST2)?.status;
  void (`   c2|M003|${PAST2}: PC=${p} 서버=${s}`);
  ok('4e 끼어든 웹 저장 발생', fired?.status === 200, fired?.status);
  ok('4e PC 와 서버가 같은 값', p === s, { p, s });
  const h = await c.hash('c2'); ok('해시 c2', h.same, h);
  return c; };
/* ── 최종 검수(verifier-3) 4g~4k — push 처리 중 끼어든 웹 저장의 C1 경계(appliedAtSeq). 4k = 같은 키 PC 작업 둘 사이(M1). ── */
function injectDuringPush(c, fn, at = /SELECT head_seq, query_seq/) {
  const db = c.W.insts.sample.db; const orig = db.prepare, ob = db.batch; let arm = false, done = null;
  db.batch = async stmts => { const r = await ob(stmts); if (!done && stmts.some(x => /pc_applied_ops/.test(x._sql || ''))) arm = true; return r; };
  db.prepare = sql => { const st = orig(sql); st._sql = sql; if (arm && !done && at.test(sql)) { arm = false; const first = st.first.bind(st), bind = st.bind.bind(st); st.bind = (...a) => { bind(...a); return st; }; st.first = async () => { done = await fn(); return first(); }; } return st; };
  return { restore: () => { db.prepare = orig; db.batch = ob; }, get fired() { return done; } };
}
const settleBoth = async c => { await c.pushed(); await sleep(300); await c.app.syncNow(); await sleep(300); await c.app.syncNow(); };
S['4g'] = async () => { const c = await boot(); section('4g. 같은 키 웹 사건 둘(push 전 하나·push 처리 중 하나)');
  await c.app.sync.stop();
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M003', status: '결석' }] } });
  await c.pcEdit('c2', 'M003', PAST2, '공결', 'v3-4g', { prevStatus: '출석' });
  const inj = injectDuringPush(c, () => c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M003', status: '출석' }] } }));
  c.app.sync.start(); await settleBoth(c); inj.restore();
  const p = c.pcAtt('c2', 'M003', PAST2)?.status, s = c.srvAtt('c2', 'M003', PAST2)?.status;
  void (`   끼어듦 ${inj.fired?.status} → PC=${p} 서버=${s}`);
  ok('4g PC=서버=마지막 웹(출석)', p === s && s === '출석', { p, s });
  const h = await c.hash('c2'); ok('4g 해시', h.same, h);
  return c; };
S['4h'] = async () => { const c = await boot(); section('4h. 옛 서버 응답(appliedAtSeq 없음)');
  const inj = injectDuringPush(c, () => c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M003', status: '공결' }] } }));
  c.W.hook.strip = true;
  await c.pcEdit('c2', 'M003', PAST2, '결석', 'v3-4h');
  await settleBoth(c); inj.restore(); c.W.hook.strip = false;
  const p = c.pcAtt('c2', 'M003', PAST2)?.status, s = c.srvAtt('c2', 'M003', PAST2)?.status;
  void (`   끼어듦 ${inj.fired?.status} → PC=${p} 서버=${s} (옛 서버면 N1 그대로가 예상)`);
  ok('4h 옛 서버 응답(appliedAtSeq 없음)도 오류 없이 처리 — PC=서버 여부는 정보(옛 서버면 C1 틈 그대로가 예상)', !!p && !!s, { p, s });
  return c; };
S['4i'] = async () => { const c = await boot(); section('4i. push 응답 유실 → 재전송(duplicate) 사이 웹 저장');
  let n = 0; c.W.hook.dropAfter = req => req.url.startsWith('/api/pc/push') && n++ === 0;
  c.W.hook.afterDrop = async () => c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M003', status: '공결' }] } });
  await c.pcEdit('c2', 'M003', PAST2, '결석', 'v3-4i');
  await until(() => n >= 1, { timeout: 5000 }); await sleep(100);
  const w = await c.W.hook.afterDrop(); c.W.hook.dropAfter = null;
  await settleBoth(c);
  const dup = c.app.store._one("SELECT result FROM pc_outbox WHERE op_id='v3-4i'")?.result;
  const p = c.pcAtt('c2', 'M003', PAST2)?.status, s = c.srvAtt('c2', 'M003', PAST2)?.status;
  void (`   웹 ${w.status} · 재전송 결과 ${dup} → PC=${p} 서버=${s}`);
  ok('4i duplicate 경로 PC=서버=웹(공결)', p === s && s === '공결', { p, s });
  return c; };
S['4j'] = async () => { const c = await boot(); section('4j. 명단(이름)·수업 키에서 push 처리 중 웹 저장');
  await c.app.withLock(async () => c.app.store.transaction(st => {
    st.upsertMember({ memberNo: 'M003', name: 'PC이름' }, { source: 'pc' });
    st.enqueueOutbox({ opId: 'v3-4j-r', kind: 'roster.upsert', key: 'c2|M003', payload: { name: 'PC이름', status: 'active' } });
    const r = st.upsertClass({ id: 'c1', place: 'PC장소' }, { source: 'pc' });
    st.enqueueOutbox({ opId: 'v3-4j-c', kind: 'class.upsert', key: 'c1', payload: { id: 'c1', name: r.row.name, day: r.row.day, time: r.row.time, place: 'PC장소', cap: r.row.cap } });
  }));
  const inj = injectDuringPush(c, async () => { const a = await c.W.call('PUT', '/api/classes/c2/roster', { auth: 'adm:sample', body: { members: [{ memberNo: 'M003', name: '웹이름' }], removes: [] } }); const b = await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00', place: '웹장소', cap: 20 }] } }); return { status: `${a.status}/${b.status}` }; });
  await settleBoth(c); inj.restore();
  const ros = await c.W.call('GET', '/api/classes/c2/roster', { auth: 'adm:sample' }); const sName = (ros.json?.members || ros.json?.roster || []).find(x => x.memberNo === 'M003')?.name;
  const pName = c.app.store.getMember('M003')?.name, pPlace = c.app.store.getClass('c1')?.place, sPlace = c.raw.prepare("SELECT place FROM classes WHERE id='c1'").get()?.place;
  void (`   끼어듦 ${inj.fired?.status} → 이름 PC=${pName} 서버=${sName} · 장소 PC=${pPlace} 서버=${sPlace}`);
  ok('4j 이름 PC=서버', pName === sName, { pName, sName });
  ok('4j 수업 장소 PC=서버', pPlace === sPlace, { pPlace, sPlace });
  return c; };
S['4k'] = async () => { const c = await boot(); section('4k. 같은 키 PC 작업 둘이 한 push 묶음에 — 둘 사이에 웹 저장');
  await c.app.sync.stop();
  await c.pcEdit('c2', 'M003', PAST2, '결석', 'v3-4k-1', { prevStatus: '출석' });
  await c.pcEdit('c2', 'M003', PAST2, '공결', 'v3-4k-2', { prevStatus: '결석' });
  const inj = injectDuringPush(c, () => c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M003', status: '출석' }] } }), /SELECT hash, result FROM pc_applied_ops/);
  c.app.sync.start(); await settleBoth(c); inj.restore();
  const p = c.pcAtt('c2', 'M003', PAST2)?.status, s = c.srvAtt('c2', 'M003', PAST2)?.status;
  void (`   끼어듦 ${inj.fired?.status} → PC=${p} 서버=${s}`);
  ok('4k PC=서버', p === s, { p, s });
  ok('4k 최종 = 마지막 PC 작업(공결)', s === '공결' && p === '공결', { p, s });
  return c; };
S['4f'] = async () => { const c = await boot(); section('4f. 다른 경로의 C1 순서: 수업 칸·이름·삭제 대기');
  /* 수업: PC(엑셀) 장소 수정 대기 중 웹이 같은 칸 */
  c.W.hook.before = req => (req.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: '막음', code: 'TEST_BLOCK' } } : null);
  await c.excel(rows => { rows.cls.find(x => x[0] === 'c1')[4] = 'PC장소'; rows.mem.find(x => x[0] === 'M003')[1] = 'PC이름'; });
  await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00', place: '웹장소', cap: 20 }] } });
  await c.W.call('PUT', '/api/classes/c2/roster', { auth: 'adm:sample', body: { members: [{ memberNo: 'M003', name: '웹이름' }], removes: [] } });
  await sleep(1500); c.W.hook.before = null; await c.pushed(); await c.app.syncNow(); await sleep(300); await c.app.syncNow();
  const pcPlace = c.app.store.getClass('c1')?.place, sPlace = c.raw.prepare("SELECT place FROM classes WHERE id='c1'").get()?.place;
  ok('수업 칸: PC=서버', pcPlace === sPlace, { pcPlace, sPlace });
  const ros = await c.W.call('GET', '/api/classes/c2/roster', { auth: 'adm:sample' }); const sName = (ros.json?.members || ros.json?.roster || []).find(x => x.memberNo === 'M003')?.name;
  ok('이름: PC=서버', c.app.store.getMember('M003')?.name === sName, { pc: c.app.store.getMember('M003')?.name, sName });
  /* 같은 일을 오프라인 → 받기 전 순서(push 가 먼저 가는 경로)로 */
  await c.app.sync.stop();
  await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '10:00', place: '웹장소2', cap: 20 }] } });
  await c.excel(rows => { rows.cls.find(x => x[0] === 'c1')[4] = 'PC장소2'; });
  c.app.sync.start(); await c.pushed(); await sleep(300); await c.app.syncNow();
  const p2 = c.app.store.getClass('c1')?.place, s2 = c.raw.prepare("SELECT place FROM classes WHERE id='c1'").get()?.place;
  ok('수업 칸(받기 전 PC 수정): PC=서버', p2 === s2, { p2, s2 });
  /* 삭제 대기: 웹이 지난 칸을 지움, PC 는 같은 칸 수정 대기(C5) */
  await c.app.sync.stop();
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M002', status: '' }] } });
  await c.pcEdit('c1', 'M002', PAST2, '공결', 'v3-4f-c5');
  c.app.sync.start(); await c.pushed(); await sleep(300); await c.app.syncNow();
  const p3 = c.pcAtt('c1', 'M002', PAST2), s3 = c.srvAtt('c1', 'M002', PAST2);
  ok('C5: PC 수정 유지·서버 되살림', p3?.status === '공결' && !p3?.deleted_at && s3?.status === '공결', { p3: p3 && [p3.status, p3.deleted_at], s3 });
  ok('C5: 삭제 대기 남지 않음(이미 PC 우선)', c.app.store.listPendingDeletes().length === 0, c.app.store.listPendingDeletes());
  return c; };
S['5'] = async () => { const c = await boot(); section('5. 수업 삭제 → 이관');
  await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c3'] } });
  await until(() => !c.raw.prepare("SELECT 1 FROM classes WHERE id='c3'").get(), { timeout: 10000 });
  ok('서버 c3 삭제·PC ended·출결 보존', !c.raw.prepare("SELECT 1 FROM classes WHERE id='c3'").get() && c.app.store.getClass('c3')?.status === 'ended' && c.pcAtt('c3', 'M004', PAST)?.status === '출석');
  return c; };
S['5b'] = async () => { const c = await boot(); section('5b. 거절된 PC 수정 + 수업 삭제 → 미확정 해소 두 가지');
  c.W.hook.before = (req, url, body) => { if (!req.url.startsWith('/api/pc/push')) return null; const b = JSON.parse(body.toString()); if (!b.ops.some(o => /^c[12]\|/.test(o.key))) return null; return { status: 200, body: { ok: true, results: b.ops.map(o => ({ opId: o.opId, status: 'rejected', code: 'TEST_REJECT' })), inbox: { events: [], nextAfter: b.after, headSeq: b.after, queries: [] } } }; };
  await c.excel(rows => { c.attRow(rows, 'c2', 'M003', PAST)[6] = '결석'; c.attRow(rows, 'c1', 'M001', PAST)[6] = '공결'; });
  await c.pushed(); c.W.hook.before = null;
  ok('거절 2건 화면 표시', c.app.sync.status().pushRejectedOpen === 2 && (await c.local('/api/state')).json?.동기화?.거절 === 2, c.app.sync.status().pushRejectedOpen);
  await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c1', 'c2'] } });
  await until(() => c.app.store.getHandover('c2')?.status === 'mismatch' && c.app.store.getHandover('c1')?.status === 'mismatch', { timeout: 10000 });
  ok('이관 mismatch(pc-unsynced)·PC 값 유지·서버 미삭제', c.pcAtt('c2', 'M003', PAST)?.status === '결석' && c.pcAtt('c1', 'M001', PAST)?.status === '공결' && !!c.raw.prepare("SELECT 1 FROM classes WHERE id='c2'").get(), c.app.sync.status().handovers);
  let r = await c.local('/api/handover/unsynced', { classId: 'c2', key: `c2|M003|${PAST}`, 선택: 'pc' });
  ok('c2 [PC 값 다시 올리기] 200', r.status === 200, r.json);
  await until(() => c.app.store.getHandover('c2')?.status === 'acked', { timeout: 10000 });
  ok('c2 이관 완료·서버 삭제 전 PC 값 반영', c.app.store.getHandover('c2')?.status === 'acked' && c.pcAtt('c2', 'M003', PAST)?.status === '결석', c.app.store.getHandover('c2'));
  r = await c.local('/api/handover/unsynced', { classId: 'c1', key: `c1|M001|${PAST}`, 선택: 'server' });
  ok('c1 [서버 값 받기] 200', r.status === 200, r.json);
  await until(() => c.app.store.getHandover('c1')?.status === 'acked', { timeout: 10000 });
  ok('c1 이관 완료·PC 는 서버 값(출석)', c.app.store.getHandover('c1')?.status === 'acked' && c.pcAtt('c1', 'M001', PAST)?.status === '출석', [c.app.store.getHandover('c1')?.status, c.pcAtt('c1', 'M001', PAST)?.status]);
  ok('PC 수정값은 감사 기록에 남음', c.app.store.recentAudit(200).some(a => a.op === 'handover.accept-server'));
  ok('거절 충돌 모두 닫힘', c.app.sync.status().pushRejectedOpen === 0, c.app.sync.status().pushRejectedOpen);
  r = await c.local('/api/handover/unsynced', { classId: 'c1', key: `c1|M001|${PAST}`, 선택: 'pc' });
  ok('이미 끝난 칸 재요청 → 409', r.status === 409, r.status);
  return c; };
S['5c'] = async () => { const c = await boot(); section('5c. 삭제 대기 + 수업 삭제');
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST2), sessionDate: PAST2, rows: [{ memberNo: 'M001', status: '' }] } });
  await until(() => c.app.store.listPendingDeletes().length === 1);
  await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c1'] } });
  await until(() => ['mismatch', 'acked'].includes(c.app.store.getHandover('c1')?.status), { timeout: 8000 });
  void ('   이관', c.app.store.getHandover('c1')?.status, JSON.stringify(c.app.sync.status().handovers?.c1));
  ok('삭제 대기 중 이관이 PC 행을 지우지 않음', c.pcAtt('c1', 'M001', PAST2)?.deleted_at == null && c.pcAtt('c1', 'M001', PAST2)?.status === '출석');
  await c.local('/api/pending-deletes/decide', { 키들: c.app.store.listPendingDeletes().map(p => p.key), 결정: 'keep' });
  await sleep(800); await c.local('/api/handover/retry', { classId: 'c1' });
  await until(() => c.app.store.getHandover('c1')?.status === 'acked', { timeout: 8000 });
  ok('keep → 재시도 → acked·PC 보존', c.app.store.getHandover('c1')?.status === 'acked' && c.pcAtt('c1', 'M001', PAST2)?.status === '출석');
  return c; };
S['6'] = async () => { const c = await boot(); section('6. 학기 정리');
  const pcN = c.app.store._one('SELECT COUNT(*) n FROM attendance').n, autumn = c.raw.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date >= '2026-09-01'").get().n;
  await c.app.withLock(() => c.app.backup.backupNow());
  const r = await c.local('/api/retention/check', {}); const 정리 = r.json?.정리;
  ok('제안 일치·가능', 정리?.제안?.일치 && 정리?.가능, 정리);
  const cm = await c.local('/api/retention/confirm', { proposalId: 정리?.제안?.proposalId }); ok('commit 200', cm.status === 200, cm.json);
  ok('서버 봄 0·가을 그대로·PC 불변', c.raw.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date < '2026-09-01'").get().n === 0 && c.raw.prepare("SELECT COUNT(*) n FROM attendance WHERE session_date >= '2026-09-01'").get().n === autumn && c.app.store._one('SELECT COUNT(*) n FROM attendance').n === pcN);
  return c; };
S['7'] = async () => { const c = await boot(); section('7. 장애(서버·백업·PC 꺼짐·재시작)'); const { call } = c.W;
  c.W.hook.down = true; await until(() => c.app.sync.status().lastError, { timeout: 6000 });
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M002', status: '공결' }] } });
  ok('장애: 오프라인 표시', (await c.local('/api/state')).json?.동기화?.오프라인 === true);
  c.W.hook.down = false; await until(() => c.pcAtt('c1', 'M002', TODAY)?.status === '공결', { timeout: 8000 });
  ok('복구 뒤 반영', c.pcAtt('c1', 'M002', TODAY)?.status === '공결');
  await until(() => c.W.state('sample').last_ack_seq === c.W.state('sample').head_seq);
  const ack0 = c.W.state('sample').last_ack_seq, bdir = c.conf.backupDirectory;
  await fs.rename(bdir, bdir + '.m'); await fs.writeFile(bdir, 'x');
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M002', status: '결석' }] } });
  await until(() => c.pcAtt('c1', 'M002', TODAY)?.status === '결석'); await sleep(1500);
  ok('백업 실패: ack 없음', c.W.state('sample').last_ack_seq === ack0 && c.app.sync.status().inboxUnacked > 0);
  await fs.rm(bdir); await fs.rename(bdir + '.m', bdir);
  await until(() => c.W.state('sample').last_ack_seq === c.W.state('sample').head_seq, { timeout: 8000 });
  ok('백업 복구 뒤 ack', c.W.state('sample').last_ack_seq === c.W.state('sample').head_seq);
  await c.app.stop(); const t0 = Date.now();
  const g = await call('GET', `/api/interventions?date=${TODAY}`, { auth: 'adm:sample' }); ok('PC 꺼짐: offline', g.json?.source === 'offline' && Date.now() - t0 < 6000);
  await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '보류' } });
  await c.start();
  let second = null; try { await startPcApp({ configFile: c.cfgFile, log: quiet, listen: false }); } catch (e) { second = e; }
  ok('두 번째 기동 거절', second?.code === 'running');
  await until(() => c.app.store._one("SELECT COUNT(*) n FROM interventions WHERE action='보류'").n === 1);
  ok('재시작 뒤 꺼진 동안 개입 반영·중복 0', c.app.store._one("SELECT COUNT(*) n FROM interventions WHERE action='보류'").n === 1 && c.app.sync.status().events.replayed === 0);
  return c; };
S['8'] = async () => { const c = await boot(); section('8. 가드: 브릿지·/api/shutdown·resolveConflictWithWeb');
  const port = c.conf.port, token = c.app.conf.bridgeToken, O = 'https://web.example';
  const req = (p, { method = 'GET', headers = {}, body } = {}) => new Promise(res => { const h = { host: `127.0.0.1:${port}`, ...headers }; const rq = http.request({ host: '127.0.0.1', port, path: p, method, headers: h }, rs => { let b = ''; rs.on('data', d => b += d); rs.on('end', () => res({ status: rs.statusCode, body: b, headers: rs.headers })); }); rq.on('error', e => res({ status: 0, body: e.message })); if (body) rq.write(body); rq.end(); });
  const good = { origin: O, authorization: `Bearer ${token}` };
  ok('브릿지: Origin 다름·Bearer 틀림·slug 다름·Host 위장 거절', (await req('/bridge/status?slug=sample', { headers: { ...good, origin: 'https://evil.example' } })).status === 403 && (await req('/bridge/status?slug=sample', { headers: { ...good, authorization: 'Bearer x' } })).status === 401 && (await req('/bridge/status?slug=demo', { headers: good })).status === 403 && (await req('/bridge/status?slug=sample', { headers: { ...good, host: `evil.example:${port}` } })).status === 403);
  ok('브릿지 정상 200', (await req('/bridge/status?slug=sample', { headers: good })).status === 200);
  const K = { 'x-tc-local-key': c.app.auth.key };
  ok('/api/state 화면 세션 없으면 401', (await req('/api/state')).status === 401);
  const st = await req('/api/state', { headers: K }); ok('/api/state 설치ID 표시·키 없음', JSON.parse(st.body).설치ID === c.app.conf.pcInstallId && !st.body.includes(c.app.conf.syncKey));
  for (const [label, h] of [['기관 웹 Origin', { origin: O, 'content-type': 'application/json' }], ['evil Origin', { origin: 'https://evil.example', 'content-type': 'text/plain' }], ['Host 위장', { host: `evil.example:${port}` }], ['브릿지 자격(Bearer+Origin)', { ...good, 'content-type': 'application/json' }]]) {
    const r = await req('/api/shutdown', { method: 'POST', headers: h, body: '{}' }); ok(`/api/shutdown ${label} → 거절`, r.status === 403, r.status);
  }
  ok('/bridge/shutdown 없음', (await req('/bridge/shutdown?slug=sample', { method: 'POST', headers: good, body: '{}' })).status >= 400);
  ok('거절 뒤에도 앱 살아 있음', !c.app.stopped && (await req('/api/state', { headers: K })).status === 200);
  /* resolveConflictWithWeb: C1 만든 뒤 [웹 값으로] */
  c.W.hook.before = q => (q.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: '막음', code: 'X' } } : null);
  await c.pcEdit('c1', 'M002', PAST, '출석', 'v3-8a');
  await c.W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M002', status: '공결' }] } });
  await sleep(1300); c.W.hook.before = null; await c.pushed(); await c.app.syncNow();
  const cf = c.app.store.listConflicts({ limit: 50 }).find(x => x.key === `c1|M002|${PAST}` && x.field === 'status');
  /* 충돌 뒤 PC 가 그 칸을 다시 고침(엑셀) — 옛 충돌의 [웹 값으로] 가 새 수정을 덮는가 */
  await c.excel(rows => { c.attRow(rows, 'c1', 'M002', PAST)[6] = '결석'; }); await c.pushed();
  ok('충돌 뒤 PC 새 수정(결석) 반영', c.pcAtt('c1', 'M002', PAST)?.status === '결석' && c.srvAtt('c1', 'M002', PAST)?.status === '결석');
  const rw = await c.local('/api/conflicts/resolve', { id: cf?.id, 선택: 'web' }); await c.pushed();
  void ('   [웹 값으로]', rw.status, JSON.stringify(rw.json), ' → PC', c.pcAtt('c1', 'M002', PAST)?.status, '서버', c.srvAtt('c1', 'M002', PAST)?.status);
  ok('★ N2 옛 충돌 [웹 값으로] → 409 CONFLICT_STALE(문구)', rw.status === 409 && rw.json?.code === 'CONFLICT_STALE' && /다시 바뀌었습니다/.test(rw.json?.error || ''), rw);
  ok('[웹 값으로] 적용 → PC=서버', c.pcAtt('c1', 'M002', PAST)?.status === c.srvAtt('c1', 'M002', PAST)?.status);
  ok('옛 충돌의 [웹 값으로] 가 그 뒤 PC 수정(결석)을 경고 없이 덮지 않음', rw.status !== 200 || c.pcAtt('c1', 'M002', PAST)?.status === '결석', [rw.status, c.pcAtt('c1', 'M002', PAST)?.status]);
  /* 수업 이름 충돌의 [웹 값으로] */
  c.W.hook.before = q => (q.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: '막음', code: 'X' } } : null);
  await c.excel(rows => { rows.cls.find(x => x[0] === 'c2')[1] = 'PC수업명'; });
  await c.W.call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c2', name: '웹수업명', day: '수', time: '14:00', cap: 20 }] } });
  await sleep(1300); c.W.hook.before = null; await c.pushed(); await c.app.syncNow();
  const cn = c.app.store.listConflicts({ limit: 50 }).find(x => x.key === 'c2' && x.field === 'name');
  const rn = cn ? await c.local('/api/conflicts/resolve', { id: cn.id, 선택: 'web' }) : null;
  void ('   수업 이름 충돌', !!cn, rn?.status, JSON.stringify(rn?.json || {}).slice(0, 160));
  ok('수업 이름 충돌 [웹 값으로] 적용됨', rn?.status === 200 && c.app.store.getClass('c2')?.name === '웹수업명', [rn?.status, c.app.store.getClass('c2')?.name]);
  return c; };
S['9'] = async () => { const c = await boot(); section('9. 실제 프로세스: /api/shutdown 정상 종료');
  await c.app.stop();
  const p = spawn(process.execPath, [ROOT + '/agent/src/index.mjs', '--config', c.cfgFile], { cwd: ROOT + '/agent' }); let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); const done = new Promise(r => p.on('close', (code, sig) => r({ code, sig }))); opened.push({ close: async () => { if (p.exitCode === null && !p.killed) p.kill('SIGKILL'); } });
  ok('기동', !!(await until(() => out.includes('돌고 있습니다'), { timeout: 15000 })), out.slice(-300));
  const key = (await fs.readFile(path.join(path.dirname(c.cfgFile), 'pc-session.key'), 'utf8')).trim(); // 설치 스크립트처럼 같은 계정의 열쇠 파일
  const r = await fetch(`http://127.0.0.1:${c.conf.port}/api/shutdown`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${c.conf.port}`, 'x-tc-local-key': key }, body: '{}' }).then(x => x.json()).catch(e => ({ e: e.message }));
  const ex = await Promise.race([done, sleep(10000).then(() => 'timeout')]);
  ok('/api/shutdown → 종료 0·잠금 해제', r.ok && ex?.code === 0 && !existsSync(c.conf.db + '.lock'), [r, ex]);
  c.app = null; return c; };
S['done'] = async () => { section('done 경합(재집계 뒤·모드 전환 전 개입) + 재개');
  const W = await startWorker(); const { call, seed, env } = W;
  const holder = { app: null, close: async () => { await holder.app?.stop().catch(() => {}); await W.close(); } }; opened.push(holder);
  await seed('sample', { classes: [{ id: 'c1', name: '가상요가A', day: '수' }], members: [{ no: 'M001', name: '가나다' }], enrollments: [{ classId: 'c1', no: 'M001' }] });
  const root = await tmpRoot('done'); const conf = { mode: 'pc', institution: 'sample', db: path.join(root, '원본', 'sample.sqlite'), server: W.base, syncKey: W.insts.sample.key, backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort() };
  const cfg = path.join(root, 'c.json'); await fs.writeFile(cfg, JSON.stringify(conf));
  const code = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  /* (a) 모드 전환 전 개입 + (b) 기관 DB 마무리 1회 실패(503) → 재개 사이에 또 개입 */
  const orig = env.CONTROL.prepare; let fired = null;
  env.CONTROL.prepare = sql => { const st = orig(sql); if (/SET data_mode = 'pc',/.test(sql) && !fired) { const run = st.run.bind(st), bind = st.bind.bind(st); st.bind = (...a) => { bind(...a); return st; }; st.run = async () => { fired = await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '대면' } }); return run(); }; } return st; };
  const db = W.insts.sample.db; const ob = db.batch; let failed = 0, fired2 = null;
  db.batch = async stmts => { if (!failed && stmts.length >= 2 && /DELETE FROM absence_interventions/.test(stmts[0]?._sql || '') ) { failed++; fired2 = await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '보류' } }); throw new Error('D1 일시 오류'); } return ob(stmts); };
  const sp = db.prepare; db.prepare = sql => { const s = sp(sql); s._sql = sql; const b = s.bind.bind(s); s.bind = (...a) => { b(...a); return s; }; return s; };
  const r = await runCli(['--config', cfg, '--from-server', '--approval-code', code, '--commit']);
  void ('   CLI', r.code, JSON.stringify(r.json?.error || r.json?.steps?.server?.done), ' 끼어든', fired?.status, fired2?.status, 'batch 실패', failed);
  let r2 = r; if (r.code !== 0) { r2 = await runCli(['--config', cfg, '--from-server', '--approval-code', code, '--commit', '--resume-done']); void ('   재개', r2.code, (r2.err.slice(-200) + JSON.stringify(r2.json?.error || '')).replace(/\n/g, ' ')); }
  env.CONTROL.prepare = orig; db.batch = ob; db.prepare = sp;
  const app = await startPcApp({ configFile: cfg, log: quiet, syncOptions: SYNC, analysisSchedule: { enabled: false } }); holder.app = app;
  await until(() => app.store._one('SELECT COUNT(*) n FROM interventions').n >= (fired2 ? 2 : 1), { timeout: 8000 });
  const n = app.store._all('SELECT action FROM interventions').map(x => x.action);
  ok('201 받은 개입 모두 PC 에 도착', (!fired?.json?.ok || n.includes('대면')) && (!fired2?.json?.ok || n.includes('보류')), { n, f1: fired?.status, f2: fired2?.status });
  ok('서버 D1 개입 0', W.count('sample', 'absence_interventions') === 0, W.count('sample', 'absence_interventions'));
  await fs.rm(root, { recursive: true, force: true }); return null; };   /* 닫기는 holder(closeAll) */

/* ── 최종 검수(verifier-3) e5 — [전환 취소] 종단: 손실 0·권한·done 경합·재이행 원본 DB 거절(M2)·수업 삭제 대기(M3) ── */
const { issueSessionToken } = await import(ROOT + '/backend-base/worker/src/auth.js');
async function prepCancel() {
  const W = await startWorker(); opened.push({ close: () => W.close() }); const { call, seed, insts } = W;
  await seed('sample', { classes: [{ id: 'c1', name: '가상요가A', day: '수' }, { id: 'c2', name: '가상노래B', day: '수' }], members: [{ no: 'M001', name: '가나다' }, { no: 'M002', name: '라마바' }], enrollments: [{ classId: 'c1', no: 'M001' }, { classId: 'c1', no: 'M002' }, { classId: 'c2', no: 'M002' }] });
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }] } });
  const root = await tmpRoot('cancel');
  const conf = { mode: 'pc', institution: 'sample', db: path.join(root, '원본', 'sample.sqlite'), server: W.base, syncKey: insts.sample.key, backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort() };
  const cfg = path.join(root, 'c.json'); await fs.writeFile(cfg, JSON.stringify(conf));
  return { W, conf, cfg, root };
}
const srvAttW = (W, cid, no, d) => W.insts.sample.db._raw.prepare('SELECT a.status FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id WHERE e.class_id=? AND e.member_no=? AND a.session_date=?').get(cid, no, d)?.status ?? null;

S['cancelA'] = async () => { section('A. 전환 중 웹 저장 → 취소 → 손실 0');
  const { W, root } = await prepCancel(); const { call, count, getMode, outbox } = W;
  const st = await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} }); ok('start', st.status === 200);
  const w = [];
  w.push(await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M001', status: '공결' }] } }));
  w.push(await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M002', status: '' }] } }));
  w.push(await call('PUT', '/api/classes/c1/roster', { auth: 'adm:sample', body: { members: [{ name: '새사람' }], removes: [] } }));
  w.push(await call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c1', name: '가상요가A', day: '수', time: '11:00', place: '3층', cap: 9 }] } }));
  w.push(await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '대면' } }));
  w.push(await call('PUT', '/api/terms', { auth: 'adm:sample', body: { terms: [{ id: 't1', name: '가을', start: '2026-09-01', end: '2026-12-31', breaks: [] }] } }));
  w.push(await call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c2'] } }));
  void ('   전환 중 저장', w.map(x => x.status).join(','), ' 사건', outbox('sample').length, ' 종료대기', W.insts.sample.db._raw.prepare('SELECT COUNT(*) n FROM class_handover').get().n);
  const cn = await call('POST', '/api/admin/pc-mode/cancel', { auth: 'adm:sample', body: {} });
  ok('cancel 200·모드 server·설치 묶음 해제', cn.status === 200 && getMode('sample').data_mode === 'server' && !getMode('sample').pc_install_id, cn.json);
  ok('출결(새·지움) D1 그대로', srvAttW(W, 'c1', 'M001', TODAY) === '공결' && srvAttW(W, 'c1', 'M002', PAST) === null);
  ok('명단·수업·학기·개입 D1 그대로', W.insts.sample.db._raw.prepare("SELECT COUNT(*) n FROM members m JOIN enrollments e ON e.member_no=m.member_no WHERE e.class_id='c1'").get().n === 3 && W.insts.sample.db._raw.prepare("SELECT place FROM classes WHERE id='c1'").get()?.place === '3층' && count('sample', 'terms') === 1 && count('sample', 'absence_interventions') === 1);
  const c2 = W.insts.sample.db._raw.prepare("SELECT COUNT(*) n FROM classes WHERE id='c2'").get().n, ho = W.insts.sample.db._raw.prepare('SELECT COUNT(*) n FROM class_handover').get().n;
  void (`   전환 중 삭제한 c2: classes ${c2} · class_handover ${ho}`);
  ok('전환 중 웹 삭제 요청(c2) 이 취소 뒤 설명 가능한 상태(삭제됨 또는 종료대기 없음)', ho === 0, { c2, ho });
  const g = await call('GET', '/api/classes', { auth: 'adm:sample' }); ok('취소 뒤 웹 조회 200', g.status === 200);
  const after = await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M001', status: '출석' }] } });
  ok('취소 뒤 server 모드 저장 200·사건 없음', after.status === 200 && outbox('sample').length === 0, outbox('sample').length);
  const iv = await call('GET', `/api/interventions?date=${TODAY}`, { auth: 'adm:sample' }); ok('개입 조회 server(대행 아님)', iv.json?.source !== 'pc' && iv.json?.items?.length === 1, iv.json);
  const re = await call('POST', '/api/admin/pc-mode/cancel', { auth: 'adm:sample', body: {} }); ok('server 에서 cancel → 409 NOT_MIGRATING', re.status === 409 && re.json?.code === 'NOT_MIGRATING', re.json);
  await fs.rm(root, { recursive: true, force: true }); return null; };
S['cancelB'] = async () => { section('B. 권한');
  const { W, root } = await prepCancel(); const { call, env, insts, getMode } = W;
  await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} });
  const inv = await call('POST', '/api/institution/members', { auth: 'adm:sample', body: { email: 'staff@sample-test.or.kr', role: 'user' } });
  const staff = await issueSessionToken(env, { email: 'staff@sample-test.or.kr', name: '직원', provider: 'test' });
  const rs = await call('POST', '/api/admin/pc-mode/cancel', { headers: { Authorization: 'Bearer ' + staff }, body: {} });
  void ('   직원 초대', inv.status, '취소 시도', rs.status, rs.json?.code);
  ok('직원 → 거절', rs.status === 401 || rs.status === 403, rs.status);
  const rStart = await call('POST', '/api/admin/pc-mode/start', { headers: { Authorization: 'Bearer ' + staff }, body: {} }); ok('직원 start → 거절', rStart.status === 401 || rStart.status === 403);
  const rm = await call('POST', '/api/admin/pc-mode/cancel', { auth: 'adm:demo', body: {} });
  ok('다른 기관 관리자 → 자기 기관만(409)·sample 그대로', rm.status === 409 && getMode('sample').data_mode === 'pc-migrating', [rm.status, rm.json?.code]);
  const rk = await call('POST', '/api/admin/pc-mode/cancel', { auth: 'pc:sample', body: {} }); ok('동기화 키 → 거절', rk.status === 401 || rk.status === 403, rk.status);
  const rn = await call('POST', '/api/admin/pc-mode/cancel', { body: {} }); ok('무인증 → 401', rn.status === 401, rn.status);
  await fs.rm(root, { recursive: true, force: true }); return null; };
S['cancelCD'] = async () => { section('C. done 과 취소 경합 → 취소가 이김 · PC 처리');
  const { W, cfg, conf, root } = await prepCancel(); const { call, env, count, getMode } = W;
  const code = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '대면' } });
  const orig = env.CONTROL.prepare; let fired = null;
  env.CONTROL.prepare = sql => { const st = orig(sql); if (/SET data_mode = 'pc',/.test(sql) && !fired) { const run = st.run.bind(st), bind = st.bind.bind(st); st.bind = (...a) => { bind(...a); return st; }; st.run = async () => { fired = await call('POST', '/api/admin/pc-mode/cancel', { auth: 'adm:sample', body: {} }); return run(); }; } return st; };
  const r = await runCli(['--config', cfg, '--from-server', '--approval-code', code, '--commit']);
  env.CONTROL.prepare = orig;
  void ('   취소', fired?.status, ' CLI', r.code, JSON.stringify(r.json?.error || {}).slice(0, 200));
  ok('취소 200 · 모드 server', fired?.status === 200 && getMode('sample').data_mode === 'server');
  ok('CLI 실패(migration_cancelled)', r.code !== 0 && r.json?.error?.code === 'migration_cancelled', r.json?.error);
  ok('서버 개입 지워지지 않음', count('sample', 'absence_interventions') === 1, count('sample', 'absence_interventions'));
  const st = openStore(conf.db, 'sample', { readOnly: true }); const ba = st.getMeta('bootstrap_at'), pend = st.getMeta('bootstrap_done_pending'); st.close();
  ok('PC 원본 bootstrap_at 없음·미확정 표식 없음', !ba && !pend, { ba, pend });
  const { startPcApp } = await import(ROOT + '/agent/src/pc/app/index.mjs');
  const app = await startPcApp({ configFile: cfg, log: { log() {}, warn() {}, error() {} }, listen: false, analysisSchedule: { enabled: false } });
  ok('PC 앱은 준비 전 화면(동기화 안 함)', app.mode === 'setup', app.mode); await app.stop();

  section('D. 취소 뒤 서버 모드에서 바뀐 것 → 재전환에 같은 원본 DB 재사용');
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M002', status: '' }] } });   /* 서버에서 지움 */
  await call('PUT', '/api/classes/c1/roster', { auth: 'adm:sample', body: { members: [], removes: ['M001'] } });
  await call('DELETE', '/api/interventions/1', { auth: 'adm:sample' });
  const code2 = (await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const r2 = await runCli(['--config', cfg, '--from-server', '--approval-code', code2, '--commit']);
  void ('   재이행(같은 DB)', r2.code, JSON.stringify(r2.json?.error || r2.json?.steps?.server?.done));
  ok('★ M2 재이행이 취소된 전환의 원본 DB 를 거절(새 파일 요구)', r2.code !== 0 && r2.json?.error?.code === 'db_from_cancelled' && /새 원본 DB 파일/.test(r2.json?.error?.message || ''), r2.json?.error);
  const cfg3 = path.join(root, 'c3.json'); await fs.writeFile(cfg3, JSON.stringify({ ...conf, db: path.join(root, '원본2', 'sample.sqlite') }));
  const r3 = await runCli(['--config', cfg3, '--from-server', '--approval-code', code2, '--commit']);
  ok('새 원본 DB 파일로는 이행 성공', r3.code === 0, r3.err.slice(-300) + JSON.stringify(r3.json?.error || ''));
  const s3 = openStore(path.join(root, '원본2', 'sample.sqlite'), 'sample', { readOnly: true });
  const stale = s3.getAttendance('c1', 'M002', PAST), enr = s3.getEnrollment('c1', 'M001'), iv = s3._one('SELECT COUNT(*) n FROM interventions WHERE deleted_at IS NULL').n; s3.close();
  ok('새 DB: 서버에서 지운 출결 없음·등록 inactive·지운 개입 없음', (!stale || stale.deleted_at) && enr?.status === 'inactive' && iv === 0, { stale, enr: enr?.status, iv });
  await fs.rm(root, { recursive: true, force: true }); return null; };

S['cancelHandover'] = async () => { section('A2. 전환 중 수업 삭제 요청 → 취소 → 대기 지움·안내용 목록·그 수업 계속 사용');
  const W = await startWorker(); opened.push({ close: () => W.close() }); const { call, seed } = W;
  await seed('sample', { classes: [{ id: 'c2', name: '가상노래B', day: '수' }], members: [{ no: 'M002', name: '라마바' }], enrollments: [{ classId: 'c2', no: 'M002' }] });
  await call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} });
  const d0 = await call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c2'] } }); ok('전환 중 삭제 요청 200', d0.status === 200, d0.json);
  const cn = await call('POST', '/api/admin/pc-mode/cancel', { auth: 'adm:sample', body: {} });
  ok('★ M3 취소 응답 cancelledHandovers=[c2]·대기 0', JSON.stringify(cn.json?.cancelledHandovers) === '["c2"]' && W.insts.sample.db._raw.prepare('SELECT COUNT(*) n FROM class_handover').get().n === 0, cn.json);
  const att = await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c2', roundNo: E.roundNoOfDate(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M002', status: '출석' }] } });
  const iv = await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c2', memberNo: 'M002', sessionDate: TODAY, action: '대면' } });
  const ed = await call('PUT', '/api/classes', { auth: 'adm:sample', body: { classes: [{ id: 'c2', name: '가상노래B2', day: '수', time: '10:00', cap: 5 }] } });
  ok('취소 뒤 그 수업 출결·개입·수정 200', att.status === 200 && iv.json?.ok === true && ed.status === 200, [att.status, iv.status, ed.status]);
  const del = await call('PUT', '/api/classes', { auth: 'adm:sample', body: { deletes: ['c2'] } });
  ok('다시 삭제하면 server 모드대로 바로 삭제', del.status === 200 && W.insts.sample.db._raw.prepare("SELECT COUNT(*) n FROM classes WHERE id='c2'").get().n === 0, del.json);
  return null; };

/* ── 표적 재검수(verifier-3) e6 — 새 원본 파일(--db)로 이행하면 설정 db 도 새 파일로(X1) · --mark-bootstrapped 거절 ── */
async function prepE6() {
  const W = await startWorker(); opened.push({ close: () => W.close() }); const { call, seed, insts } = W;
  await seed('sample', { classes: [{ id: 'c1', name: '가상요가A', day: '수' }], members: [{ no: 'M001', name: '가나다' }, { no: 'M002', name: '라마바' }], enrollments: [{ classId: 'c1', no: 'M001' }, { classId: 'c1', no: 'M002' }] });
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M001', status: '출석' }, { memberNo: 'M002', status: '결석' }] } });
  const root = await tmpRoot('e6');
  const conf = { mode: 'pc', institution: 'sample', db: path.join(root, '원본', 'sample.sqlite'), server: W.base, syncKey: insts.sample.key, backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: 'https://web.example/sample', port: await freePort() };
  const cfg = path.join(root, 'c.json'); await fs.writeFile(cfg, JSON.stringify(conf));
  return { W, conf, cfg, root };
}
S['e6newCode'] = async () => { section('2');
  const { W, conf, cfg, root } = await prepE6();
  const code = (await W.call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  W.hook.before = req => (req.url.includes('part=attendance') ? { status: 500, body: { ok: false, error: '끊김', code: 'X' } } : null);
  await runCli(['--config', cfg, '--from-server', '--approval-code', code, '--commit']); W.hook.before = null;
  const code2 = (await W.call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const r = await runCli(['--config', cfg, '--from-server', '--approval-code', code2, '--commit']);
  void ('   새 코드·같은 DB:', r.code, r.json?.error?.code || 'ok');
  ok('새 코드면 같은 DB 거절 — 손실 없음, 새 파일로 다시', r.code !== 0 && r.json?.error?.code === 'db_from_other_attempt', r.json?.error);
  const mk = await runCli(['--config', cfg, '--mark-bootstrapped', '--commit']);
  ok('★ X1 done 을 보낸 적 없는(받다 만) DB 는 --mark-bootstrapped 거절', mk.code !== 0 && mk.json?.error?.code === 'mark_refused', mk.json?.error);
  const newDb = path.join(root, '원본2', 'sample.sqlite');
  const r3 = await runCli(['--config', cfg, '--db', newDb, '--from-server', '--approval-code', code2, '--commit']);
  ok('새 파일로 이행 성공', r3.code === 0 && W.getMode('sample').data_mode === 'pc', r3.json?.error);
  const c = JSON.parse(await fs.readFile(cfg, 'utf8'));
  void ('   설정 db =', c.db === newDb ? '새 파일' : c.db === conf.db ? '옛 파일(!)' : c.db);
  const app = await startPcApp({ configFile: cfg, log: quiet, listen: false, analysisSchedule: { enabled: false }, syncOptions: { longPollSeconds: 1, operatingHours: [0, 24], autoRetentionCheck: false, log: quiet } });
  ok('★ X1 설정 db = 새 파일 · 다른 키 보존', c.db === newDb && !!c.backupKey && !!c.pcInstallId && c.syncKey === conf.syncKey, { db: c.db });
  ok('★ X1 설정 파일에 BOM 없음', (await fs.readFile(cfg))[0] !== 0xef);
  ok('앱이 새 원본으로 ready(설정이 새 파일을 가리킴)', app.mode === 'ready', [app.mode, app.ready?.reason, c.db === newDb]);
  await app.stop(); await fs.rm(root, { recursive: true, force: true }); return null; };
S['e6cancelNewFile'] = async () => { section('3');
  const { W, conf, cfg, root } = await prepE6();
  const code = (await W.call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  await runCli(['--config', cfg, '--from-server', '--approval-code', code]);  /* dry-run 만 하고 */
  W.hook.before = req => (req.url.includes('part=members') ? { status: 500, body: { ok: false, error: '끊김', code: 'X' } } : null);
  await runCli(['--config', cfg, '--from-server', '--approval-code', code, '--commit']); W.hook.before = null;  /* 일부 받다 중단 */
  await W.call('POST', '/api/admin/pc-mode/cancel', { auth: 'adm:sample', body: {} });
  await W.call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(PAST), sessionDate: PAST, rows: [{ memberNo: 'M002', status: '' }] } });
  const code2 = (await W.call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json.approvalCode;
  const rOld = await runCli(['--config', cfg, '--from-server', '--approval-code', code2, '--commit']);
  ok('옛 DB(취소 전 받다 만 것) 거절', rOld.code !== 0 && ['db_from_other_attempt', 'db_from_cancelled', 'db_not_empty'].includes(rOld.json?.error?.code), rOld.json?.error);
  const mk = await runCli(['--config', cfg, '--mark-bootstrapped', '--commit']);
  ok('★ X1 취소된 전환의 DB 는 --mark-bootstrapped 거절', mk.code !== 0 && mk.json?.error?.code === 'mark_refused', mk.json?.error);
  const newDb = path.join(root, '원본2', 'sample.sqlite');
  const r = await runCli(['--config', cfg, '--db', newDb, '--from-server', '--approval-code', code2, '--commit']);
  ok('새 파일 이행 성공', r.code === 0, r.json?.error || r.err.slice(-300));
  const s = openStore(newDb, 'sample', { readOnly: true }); const a = s.getAttendance('c1', 'M002', PAST); s.close();
  ok('서버에서 지운 출결 되살아나지 않음', !a, a);
  const c = JSON.parse(await fs.readFile(cfg, 'utf8'));
  const app = await startPcApp({ configFile: cfg, log: quiet, listen: false, analysisSchedule: { enabled: false }, syncOptions: { longPollSeconds: 1, operatingHours: [0, 24], autoRetentionCheck: false, log: quiet } });
  ok('앱 ready·설정이 새 DB', app.mode === 'ready' && c.db === newDb, [app.mode, app.ready?.reason, c.db]);
  ok('서버 설치 묶음 = 설정 pcInstallId', W.getMode('sample').pc_install_id === c.pcInstallId, [W.getMode('sample').pc_install_id, c.pcInstallId]);
  await app.stop(); await fs.rm(root, { recursive: true, force: true }); return null; };

/* D1(verifier-3 g4 편입) — 오래된 백업으로 --restore-backup --use 하면 그 뒤 웹 개입(서버가 ack 뒤 지움)·PC 엑셀 수정이 사라졌다.
   이제: 뒤처진 백업은 기본 거절(사라질 줄 수·더 새 백업 제안) · --accept-loss 때만 진행(사실대로 경고) · 원본 DB 를 못 여는 재해 복구는 최신 백업이면 통과. */
const restoreCli = args => new Promise(res => { const p = spawn(process.execPath, [ROOT + '/agent/src/index.mjs', ...args], { cwd: ROOT + '/agent' }); let o = '', e = ''; p.stdout.on('data', d => { o += d; }); p.stderr.on('data', d => { e += d; }); p.on('close', code => { let j = null; try { j = JSON.parse(o); } catch {} res({ code, o, e, j }); }); });
S['g4restore'] = async () => { const c = await boot(); section('D1. 뒤처진 백업 복원 거절'); const { call } = c.W;
  await c.app.withLock(() => c.app.backup.backupNow());
  const list = async () => (await fs.readdir(c.conf.backupDirectory)).filter(f => f.endsWith('.tcbackup')).sort();
  const old = path.join(c.conf.backupDirectory, (await list()).pop());
  await sleep(1100);
  await call('PUT', '/api/attendance', { auth: 'adm:sample', body: { classId: 'c1', roundNo: R(TODAY), sessionDate: TODAY, rows: [{ memberNo: 'M001', status: '공결' }] } });
  await call('POST', '/api/interventions', { auth: 'adm:sample', body: { classId: 'c1', memberNo: 'M001', sessionDate: TODAY, action: '대면' } });
  await until(() => c.pcAtt('c1', 'M001', TODAY)?.status === '공결' && c.app.store._one("SELECT COUNT(*) n FROM interventions WHERE action='대면'").n === 1, { timeout: 15000 });
  await c.excel(rows => { c.attRow(rows, 'c2', 'M003', PAST)[6] = '결석'; }); await c.pushed();
  await until(() => c.W.state('sample').last_ack_seq === c.W.state('sample').head_seq, { timeout: 15000 });
  ok('웹 개입 사건은 ack 뒤 서버 대기열에서 지워짐(그래서 복원본으로 다시 못 받음)', !c.W.outbox('sample').some(o => o.kind?.startsWith('intervention')), c.W.outbox('sample').map(o => o.kind));
  await sleep(1100); await c.app.withLock(() => c.app.backup.backupNow());
  await c.app.stop();
  const newest = path.join(c.conf.backupDirectory, (await list()).pop());  /* 종료 때도 백업을 남긴다 — 멈춘 뒤의 마지막 파일 */
  const serverAck = c.W.state('sample').last_ack_seq;

  const to1 = path.join(c.root, '원본', 'sample-옛복원.sqlite');
  let r = await restoreCli(['--restore-backup', old, '--to', to1, '--config', c.cfgFile, '--use']);
  ok('뒤처진 백업 → 기본 거절(종료 4·backup_behind)', r.code === 4 && r.j?.error?.code === 'backup_behind', r.j || r.e);
  ok('사라질 자료를 종류별 건수로(개입 기록·출결)', r.j?.loss?.byKind?.['개입 기록'] >= 1 && r.j?.loss?.byKind?.['출결'] >= 2, r.j?.loss);
  ok('더 새 백업을 제안', r.j?.suggestion?.file === newest && /--accept-loss/.test(r.j?.error?.message), r.j?.suggestion);
  ok('거절 때 복원 파일 안 남기고 설정 db 그대로', !existsSync(to1) && JSON.parse(await fs.readFile(c.cfgFile, 'utf8')).db === c.conf.db);

  const to2 = path.join(c.root, '원본', 'sample-손실감수.sqlite');
  r = await restoreCli(['--restore-backup', old, '--to', to2, '--config', c.cfgFile, '--accept-loss']);
  ok('--accept-loss 면 진행', r.code === 0 && r.j?.ok && r.j?.acceptedLoss === true && existsSync(to2), r.j || r.e);
  ok('안내가 사실대로(사라지는 건수·ack 된 사건 못 받음) — "백업 뒤 서버 사건은 다시 받습니다" 문구 없음',
    /개입 기록 \d+/.test(r.j?.warning || '') && /다시 받을 수 없습니다/.test(r.j?.warning || '') && !/백업 뒤 서버 사건은 다시 받습니다/.test(r.o) && r.j?.lastSeq < serverAck, { w: r.j?.warning, next: r.j?.next, lastSeq: r.j?.lastSeq, serverAck });
  /* R1 — 한 덩어리로 "다시 못 받는다" 고 하지 않고 셋으로 나눈다: 웹 개입(지워짐) · PC 엑셀 변경(어긋남) · 그 밖의 웹 변경(다시 받음) */
  ok('★ R1 손실 구분 — 웹 개입 1건은 "다시 받을 수 없음", PC 변경은 "어긋남", 나머지 웹 변경은 "다시 받습니다"',
    r.j?.loss?.webGone?.['개입 기록'] === 1 && r.j?.loss?.pcChanges >= 1 && r.j?.loss?.other >= 1
    && /웹에서 받은 개입 기록 1건은 서버가 확인 즉시 지워 다시 받을 수 없습니다/.test(r.j?.warning) && /서버와 어긋납니다/.test(r.j?.warning) && /다시 받습니다/.test(r.j?.warning), { loss: r.j?.loss, w: r.j?.warning });

  const lostCfg = path.join(c.root, 'lost.json');
  await fs.writeFile(lostCfg, JSON.stringify({ ...JSON.parse(await fs.readFile(c.cfgFile, 'utf8')), db: path.join(c.root, '원본', '없어진.sqlite') }));
  r = await restoreCli(['--restore-backup', old, '--to', path.join(c.root, 'd1.sqlite'), '--config', lostCfg]);
  ok('재해(원본 없음) + 옛 백업 → 더 새 백업 제안하며 거절', r.code === 4 && r.j?.suggestion?.file === newest && r.j?.comparedWith?.status === 'missing', r.j || r.e);
  await fs.writeFile(path.join(c.root, '원본', '깨진.sqlite'), 'not a database');
  await fs.writeFile(lostCfg, JSON.stringify({ ...JSON.parse(await fs.readFile(lostCfg, 'utf8')), db: path.join(c.root, '원본', '깨진.sqlite') }));
  r = await restoreCli(['--restore-backup', newest, '--to', path.join(c.root, 'd2.sqlite'), '--config', lostCfg]);
  ok('재해(원본 손상) + 최신 백업 → 막지 않음(경고만)', r.code === 0 && r.j?.comparedWith?.status === 'unreadable' && /열 수 없어/.test(r.j?.warning || ''), r.j || r.e);

  const to3 = path.join(c.root, '원본', 'sample-최신복원.sqlite');
  r = await restoreCli(['--restore-backup', newest, '--to', to3, '--config', c.cfgFile, '--use']);
  ok('최신 백업 → 손실 0 · 그대로 통과(--use)', r.code === 0 && r.j?.used && r.j?.loss?.total === 0 && !r.j?.warning, r.j || r.e);
  await c.start(); await sleep(1500); await c.app.syncNow(); await sleep(500);
  ok('최신 복원 원본: 웹 출결·웹 개입·PC 엑셀 수정 모두 있음', c.pcAtt('c1', 'M001', TODAY)?.status === '공결' && c.app.store._one("SELECT COUNT(*) n FROM interventions WHERE action='대면'").n === 1 && c.pcAtt('c2', 'M003', PAST)?.status === '결석',
    [c.pcAtt('c1', 'M001', TODAY)?.status, c.pcAtt('c2', 'M003', PAST)?.status]);

  /* R1 — 안내가 실제와 맞는지: 옛 백업을 --accept-loss --use 로 쓰고 켜 본다. 안내대로 웹 출결은 다시 받고(서버 보관 14일),
     웹 개입은 없고(서버가 ack 즉시 지움), PC 엑셀 수정은 없다(서버가 되돌려 보내지 않음). */
  await c.app.stop();
  const to4 = path.join(c.root, '원본', 'sample-옛백업사용.sqlite');
  r = await restoreCli(['--restore-backup', old, '--to', to4, '--config', c.cfgFile, '--accept-loss', '--use']);
  ok('R1 옛 백업 --accept-loss --use 진행', r.code === 0 && r.j?.used && r.j?.acceptedLoss, r.j || r.e);
  await c.start(); await sleep(1500); await c.app.syncNow(); await sleep(500);
  const st = { web: c.pcAtt('c1', 'M001', TODAY)?.status, iv: c.app.store._one("SELECT COUNT(*) n FROM interventions WHERE action='대면'").n, pc: c.pcAtt('c2', 'M003', PAST)?.status, srv: c.srvAtt('c2', 'M003', PAST)?.status };
  ok('★ R1 안내 = 실제: 웹 출결 다시 받음 · 웹 개입 없음 · PC 엑셀 수정 없음(서버는 결석 — 어긋남)', st.web === '공결' && st.iv === 0 && st.pc !== '결석' && st.srv === '결석', st);
  return c; };
