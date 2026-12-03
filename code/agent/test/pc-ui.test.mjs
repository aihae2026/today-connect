// PC 원본 프로그램(pc-ui) 시험 — 진입점 수명주기·단일 인스턴스·화면 API·브릿지 가드·준비 전 화면·분석 자동 제출·설정.
//   ★ 실제 서버에 닿지 않는다. 부록 C 모양의 가짜 서버(node:http, 127.0.0.1)와 임시 폴더의 실제 SQLite 원본으로 돈다.
//   ★ 시험 데이터의 이름·번호는 실존하지 않는 대역이다.
//   실행: cd agent && node --test test/pc-ui*.test.mjs   (변이 검사: PC_APP_SRC=<복사본 src/pc/app 폴더>)
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = process.env.PC_APP_SRC ? pathToFileURL(path.resolve(process.env.PC_APP_SRC) + '/').href : new URL('../src/pc/app/', import.meta.url).href;
const { startPcApp } = await import(APP + 'index.mjs');
const { normalizePcConfig, loadPcConfig, bridgeConfOf } = await import(APP + 'config.mjs');
const { checkAutoAnalysis, dueMonth, META_AUTO_MONTH } = await import(APP + 'analysis-schedule.mjs');
const { acquireLock } = await import(APP + 'lock.mjs');
const { FILE_LOCKED_TEXT } = await import(APP + 'web.mjs');
const { openStore } = await import('../src/pc/store/index.mjs');
const { loadXlsx, FILES } = await import('../src/pc/excel/index.mjs');
const X = loadXlsx();

const SYNC_KEY = 'tcsync_pcui_test_key';
const ORIGIN = 'https://institution.example';
const quiet = { log() {}, warn() {}, error() {} };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, { timeout = 8000, step = 20, what = '조건' } = {}) {
  const end = Date.now() + timeout;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`${what} 을(를) 기다리다 시간 초과`); await sleep(step); }
}
async function freePort() {
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
}

/** 부록 C 모양 가짜 서버(필요한 만큼만). srv.st 로 들여다본다. */
async function fakeServer(t) {
  const st = { seq: 0, events: [], acks: [], pushes: [], requests: [], auths: new Set(), waiters: [] };
  const json = (res, code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b ? JSON.parse(b) : {})); });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    st.requests.push({ method: req.method, path: u.pathname, at: Date.now() }); st.auths.add(req.headers.authorization);
    if (req.headers.authorization !== `Bearer ${SYNC_KEY}`) return json(res, 401, { error: 'key', code: 'SYNC_KEY' });
    if (st.ipBlock) return json(res, 403, { ok: false, code: 'IP_NOT_ALLOWED', error: '이 기관은 등록된 WiFi 에서만 쓸 수 있습니다 — 기관 관리자에게 문의해 주십시오.' }); // ★ 접속 IP 고정
    if (u.pathname === '/api/pc/inbox') {
      const after = Number(u.searchParams.get('after')), wait = Number(u.searchParams.get('wait'));
      const pick = () => st.events.filter(e => e.seq > after);
      if (!pick().length && wait > 0) await new Promise(r => { const tm = setTimeout(r, Math.min(wait, 1) * 200); st.waiters.push(() => { clearTimeout(tm); r(); }); });
      const evs = pick();
      return json(res, 200, { ok: true, events: evs, nextAfter: evs.length ? evs.at(-1).seq : after, headSeq: st.seq, queries: [] });
    }
    if (u.pathname === '/api/pc/ack') { const b = await read(req); st.acks.push(b); return json(res, 200, { ok: true, lastAckSeq: b.upTo }); }
    if (u.pathname === '/api/pc/push') {
      const b = await read(req); st.pushes.push(b);
      return json(res, 200, { ok: true, results: b.ops.map(o => ({ opId: o.opId, status: 'applied', serverRev: 5 })), inbox: { events: [], nextAfter: b.after } });
    }
    if (u.pathname === '/api/pc/reply') { await read(req); return json(res, 200, { ok: true }); }
    if (u.pathname === '/api/pc/retention/proposal') return json(res, 200, { ok: true, proposalId: null, buckets: [] });
    if (u.pathname === '/api/pc/analysis/context') return json(res, 503, { ok: false, error: '시험 서버', code: 'ANALYSIS_DOWN' });
    return json(res, 404, { ok: false, error: 'no route', code: 'NOT_FOUND' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r); }));
  const add = (kind, key, payload = {}) => { const seq = ++st.seq; st.events.push({ seq, opId: `op-${seq}`, kind, key, payload, createdAt: new Date().toISOString() }); for (const w of st.waiters.splice(0)) w(); return seq; };
  return { st, base: `http://127.0.0.1:${server.address().port}`, add };
}

/** 임시 폴더 + 설정 파일 + (선택) 이행을 마친 원본 DB. */
async function fixture(t, { server, bootstrapped = true, createDb = true, confPatch = {}, port } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pcui-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const db = path.join(root, '원본', 'inst-a.sqlite');
  const conf = { mode: 'pc', institution: 'inst-a', institutionName: '시험기관', db, server: server?.base || 'http://127.0.0.1:9', syncKey: SYNC_KEY,
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: `${ORIGIN}/inst-a`, port: port || await freePort(), ...confPatch };
  const file = path.join(root, 'config.json');
  await fs.writeFile(file, JSON.stringify(conf));
  if (createDb) {
    const st = openStore(db, 'inst-a');
    st.putTerms({ terms: [{ id: 't1', name: '시험학기', start: '2026-01-01', end: '2099-12-31', breaks: [] }], classOverrides: {} });
    st.upsertClass({ id: 'k1', name: '노래교실', day: '월', recurrence: 'weekly', time: '10:00', place: '', tch: '', mgr: '', cap: 10 }, { source: 'bootstrap' });
    st.upsertMember({ memberNo: '000123', name: '가나다' }, { source: 'bootstrap' });
    st.upsertMember({ memberNo: '000124', name: '라마바' }, { source: 'bootstrap' });
    st.upsertEnrollment({ classId: 'k1', memberNo: '000123', status: 'active' }, { source: 'bootstrap', effective: '2026-01-01' });
    st.upsertEnrollment({ classId: 'k1', memberNo: '000124', status: 'active' }, { source: 'bootstrap', effective: '2026-01-01' });
    st.setAttendance({ classId: 'k1', memberNo: '000123', sessionDate: '2026-09-07', status: '출석', recordedBy: 'b' }, { source: 'bootstrap' });
    st.setAttendance({ classId: 'k1', memberNo: '000124', sessionDate: '2026-09-07', status: '결석', recordedBy: 'b' }, { source: 'bootstrap' });
    if (bootstrapped) st.setMeta('bootstrap_at', '2026-10-01T00:00:00Z');
    st.close();
  }
  return { root, db, file, conf };
}
const FAST = { longPollSeconds: 1, minPollGapMs: 5, minBackoffMs: 20, maxBackoffMs: 50, operatingHours: [0, 24], autoRetentionCheck: false };
async function start(t, f, extra = {}) {
  const app = await startPcApp({ configFile: f.file, log: quiet, syncOptions: FAST, analysisSchedule: { initialDelayMs: 3600e3 }, ...extra });
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${app.conf.port}`;
  /* 같은 계정의 스크립트처럼 화면 세션 열쇠(session.mjs)를 붙이고, POST 는 브라우저처럼 Origin 을 싣는다. */
  const api = async (p, body, headers = {}) => {
    headers = { 'x-tc-local-key': app.auth.key, ...headers };
    const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { app, base, api };
}
const backupFiles = async dir => (await fs.readdir(dir).catch(() => [])).filter(n => n.endsWith('.tcbackup'));

// ─────────────────────────────────────────────────────────────────────────
test('수명주기 — 시작: 저장소→백업→동기화(poll·ack)→화면, 종료: 동기화 stop→백업 flush→저장소 close→잠금 해제', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const errors = [];
  const { app, api } = await start(t, f, { backupOptions: { debounceMs: 3600e3 }, log: { ...quiet, error: (...a) => errors.push(a.join(' ')) } });
  assert.equal(app.mode, 'ready');
  assert.ok(existsSync(f.db + '.lock'), '단일 인스턴스 잠금 파일');
  await until(() => app.sync.status().lastPollAt, { what: '첫 poll' });
  assert.ok(srv.st.requests.some(r => r.path === '/api/pc/inbox'));
  assert.ok([...srv.st.auths].every(a => a === `Bearer ${SYNC_KEY}`), '동기화 키 Bearer');
  /* 웹에서 사건 → 반영 → 백업 → ack(백업 뒤에만) */
  srv.add('conflict.notice', 'k1|000123|2026-09-07', { field: 'status', pcValue: '출석', webValue: '결석' });
  await until(() => srv.st.acks.length, { what: 'ack' });
  assert.equal(srv.st.acks[0].upTo, 1);
  assert.ok(srv.st.acks[0].backupAt, 'ack 에 백업 시각');
  assert.equal((await backupFiles(f.conf.backupDirectory)).length >= 1, true, 'ack 전에 백업 파일');
  const st = (await api('/api/state')).body;
  assert.equal(st.준비, true); assert.equal(st.동기화.미확인, 0); assert.ok(st.동기화.마지막ack);
  /* 종료 flush: 예약만 된 백업(디바운스 1시간)이 종료 때 실행돼야 한다 */
  const before = (await backupFiles(f.conf.backupDirectory)).length;
  app.backup.schedule();
  await sleep(5);
  await app.stop();
  assert.equal((await backupFiles(f.conf.backupDirectory)).length, before + 1, '★ 종료 때 예약된 백업을 flush');
  assert.equal(app.store.isOpen, false, '저장소 닫힘');
  assert.equal(existsSync(f.db + '.lock'), false, '잠금 해제');
  const n = srv.st.requests.length, e0 = errors.length; await sleep(450);   /* 가짜 서버 롱폴(최대 200ms)보다 길게 */
  assert.equal(srv.st.requests.length, n, '종료 뒤 서버 요청 없음');
  assert.equal(errors.length, e0, `종료 뒤 동기화 루프가 닫힌 저장소를 붙잡고 돌지 않는다: ${errors.slice(e0, e0 + 2).join(' / ')}`);
  await assert.rejects(fetch(`http://127.0.0.1:${app.conf.port}/api/state`), '화면 닫힘');
});

test('단일 인스턴스 — 같은 원본 두 번째 실행은 거절(running), 포트가 막히면 PORT_IN_USE 로 멈추고 잠금을 남기지 않는다', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  await start(t, f);
  await assert.rejects(startPcApp({ configFile: f.file, log: quiet, syncOptions: FAST }), e => e.code === 'running');
  /* 다른 원본, 같은 포트 → 화면을 못 열고 정리 */
  const g = await fixture(t, { server: srv, port: f.conf.port });
  const before = srv.st.requests.length;
  await assert.rejects(startPcApp({ configFile: g.file, log: quiet, syncOptions: FAST }), e => e.code === 'PORT_IN_USE');
  assert.equal(existsSync(g.db + '.lock'), false, '실패하면 잠금 해제');
  /* 죽은 pid 의 잔재 잠금은 치우고 잡는다 */
  const lockFile = path.join(g.root, 'x.lock');
  await fs.writeFile(lockFile, JSON.stringify({ pid: 999999 }));
  const l = await acquireLock(lockFile, { isAlive: () => false }); await l.release();
  await assert.rejects(acquireLock(f.db + '.lock'), e => e.code === 'running', '살아 있는 pid 는 거절');
  assert.ok(srv.st.requests.length >= before);
});

test('화면 API — 상태(키 미노출)·로컬 가드·충돌 선택·삭제 대기(유지=되살림 push / 삭제 / 나중에)', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const { app, api, base } = await start(t, f);
  let s = (await api('/api/state')).body;
  assert.equal(s.mode, 'pc'); assert.match(s.연결코드, /^\d{1,5}\.[A-Za-z0-9_-]{43}$/, '웹 pcConnect 형식');
  const raw = JSON.stringify(s);
  assert.ok(!raw.includes(SYNC_KEY), '동기화 키 미노출');
  const cfg = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.ok(cfg.backupKey && !raw.includes(cfg.backupKey), '백업 키 미노출');
  assert.equal((await fetch(base + '/api/state', { headers: { Origin: 'https://evil.example' } })).status, 403, '다른 출처 차단');
  assert.equal((await api('/api/sync', {}, { Origin: 'https://evil.example' })).status, 403);

  /* 충돌 */
  srv.add('conflict.notice', 'k1|000123|2026-09-07', { field: 'status', pcValue: '출석', webValue: '결석' });
  /* 삭제 대기: 지난 날짜 출결을 웹에서 지움 → 이 PC 에 묻는다 */
  srv.add('attendance.clear', 'k1|000123|2026-09-07', {});
  srv.add('attendance.clear', 'k1|000124|2026-09-07', {});
  s = await until(async () => { const b = (await api('/api/state')).body; return b.삭제대기.length === 2 && b.충돌.length ? b : null; }, { what: '삭제 대기 2건' });
  const c = s.충돌[0];
  assert.equal(c.이름, '가나다'); assert.equal(c.수업명, '노래교실');
  assert.equal((await api('/api/conflicts/resolve', { id: c.id, 선택: 'x' })).status, 400);
  assert.equal((await api('/api/conflicts/resolve', { id: 99999, 선택: 'web' })).status, 404);
  const pushesBefore = srv.st.pushes.length;
  const rw = await api('/api/conflicts/resolve', { id: c.id, 선택: 'web' });
  assert.equal(rw.status, 200); assert.equal(rw.body.적용, 'attendance'); assert.equal(rw.body.올림, 1);
  assert.equal(app.store.getAttendance('k1', '000123', '2026-09-07').status, '결석', '[웹 값으로] = PC 원본에 웹 값 적용');
  await until(() => srv.st.pushes.slice(pushesBefore).some(p => p.ops.some(o => o.kind === 'attendance.set' && o.key === 'k1|000123|2026-09-07' && o.payload.status === '결석')), { what: '웹 값 push' });
  assert.equal((await api('/api/state')).body.충돌.find(x => x.id === c.id).선택, 'web');
  assert.equal((await api('/api/conflicts/resolve', { id: c.id, 선택: 'web' })).body.이미, true);

  assert.equal(s.삭제대기[0].이름, '가나다');
  assert.equal((await api('/api/pending-deletes/decide', { 키들: ['k1|000999|2026-09-07'], 결정: 'delete' })).status, 409, '화면에 없던 키는 거절');
  assert.equal((await api('/api/pending-deletes/decide', { 키들: ['k1|000123|2026-09-07'], 결정: 'maybe' })).status, 400);
  const pushes = srv.st.pushes.length;
  assert.equal((await api('/api/pending-deletes/decide', { 키들: ['k1|000123|2026-09-07'], 결정: 'keep' })).status, 200);
  await until(() => srv.st.pushes.slice(pushes).some(p => p.ops.some(o => o.kind === 'pending.keep' && o.key === 'k1|000123|2026-09-07')), { what: '되살림 push' });
  assert.equal(app.store.getAttendance('k1', '000123', '2026-09-07').deleted_at, null, '유지 = PC 원본 그대로');
  assert.equal((await api('/api/pending-deletes/decide', { 키들: ['k1|000124|2026-09-07'], 결정: 'delete' })).status, 200);
  assert.ok(app.store.getAttendance('k1', '000124', '2026-09-07').deleted_at, '삭제 = 묘비(행은 남음)');
  assert.equal((await api('/api/state')).body.삭제대기.length, 0);
  const later = await api('/api/pending-deletes/later', {});
  assert.equal(later.status, 200); assert.equal((await api('/api/state')).body.삭제대기미룸, later.body.미룬시각);
});

test('학기 정리 확정 조건 — 24시간 내 백업 없으면 409(백업 필요) · 제안 없이 확정 불가 · [지금 백업] 뒤에도 대조한 제안이 아니면 409', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const { api } = await start(t, f);
  let s = (await api('/api/state')).body;
  assert.equal(s.정리.백업필요, true); assert.equal(s.정리.가능, false);
  assert.equal(s.백업.오래됨, true, '24시간 백업 없음 경고');
  assert.equal((await api('/api/retention/confirm', {})).status, 400);
  const r1 = await api('/api/retention/confirm', { proposalId: 'p1' });
  assert.equal(r1.status, 409); assert.equal(r1.body.code, 'RETENTION_BLOCKED'); assert.ok(r1.body.detail.some(x => x.includes('백업')));
  assert.ok(!srv.st.requests.some(r => r.path === '/api/pc/retention/commit'), '서버에 commit 을 보내지 않았다');
  assert.equal((await api('/api/backup/now', {})).status, 200);
  const chk = await api('/api/retention/check', {});
  assert.equal(chk.status, 200); assert.equal(chk.body.정리.없음, true);
  s = (await api('/api/state')).body;
  assert.equal(s.정리.백업필요, false); assert.equal(s.백업.오래됨, false);
  const r2 = await api('/api/retention/confirm', { proposalId: 'p1' });
  assert.equal(r2.status, 409); assert.equal(r2.body.code, 'RETENTION_STALE');
  assert.ok(!srv.st.requests.some(r => r.path === '/api/pc/retention/commit'));
});

/** 담당자가 엑셀에서 출결 한 칸을 고친 것 흉내. */
async function editAttendance(dir, date, memberNo, status) {
  const sheets = await X.xlsxParse(await fs.readFile(path.join(dir, FILES.xlsx)));
  const out = [];
  for (const [name, rows] of sheets) {
    const copy = rows.map(r => r.slice());
    if (name === X.SH.att) { const row = copy.find(r => String(r[0]).startsWith(date) && String(r[4]) === memberNo); row[6] = status; }
    out.push({ name, rows: copy });
  }
  await fs.writeFile(path.join(dir, FILES.xlsx), Buffer.from(await X.xlsxBlob(out, new Date()).arrayBuffer()));
}

test('폴더 동기화 — 변경 없음은 재생성, 고친 파일은 계획(PC 화면이 반영)·planId 확인·반영 후 push, 엑셀이 열려 있으면 FILE_LOCKED 문구', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const { app, api } = await start(t, f);
  const first = await api('/api/folder-sync', {});
  assert.equal(first.status, 200); assert.equal(first.body.계획, null); assert.equal(first.body.첫동기화, true);
  assert.ok(existsSync(path.join(f.conf.excelDirectory, FILES.xlsx)));
  const xlsx = path.join(f.conf.excelDirectory, FILES.xlsx);
  await fs.chmod(xlsx, 0o444);                                   /* 엑셀이 열어 둔 상태 흉내(쓰기 불가) */
  try {
    const locked = await api('/api/folder-sync', {});
    assert.equal(locked.status, 409); assert.equal(locked.body.code, 'FILE_LOCKED'); assert.equal(locked.body.error, '엑셀 파일을 닫고 다시 눌러 주세요.');
  } finally { await fs.chmod(xlsx, 0o644); }
  await editAttendance(f.conf.excelDirectory, '2026-09-07', '000124', '출석');
  const plan = await api('/api/folder-sync', {});
  assert.equal(plan.status, 200); assert.ok(plan.body.계획?.planId); assert.equal(plan.body.계획.att.length, 1);
  assert.equal(plan.body.계획.att[0].name, '라마바', 'PC 화면에는 실명');
  assert.equal(app.store.getAttendance('k1', '000124', '2026-09-07').status, '결석', '계획만 — 아직 안 바뀜');
  assert.equal((await api('/api/state')).body.폴더동기화.계획.planId, plan.body.계획.planId);
  const stale = await api('/api/folder-sync/apply', { planId: 'other' });
  assert.equal(stale.status, 409); assert.equal(stale.body.code, 'PLAN_STALE');
  /* 엑셀이 파일을 열어 둔 상태 → 반영 전에 멈추고 원본은 그대로 */
  await fs.chmod(xlsx, 0o444);
  try {
    const locked = await api('/api/folder-sync/apply', { planId: plan.body.계획.planId });
    assert.equal(locked.status, 409); assert.equal(locked.body.code, 'FILE_LOCKED'); assert.equal(locked.body.error, FILE_LOCKED_TEXT);
    assert.equal(app.store.getAttendance('k1', '000124', '2026-09-07').status, '결석', '잠김이면 원본에 쓰기 전에 멈춘다');
  } finally { await fs.chmod(xlsx, 0o644); }
  /* 엑셀을 닫고 다시 [반영] — 같은 계획 */
  const pushes = srv.st.pushes.length;
  const ok = await api('/api/folder-sync/apply', { planId: (await api('/api/state')).body.폴더동기화.계획.planId });
  assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.equal(ok.body.ok, true);
  assert.equal(app.store.getAttendance('k1', '000124', '2026-09-07').status, '출석');
  assert.ok(srv.st.pushes.slice(pushes).some(p => p.ops.some(o => o.key === 'k1|000124|2026-09-07')), '★ 반영 응답 전에 이미 서버에 올렸다(다음 루프를 기다리지 않음)');
  assert.equal((await api('/api/state')).body.폴더동기화.계획, null);
});

// ── 브릿지 ──────────────────────────────────────────────────────────────
function rawRequest(port, p, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, res => { let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
    req.on('error', reject); req.end();
  });
}
test('브릿지 — 가드(Origin 정확 일치·Bearer·slug·Host)를 새 엔드포인트에도, folder-sync 는 요약만(실명 없음)·반영은 PC 화면', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const { app, base } = await start(t, f);
  const token = JSON.parse(await fs.readFile(f.file, 'utf8')).bridgeToken;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/, '연결 토큰이 설정 파일에 저장됨');
  const H = { Origin: ORIGIN, Authorization: `Bearer ${token}` };
  const call = (p, init = {}) => fetch(base + '/bridge' + p, { ...init, headers: { ...H, ...init.headers } });
  for (const [p, method] of [['/status?slug=inst-a', 'GET'], ['/folder-sync?slug=inst-a', 'POST'], ['/interventions?slug=inst-a&date=2026-09-07', 'GET'], ['/file/' + encodeURIComponent(FILES.xlsx) + '?slug=inst-a', 'GET']]) {
    assert.equal((await call(p, { method, headers: { Origin: 'https://evil.example' } })).status, 403, `Origin ${p}`);
    assert.equal((await call(p, { method, headers: { Origin: ORIGIN + '.evil' } })).status, 403, `Origin 접미사 ${p}`);
    assert.equal((await call(p, { method, headers: { Authorization: 'Bearer wrong' } })).status, 401, `Bearer ${p}`);
    assert.equal((await call(p, { method, headers: { Authorization: '' } })).status, 401, `Bearer 없음 ${p}`);
    assert.equal((await call(p.replace('slug=inst-a', 'slug=other'), { method })).status, 403, `slug ${p}`);
    assert.equal((await rawRequest(app.conf.port, '/bridge' + p, { method, headers: { ...H, Host: 'evil.example' } })).status, 403, `Host ${p}`);
  }
  assert.equal((await call('/folder-sync?slug=inst-a', { method: 'OPTIONS', headers: { Authorization: '' } })).status, 204, '사전 요청');
  const st = await (await call('/status?slug=inst-a')).json();
  assert.equal(st.mode, 'pc'); assert.equal(st.slug, 'inst-a'); assert.equal(typeof st.serverConnected, 'boolean'); assert.ok('lastBackupAt' in st && 'lastAckSeq' in st && 'pendingPlan' in st);
  const fs1 = await (await call('/folder-sync?slug=inst-a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.equal(fs1.ok, true); assert.equal(fs1.plan, null); assert.ok(fs1.regenerated, '변경 없음 → 원본에서 재생성');
  for (const bad of ['year', '', 'ALL', 1, null, ['all'], { a: 1 }]) {
    const rb = await call('/folder-sync?slug=inst-a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: bad }) });
    assert.equal(rb.status, 400, `scope ${JSON.stringify(bad)}`); assert.equal((await rb.json()).code, 'BAD_SCOPE');
  }
  for (const good of ['all', 'term']) assert.equal((await call('/folder-sync?slug=inst-a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: good }) })).status, 200, good);
  const file = await (await call('/file/' + encodeURIComponent(FILES.xlsx) + '?slug=inst-a')).json();
  assert.ok(file.version && file.data, 'GET /bridge/file 은 방금 재생성한 파일');
  await editAttendance(f.conf.excelDirectory, '2026-09-07', '000124', '출석');
  const r = await call('/folder-sync?slug=inst-a', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const text = await r.text(); const fs2 = JSON.parse(text);
  assert.equal(fs2.plan.openInPc, true); assert.equal(fs2.plan.changes, 1);
  assert.ok(!text.includes('라마바') && !text.includes('000124'), '브릿지 응답에 실명·번호 없음');
  assert.equal(app.store.getAttendance('k1', '000124', '2026-09-07').status, '결석', '브릿지는 반영하지 않는다');
  assert.equal((await call('/interventions?slug=inst-a')).status, 400);
  const iv = await (await call('/interventions?slug=inst-a&date=2026-09-07')).json();
  assert.deepEqual(iv.items, []);
  /* 로컬 화면 API 는 브릿지 토큰으로도 기관 출처에서 못 부른다 */
  assert.equal((await fetch(base + '/api/state', { headers: H })).status, 403);
});

// ── 준비 전 ─────────────────────────────────────────────────────────────
test('준비 전 — 설정이 모자라거나 이행 전이면 동기화를 돌리지 않고 안내만(원본 파일을 만들지 않음), 이행 명령은 같은 설정 파일', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv, createDb: false });
  const { app, api, base } = await start(t, f);
  assert.equal(app.mode, 'setup');
  const s = (await api('/api/state')).body;
  assert.equal(s.준비, false); assert.equal(s.이유코드, 'no-db');
  assert.ok(s.이행.안내.실제이행.includes(`--config "${f.file}"`), '같은 설정 파일');
  assert.ok(s.이행.안내.실제이행.includes('--commit') && !s.이행.안내.미리보기.includes('--commit'));
  assert.ok(!JSON.stringify(s).includes(SYNC_KEY), '키 미노출');
  const r = await api('/api/sync', {}); assert.equal(r.status, 409); assert.equal(r.body.code, 'NOT_READY');
  assert.equal(existsSync(f.db), false, '원본을 만들지 않는다');
  assert.equal((await fetch(base + '/bridge/status?slug=inst-a', { headers: { Origin: ORIGIN } })).status, 403, '브릿지 미개설(로컬 가드)');
  await sleep(80);
  assert.equal(srv.st.requests.length, 0, '서버에 아무 요청도 하지 않는다');

  const g = await fixture(t, { server: srv, bootstrapped: false });
  const before = await fs.readFile(g.db);
  const b = await start(t, g);
  assert.equal(b.app.mode, 'setup'); assert.equal((await b.api('/api/state')).body.이유코드, 'not-bootstrapped');
  await sleep(50); assert.equal(srv.st.requests.length, 0);
  await b.app.stop();
  assert.deepEqual(await fs.readFile(g.db), before, '이행 전 원본은 바이트 그대로');

  const h = await fixture(t, { server: srv, confPatch: { syncKey: '' } });
  const c = await start(t, h, { conf: normalizePcConfig({ ...h.conf, syncKey: '' }, { file: h.file, env: {} }) });
  const cs = (await c.api('/api/state')).body;
  assert.equal(cs.이유코드, 'config'); assert.ok(cs.설정필요.빠짐.some(x => x.includes('syncKey')));
});

// ── 분석 ────────────────────────────────────────────────────────────────
test('분석 — 웹 [갱신](analysis.request 사건)은 잠금 밖 일꾼이 제출, 실패해도 동기화·ack 는 계속', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const { app } = await start(t, f);
  srv.add('analysis.request', '2026-09', { periodDays: 168 });
  await until(() => srv.st.requests.some(r => r.path === '/api/pc/analysis/context'), { what: '분석 제출 시도' });
  await until(() => srv.st.acks.length, { what: 'ack' });
  await until(() => app.analysisState.lastError, { what: '분석 실패 기록' });
  assert.equal(app.sync.status().lastError, null, '동기화 루프는 멀쩡');
});

test('분석 자동 제출 — 매달 1일 09:00 KST 이후 한 번, 놓치면 다음 실행 때, 실패하면 표식 없이 다음 점검에', async t => {
  const st = openStore(':memory:', 'inst-a'); t.after(() => st.close());
  const at = iso => () => new Date(iso);
  assert.equal(dueMonth(new Date('2026-10-01T08:59:00+09:00')), null, '1일 09시 전');
  assert.equal(dueMonth(new Date('2026-10-01T09:00:00+09:00')), '2026-10');
  assert.equal(dueMonth(new Date('2026-09-30T23:30:00Z')), null, 'UTC 로는 9월 30일이지만 KST 10월 1일 08:30');
  const runs = [];
  const run = async ({ month }) => { runs.push(month); return { month }; };
  assert.equal((await checkAutoAnalysis({ store: st, now: at('2026-10-01T10:00:00+09:00'), run, log: quiet })).reason, 'not-bootstrapped');
  st.setMeta('bootstrap_at', '2026-09-01T00:00:00Z');
  assert.equal((await checkAutoAnalysis({ store: st, now: at('2026-10-01T08:00:00+09:00'), run, log: quiet })).ran, false);
  const r = await checkAutoAnalysis({ store: st, now: at('2026-10-03T14:00:00+09:00'), run, log: quiet });
  assert.equal(r.ran, true, '1일에 꺼져 있었다면 다음 실행 때'); assert.deepEqual(runs, ['2026-09']);
  assert.equal((await checkAutoAnalysis({ store: st, now: at('2026-10-20T14:00:00+09:00'), run, log: quiet })).reason, 'done', '한 달에 한 번');
  const fail = async () => { throw new Error('서버 503'); };
  assert.equal((await checkAutoAnalysis({ store: st, now: at('2026-11-01T09:30:00+09:00'), run: fail, log: quiet })).reason, 'error');
  assert.equal(st.getMeta(META_AUTO_MONTH), '2026-10', '실패하면 표식을 남기지 않는다');
  assert.equal((await checkAutoAnalysis({ store: st, now: at('2026-11-01T10:30:00+09:00'), run, log: quiet })).ran, true);
  assert.deepEqual(runs, ['2026-09', '2026-10']);
});

// ── 설정 ────────────────────────────────────────────────────────────────
test('설정 — 이행 CLI 와 같은 파일·같은 키, 옛 config.json 키로 물러남, BOM 제거, 토큰·설치ID 보존', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pcui-conf-')); t.after(() => fs.rm(root, { recursive: true, force: true }));
  const legacy = { mode: 'pc', db: path.join(root, 'db', 'a.sqlite'), backupDirectory: path.join(root, 'bk'),
    기관: { 이름: '시험기관', 주소: 'https://institution.example/inst-a', 서버: 'https://api.example', 동기화키: SYNC_KEY }, 폴더: { 경로: path.join(root, '자료') }, 연결: { slug: 'inst-a', 토큰: 'T'.repeat(43) }, 화면: { 포트: 8790 } };
  const n = normalizePcConfig(legacy, { env: {} });
  assert.deepEqual(n.missing, []); assert.deepEqual(n.problems, []);
  assert.equal(n.institution, 'inst-a'); assert.equal(n.syncKey, SYNC_KEY); assert.equal(n.server, 'https://api.example');
  assert.equal(n.excelDirectory, path.join(root, '자료')); assert.equal(n.bridgeToken, 'T'.repeat(43)); assert.equal(n.port, 8790);
  assert.equal(normalizePcConfig({ ...legacy, 기관: { ...legacy.기관, 동기화키: '' } }, { env: { TC_SYNC_KEY: SYNC_KEY } }).syncKeyFrom, 'env');
  assert.ok(normalizePcConfig({ ...legacy, institution: 'other' }, { env: {} }).problems.some(p => p.includes('다릅니다')));
  assert.ok(normalizePcConfig({ ...legacy, backupDirectory: path.join(root, 'db') }, { env: {} }).problems.some(p => p.includes('backupDirectory')));
  const file = path.join(root, 'config.json');
  await fs.writeFile(file, '﻿' + JSON.stringify({ mode: 'pc', institution: 'inst-a', db: legacy.db, server: 'https://api.example', syncKey: SYNC_KEY, backupDirectory: legacy.backupDirectory, excelDirectory: path.join(root, 'x'), webOrigin: 'https://institution.example/inst-a', other: 1 }));
  const c1 = await loadPcConfig(file, { env: {} });
  const saved = await fs.readFile(file);
  assert.notEqual(saved[0], 0xef, 'BOM 제거(이행 CLI·loadOrCreateBackupKey 가 읽을 수 있게)');
  const j = JSON.parse(saved.toString('utf8'));
  assert.equal(j.other, 1, '다른 키는 그대로'); assert.equal(j.pcInstallId, c1.pcInstallId); assert.equal(j.bridgeToken, c1.bridgeToken);
  await fs.writeFile(file, '\uFEFF' + JSON.stringify(j));                         /* 토큰·설치ID 가 다 있어도 BOM 이면 다시 쓴다 */
  await loadPcConfig(file, { env: {} });
  assert.notEqual((await fs.readFile(file))[0], 0xef, 'BOM 만 있는 파일도 다시 쓴다');
  const c2 = await loadPcConfig(file, { env: {} });
  assert.equal(c2.pcInstallId, c1.pcInstallId); assert.equal(c2.bridgeToken, c1.bridgeToken, '재시작해도 같은 연결 코드');
  const b = bridgeConfOf(c2);
  assert.equal(b.연결.slug, 'inst-a'); assert.equal(b.폴더.경로, c2.excelDirectory);
});

// ── 진입점 ──────────────────────────────────────────────────────────────
test('진입점 — src/index.mjs 는 mode:"pc" 설정이면 PC 원본 프로그램을 띄우고, 종료 신호에 잠금을 풀고 끝난다', async t => {
  const f = await fixture(t, { createDb: false });
  const child = spawn(process.execPath, [path.join(HERE, '../src/index.mjs'), '--config', f.file], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* 이미 끝남 */ } });
  let out = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => out += d);
  await until(() => out.includes('담당자 화면'), { what: '기동 안내', timeout: 15000 });
  /* 화면 세션(session.mjs): 같은 계정은 설정 파일 옆 열쇠로 들어가고, 열쇠 없이는 401 */
  const key = (await fs.readFile(path.join(path.dirname(f.file), 'pc-session.key'), 'utf8')).trim();
  assert.equal((await fetch(`http://127.0.0.1:${f.conf.port}/api/state`)).status, 401, '열쇠 없으면 401');
  const s = await (await fetch(`http://127.0.0.1:${f.conf.port}/api/state`, { headers: { 'x-tc-local-key': key } })).json();
  assert.equal(s.mode, 'pc'); assert.equal(s.준비, false);
  assert.ok(existsSync(path.join(f.root, '원본', 'inst-a.sqlite.lock')));
  const code = await new Promise(r => { child.once('exit', c => r(c)); child.kill('SIGTERM'); });
  assert.equal(code, 0, out);
  assert.equal(existsSync(path.join(f.root, '원본', 'inst-a.sqlite.lock')), false, '종료 때 잠금 해제');
  const cfg = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.equal(cfg.기관, undefined, '옛 프로그램의 기본값을 써 넣지 않는다');
});

test('화면 문구 — 삭제 대기 질문·버튼 이름·FILE_LOCKED 안내가 지시한 그대로', async () => {
  const html = await fs.readFile(path.join(HERE, '../web/pc/index.html'), 'utf8');
  assert.ok(html.includes('서버에서 지워진 지난 날짜 출결 ${L.length}건이 이 PC 의 원본에 남아 있습니다. 이 PC 에서도 정말 삭제하시겠습니까?'));
  for (const b of ['이 PC에서 삭제', '유지 — 서버에 되살림', '나중에', '지금 동기화', '폴더 동기화', '반영', '확인 후 정리', '지금 백업', '다시 시도', 'PC 값 유지', '웹 값으로', 'PC 값을 다시 올리기', '서버 값 받기']) assert.ok(html.includes(`>${b}<`), b);
  assert.ok(html.includes('엑셀 파일을 닫고 다시 눌러 주세요.'));
  assert.equal(FILE_LOCKED_TEXT, '엑셀 파일을 닫고 다시 눌러 주세요.');
});

test('런타임 확인: node:sqlite backup 이 없는 Node(<22.16)면 PC 원본 모드는 문구를 내고 멈춘다 · build 대상(node22)이 붙일 pkg-fetch Node 가 22.16+ · 엑셀 공유 모듈은 정적 import(묶음 포함)', async () => {
  const { pcRuntimeOk, pcRuntimeProblem, PC_NODE_MIN } = await import('../src/pc/runtime.mjs');
  assert.equal(PC_NODE_MIN, '22.16.0');
  for (const [v, ok] of [['20.18.0', false], ['22.15.1', false], ['22.16.0', true], ['22.23.2', true], ['23.7.0', false], ['23.8.0', true], ['24.0.0', true], ['26.5.0', true]]) assert.equal(pcRuntimeOk(v), ok, v);
  assert.equal(pcRuntimeProblem('24.1.0'), null); assert.match(pcRuntimeProblem('22.12.0'), /22\.12\.0.*22\.16\.0/);
  const { PC원본실행 } = await import(APP + 'main.mjs');
  const errs = []; let code = null;
  const r = await PC원본실행('/없는/설정.json', { log: { error: m => errs.push(m), log() {} }, exit: c => { code = c; }, signals: false, nodeVersion: '22.12.0' });
  assert.equal(r, null); assert.equal(code, 1); assert.match(errs.join('\n'), /PC 원본 모드에 필요한 버전/);
  const out = await new Promise(resolve => { const p = spawn(process.execPath, [fileURLToPath(new URL('../src/index.mjs', import.meta.url)), '--runtime-version']); let o = ''; p.stdout.on('data', d => { o += d; }); p.on('close', () => resolve(o)); });
  assert.deepEqual(JSON.parse(out.trim()), { node: process.versions.node, pcOk: pcRuntimeOk(process.versions.node) });
  const build = await fs.readFile(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
  const targets = [...build.matchAll(/이름: "node(\d+)-/g)].map(m => Number(m[1]));
  /* X2 — 설치본 크기(Pages 25MiB) 때문에 node22. pkg-fetch 가 그 주 버전에 붙이는 정확한 버전(patches.json)이 22.16 이상이어야 하고,
     build.mjs 가 빌드 전에 그것을 확인한다. */
  const patches = Object.keys(JSON.parse(await fs.readFile(new URL('../node_modules/@yao-pkg/pkg-fetch/patches/patches.json', import.meta.url), 'utf8'))).map(k => k.slice(1));
  for (const major of targets) { const v = patches.filter(k => k.split('.')[0] === String(major)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).pop(); assert.ok(v && pcRuntimeOk(v), `node${major} → pkg-fetch ${v}`); }
  assert.ok(targets.length >= 2 && targets.every(n => n === 22), `pkg 대상 ${targets}`); assert.match(build, /target: "node22"/);
  assert.match(build, /if \(!붙일버전 \|\| !pcRuntimeOk\(붙일버전\)\) throw/, '빌드 전 버전 확인');
  assert.ok(!JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).pkg.assets.includes('build/tc-xlsx.js'), '사본 자산 불필요');
  /* M4 — 사이트 배포 폴더(deploy/download/) 복사는 --publish 일 때만 */
  const pub = build.indexOf('const 공개 = process.argv.includes("--publish");'), blk = build.slice(build.indexOf('if (공개) {', pub), build.indexOf('} else 알림(', pub));
  assert.ok(pub > 0 && blk.includes('copyFile(zip경로'), '복사는 --publish 안에서만');
  assert.equal((build.match(/copyFile\(zip경로/g) || []).length, 1, 'zip 복사 지점은 하나');
  const adapter = await fs.readFile(new URL('../src/pc/excel/store-adapter.mjs', import.meta.url), 'utf8');
  assert.match(adapter, /^import TcXlsx from "\.\.\/\.\.\/\.\.\/\.\.\/deploy\/tc-xlsx\.js";$/m, '묶음 도구가 따라갈 수 있는 정적 import');
  const prev = process.env.TC_XLSX_PATH; delete process.env.TC_XLSX_PATH;
  try { assert.equal(typeof loadXlsx().fsPlanFromWorkbook, 'function'); } finally { if (prev !== undefined) process.env.TC_XLSX_PATH = prev; }
});

test('설치 ID 표시·정상 종료 요청(/api/shutdown, 로컬 가드)·설정 오류 문구에 원문 없음', async t => {
  const srv = await fakeServer(t);
  const f = await fixture(t, { server: srv });
  const { app, api } = await start(t, f);
  const st = (await api('/api/state')).body;
  assert.equal(st.설치ID, app.conf.pcInstallId); assert.ok(st.설치ID);
  assert.equal(st.동기화.거절, 0);
  let asked = null;
  assert.equal((await api('/api/shutdown', {}, { Origin: 'https://evil.example' })).status, 403, '다른 출처의 종료 요청은 거절');
  assert.equal((await api('/api/shutdown', {})).status, 409, 'requestShutdown 이 없으면(직접 기동) 409');
  app.requestShutdown = why => { asked = why; };
  const r = await api('/api/shutdown', {});
  assert.equal(r.status, 200); await until(() => asked, { what: '종료 요청 전달' }); assert.equal(asked, 'API');
  const html = await fs.readFile(new URL('../web/pc/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('설치 ID 복사') && html.includes('S.설치ID'), '화면에 설치 ID 복사');
  /* 설정 원문(키)이 오류 문구에 실리지 않는다 */
  const bad = path.join(path.dirname(f.file), 'broken.json');
  await fs.writeFile(bad, '{"syncKey":"tcsync_SECRETVALUE123", oops}');
  await assert.rejects(loadPcConfig(bad, { save: false }), e => /JSON 형식/.test(e.message) && !e.message.includes('SECRETVALUE'));
  const cli = await new Promise(resolve => { const p = spawn(process.execPath, [fileURLToPath(new URL('../scripts/migrate-to-pc-original.mjs', import.meta.url)), '--config', bad, '--from-server']); let o = ''; p.stdout.on('data', d => { o += d; }); p.stderr.on('data', d => { o += d; }); p.on('close', code => resolve({ code, o })); });
  assert.equal(cli.code, 2); assert.match(cli.o, /JSON 형식/); assert.ok(!cli.o.includes('SECRETVALUE'), 'CLI 오류에 설정 원문 없음');
  /* 설치 스크립트(윈도우 전용 — 여기선 문구로 지킨다): 정상 종료 요청 뒤 강제 · 백업 하위 폴더 · 프로그램 폴더 잠금 */
  const ps = await fs.readFile(new URL('../installer/scripts/install.ps1', import.meta.url), 'utf8');
  assert.ok(ps.includes('/api/shutdown') && ps.indexOf('/api/shutdown') < ps.indexOf('Stop-Process -Force'), '종료 요청 먼저, 강제는 나중');
  assert.ok(ps.includes('오늘의연결-백업') && /사용자전용 \$설치폴더 -관리자/.test(ps) && /사용자전용 \$설정 -파일 -관리자/.test(ps) && /\$부여 \+= "\*S-1-5-32-544:\$권한"/.test(ps), '백업 하위 폴더·프로그램 폴더 잠금(관리자 포함)');
  assert.ok(/사용자전용 \$DB폴더\r?\n/.test(ps) && /사용자전용 \$백업폴더\r?\n/.test(ps), '원본 DB·백업은 사용자 전용 그대로');
  /* G5 — 자동 시작은 창 없는 시작기(wscript + .vbs, 창 0, 종료 코드 전달)로, 출력은 로그 파일. 실행 파일을 직접 등록하지 않는다 */
  assert.ok(/New-ScheduledTaskAction -Execute \$시작실행 -Argument \$시작인자/.test(ps) && !/New-ScheduledTaskAction -Execute \$exe/.test(ps), '작업 스케줄러는 숨김 시작기');
  assert.ok(ps.includes('[Text.Encoding]::Unicode)') && ps.includes(', 0, True)') && ps.includes('WScript.Quit rc') && ps.includes('2>&1'), '.vbs UTF-16·창 0·종료 코드·로그');
  assert.ok(/\$s\.TargetPath = \$시작실행/.test(ps) && /\$s\.Arguments = \$시작인자/.test(ps), '시작프로그램 바로가기도 같은 숨김 시작기');
  /* D2 — WSH 가 막힌 PC: 실제로 .vbs 를 돌려(종료 코드 7) 보고, 안 되면 PowerShell 숨김 시작기 · 등록 방식을 화면에 */
  assert.ok(/function WSH사용가능/.test(ps) && ps.includes('WScript.Quit 7') && /\$p\.ExitCode -eq 7/.test(ps) && ps.includes('Windows Script Host\\Settings'), 'WSH 검사(정책 값 + 실제 실행)');
  assert.ok(/if \(WSH사용가능\) \{\s*\$시작실행 = \$wscript/.test(ps) && /\$시작실행 = \$powershell; \$시작인자 = \$psArgs/.test(ps) && ps.includes('-WindowStyle Hidden -Command'), 'WSH 불가면 PowerShell -WindowStyle Hidden');
  assert.ok(/\$등록방식 = "작업 스케줄러 \(`"\$작업이름`"\) · \$시작방식"/.test(ps) && /\$등록방식 = "시작프로그램 바로가기 · \$시작방식"/.test(ps) && ps.includes('알림 " 상주 등록 : $등록방식"'), '설치 화면에 등록 방식');
  /* D2 — 0 아닌 종료 코드면 시작기가 다시 띄운다(스케줄러 RestartOnFailure 는 띄우기 실패에만 걸린다) · 정상 종료(0)면 끝 */
  assert.ok(ps.includes("'  If rc = 0 Then Exit Do'") && ps.includes("'  WScript.Sleep ' + ($재시작대기초 * 1000)") && ps.includes("$rc=$LASTEXITCODE;if($rc -eq 0"), '시작기 안의 다시 띄우기(.vbs·PowerShell)');
  /* D2 — 경로의 % 는 환경 변수로 풀리므로 설치를 멈춘다 */
  assert.ok(/if \(\$설치폴더 -match '%'\) \{[\s\S]*?exit 1\s*\}/.test(ps) && ps.indexOf("$설치폴더 -match '%'") < ps.indexOf('New-Item -ItemType Directory -Path $설치폴더'), '% 경로 차단(폴더 만들기 전)');
  /* R3 — 실행 파일이 없어지면 시작기가 끝난다(.vbs·PowerShell) · 안내문은 [프로그램 끄기](작업 관리자는 5분 뒤 다시 켜짐) */
  assert.ok(ps.includes("'Do While fso.FileExists(exe)'") && ps.includes("while(Test-Path -LiteralPath $e)"), '없는 exe 를 다시 띄우지 않는다');
  assert.ok(ps.includes('[프로그램 끄기]') && !/끄려면 화면의 안내나 작업 관리자/.test(ps) && /작업 관리자로 강제로 끄면[^\n]*5분 뒤/.test(ps), '끄기 안내');
  /* R3 — 다시 설치할 때 옛 시작기를 먼저 멈춘다(프로그램을 끄기 전에) */
  assert.ok(/function 시작기멈추기/.test(ps) && ps.indexOf('$멈춘시작기 = 시작기멈추기') > 0 && ps.indexOf('$멈춘시작기 = 시작기멈추기') < ps.indexOf('/api/shutdown') && ps.includes('*숨김실행.vbs*') && ps.includes('*tc-launcher*'), '재설치 — 시작기 먼저 멈춤');
  const un = await fs.readFile(new URL('../installer/scripts/uninstall.ps1', import.meta.url), 'utf8');
  const pcHtml0 = await fs.readFile(new URL('../web/pc/index.html', import.meta.url), 'utf8');
  const iUnreg = un.indexOf('Unregister-ScheduledTask'), iLnk = un.indexOf('Remove-Item $바로가기'), iKillL = un.indexOf('*tc-launcher*'), iShut = un.indexOf('/api/shutdown'), iForce = un.indexOf('Stop-Process -Force');
  assert.ok(un.includes('Stop-ScheduledTask') && iUnreg > 0 && iLnk > 0 && iKillL > iUnreg && iKillL > iLnk && iShut > iKillL && iForce > iShut && un.includes('*숨김실행.vbs*'), '제거 — 등록·바로가기 지움 → 시작기 멈춤 → 정상 종료 요청 → 강제');
  /* R4 — 로그는 프로그램이 직접(--background, 상한 5MB) · 시작기는 자기 출력만 작은 상한으로 */
  assert.ok(ps.includes('" --background >> "') && ps.includes('$시작기로그상한 = 1048576') && ps.includes('fso.MoveFile logf, logf & ".1"') && ps.includes("(PS시작기코드 $exe '--background')"), '로그 상한(프로그램·시작기)');
  /* R5 — PowerShell 시작기는 파일·.NET 없이 cmdlet 만(제한 언어 모드) · 설치 때 같은 모양으로 실제 실행 확인 · 둘 다 막히면 직접 실행 + 수동 시작 안내 */
  const code = ps.slice(ps.indexOf('function PS시작기코드'), ps.indexOf('$psArgs ='));
  assert.ok(!/ReadAllText|ScriptBlock|\[IO\.|-File /.test(code) && !/"/.test(code.slice(code.indexOf('{') + 1).replace(/\$\(if \(\$한번\) \{ ' -or \$true' \} else \{ '' \}\)/, '')), 'PS 시작기 코드: .NET·파일 없음 · 큰따옴표 없음');
  assert.ok(/function PS시작기사용가능/.test(ps) && ps.includes("(PS시작기코드 $env:ComSpec '/d /c exit 7' -한번)") && /\} elseif \(PS시작기사용가능\) \{/.test(ps), 'PS 시작기 설치 때 실제 실행 확인');
  assert.ok(ps.includes('$수동시작안내 = $true') && /if \(\$수동시작안내\) \{[\s\S]*?두 번 눌러 직접 켜십시오/.test(ps), '둘 다 막히면 수동 시작 안내');
  /* R7 — 제거는 폴더를 통째로 지우지 않는다 · config.json 은 기본 보존(치우려면 '옮기기'+'확인' → 백업 폴더로 이동, 삭제 없음) ·
     설정을 못 읽어도 자료 파일은 안 지움 · N 이어도 원본 DB·백업 위치 안내 */
  assert.ok(!/-Recurse/.test(un) && !/Remove-Item \$설치폴더/.test(un), '제거 — 설치 폴더 통째 삭제 없음');
  const unList = un.slice(un.indexOf('$지울것 = @('), un.indexOf('foreach ($p in $지울것)'));
  assert.ok(/\$실행파일이름, "숨김실행\.vbs", "숨김실행\.ps1"/.test(unList) && !/config\.json"/.test(unList) && !/\*/.test(unList) && /"오늘의연결\.log", "오늘의연결\.log\.1", "시작기\.log", "시작기\.log\.1"/.test(unList), '지우는 것은 이름으로 고른 프로그램 파일·로그뿐(config.json·와일드카드 없음)');
  assert.ok(!/Remove-Item[^\n]*\$설정/.test(un) && /Move-Item -LiteralPath \$설정 -Destination \$대상/.test(un) && /config-" \+ \(Get-Date -Format "yyyyMMdd-HHmmss"\)/.test(un) && /\$답2 -eq "옮기기"/.test(un) && /\$답3 -eq "확인"/.test(un) && /USB/.test(un), 'config.json — 삭제 없음 · 두 번 명시 입력 뒤 백업 폴더로 날짜 붙여 이동');
  assert.ok(/catch \{ \$설정못읽음 = \$true \}/.test(un) && /if \(\$설정못읽음\) \{[\s\S]*?자료 파일은 하나도 지우지 않았습니다/.test(un), '설정 못 읽음 → 안전 쪽 안내');
  { const iElse = un.indexOf('경고 "프로그램 파일은 그대로 두었습니다'), iDb = un.indexOf('if ($원본DB) {'), iYes = un.indexOf("if ($답 -match '^[Yy]') {");
    const yesEnd = un.indexOf('\n  }', iElse);
    assert.ok(iYes > 0 && iElse > iYes && iDb > yesEnd, 'N 이어도 원본 DB·백업 위치 안내(분기 밖)'); }
  /* R6 — 이행 전 화면(#setup)에도 [프로그램 끄기] · 안내 순서 ② 끄기 → ③④ 명령 */
  { const setup = pcHtml0.slice(pcHtml0.indexOf('<section id="setup"'), pcHtml0.indexOf('<section id="main"'));
    assert.ok(setup.includes('id="bShutdownSetup"') && /\$\("bShutdownSetup"\)\.onclick = \(\) => shutdownClick\(\$\("bShutdownSetup"\),\s*"초기 이행을 하려고 이 프로그램을 끌까요\?/.test(pcHtml0) && /function shutdownClick[\s\S]{0,400}call\("\/api\/shutdown"\)/.test(pcHtml0), '#setup 끄기 버튼 · 같은 확인창·/api/shutdown'); }
  { const { CLI_HINT } = await import('../src/pc/app/migration-hint.mjs'); const h = CLI_HINT({});
    assert.ok(/\[프로그램 끄기\]/.test(h.순서[1]) && !/작업 표시줄|작업 관리자\)/.test(h.순서.join(' ')) && /미리 보기/.test(h.순서[2]) && /schtasks \/run/.test(h.순서[3]), '이행 안내 ② [프로그램 끄기] → ③ 미리 보기 → ④ 실제 이행·다시 켜기'); }
  /* R3 — PC 화면에 [프로그램 끄기](정상 종료 → 종료 코드 0) */
  const pcHtml = await fs.readFile(new URL('../web/pc/index.html', import.meta.url), 'utf8');
  assert.ok(pcHtml.includes('id="bShutdown"') && /\$\("bShutdown"\)\.onclick = \(\) => shutdownClick\(\$\("bShutdown"\),\s*"PC 원본 프로그램을 끌까요\?/.test(pcHtml) && /function shutdownClick[\s\S]{0,400}call\("\/api\/shutdown"\)/.test(pcHtml), 'PC 화면 끄기 버튼');
  /* G3 — PC 원본 모드에는 옛 안내(기관 연결·자료 폴더, 회원명부.csv)가 없다 */
  const g3 = ps.slice(ps.indexOf('# ── 6. 마무리 안내'));
  assert.ok(/if \(-not \$원본모드\) \{\s*알림 " ▶ 다음 두 가지/.test(g3) && /if \(-not \$원본모드\) \{\s*if \(Test-Path \$명부\)/.test(ps), '옛 안내·회원명부는 원본 모드가 아닐 때만');
});

test('★ 접속 IP 고정 — 403 IP_NOT_ALLOWED 면 PC 화면 상태에 "등록된 기관 WiFi 가 아님" · 미전송 보존 · 문구', async t => {
  const srv = await fakeServer(t);
  srv.st.ipBlock = true;
  const f = await fixture(t, { server: srv });
  const { api } = await start(t, f);
  await until(async () => (await api('/api/state')).body.동기화.IP차단, { what: 'IP 차단 상태' });
  const d = (await api('/api/state')).body.동기화;
  assert.ok(d.IP차단.since && d.IP차단.retryAt, '언제부터·다음 확인');
  assert.match(d.오류, /등록된 기관 WiFi 가 아닙니다/);
  assert.equal(d.오프라인, true, '연결 표시는 문제 상태');
  assert.equal(srv.st.pushes.length, 0);
  const html = await fs.readFile(new URL('../web/pc/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('d.IP차단 ? "등록된 기관 WiFi 가 아님"'), '연결 표시 문구');
  assert.ok(html.includes('<b>등록된 기관 WiFi 가 아닙니다.</b>') && html.includes('관리 › 보안 › 접속 IP 고정') && html.includes('그대로 보관'), '안내 문구(무엇을 할지 · 보관)');
  srv.st.ipBlock = false;
});

// ── 보안 검토 회귀: 없는 경로 응답이 요청 경로를 HTML 로 되비추지 않는다 ─────────────────
/* 원시 HTTP — fetch 는 `<`·`"` 를 바꿔 버리므로 경로를 그대로 소켓에 쓴다. */
function rawFull(port, method, p, extra = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1');
    const chunks = [];
    s.on('data', c => chunks.push(c));
    s.on('error', reject);
    s.on('end', () => {
      const out = Buffer.concat(chunks).toString('utf8');
      const i = out.indexOf('\r\n\r\n');
      const head = (i < 0 ? out : out.slice(0, i)).toLowerCase();
      resolve({ status: Number(head.split(' ')[1]) || 0, head, body: i < 0 ? '' : out.slice(i + 4) });
    });
    s.write(`${method} ${p} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nContent-Length: 0\r\n${Object.entries(extra).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`);
  });
}
test('없는 경로 — 404 는 text/plain + nosniff, 특수문자 경로(<script>·onerror·"><svg)를 HTML 로 되비추지 않는다(준비됨·준비 전)', async t => {
  const srv = await fakeServer(t);
  const ENCODED = ['/%3Cscript%3Ealert(1)%3C/script%3E', '/%3Cimg%20src=x%20onerror=alert(1)%3E', '/%22%3E%3Csvg%20onload=alert(1)%3E', '/api/%3Cscript%3Ealert(1)%3C/script%3E'];
  const LITERAL = ['/<script>alert(1)</script>', '/"><svg/onload=alert(1)>', '/<img/src=x/onerror=alert(1)>'];
  for (const [label, opts] of [['준비됨', {}], ['준비 전', { createDb: false }]]) {
    const f = await fixture(t, { server: srv, ...opts });
    const { app } = await start(t, f);
    const port = app.conf.port;
    const hdr = { 'X-TC-Local-Key': app.auth.key, Origin: `http://127.0.0.1:${port}` };
    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'DELETE']) {
      for (const p of ENCODED) {
        const r = await rawFull(port, method, p, hdr);
        const at = `${label} ${method} ${p}`;
        assert.equal(r.status, 404, at);
        assert.ok(r.head.includes('content-type: text/plain; charset=utf-8'), `${at}: text/plain\n${r.head}`);
        assert.ok(!r.head.includes('text/html'), `${at}: HTML 금지`);
        assert.ok(r.head.includes('x-content-type-options: nosniff'), `${at}: nosniff`);
        if (method !== 'HEAD') assert.ok(r.body.startsWith(`Cannot ${method} /`), `${at}: ${r.body}`);
      }
      /* 날것의 `<`·`"` 는 HTTP 층에서 400 이거나 같은 text/plain 404 — 어느 쪽이든 HTML 은 아니다. */
      for (const p of LITERAL) {
        const r = await rawFull(port, method, p, hdr);
        const at = `${label} ${method} ${p}`;
        assert.ok(r.status === 400 || r.status === 404, `${at}: ${r.status}`);
        assert.ok(!r.head.includes('text/html'), `${at}: HTML 금지\n${r.head}`);
        if (r.status === 404) assert.ok(r.head.includes('content-type: text/plain; charset=utf-8') && r.head.includes('x-content-type-options: nosniff'), `${at}\n${r.head}`);
      }
    }
    /* 본문 JSON 오류는 Rust 와 같은 JSON 400(Express 기본 HTML·스택 아님) */
    const bad = await fetch(`http://127.0.0.1:${port}/api/sync`, { method: 'POST', headers: { ...hdr, 'content-type': 'application/json' }, body: '{<script>' });
    assert.equal(bad.status, 400, label);
    assert.match(bad.headers.get('content-type'), /application\/json/, label);
    assert.deepEqual(await bad.json(), { ok: false, error: '요청 본문(JSON)을 읽지 못했습니다.' }, label);
    await app.stop();
  }
});

// ── 다른 OS 계정 차단(화면 세션, src/pc/app/session.mjs = rust tc-pc session.rs) ─────────────────
test('화면 세션 — 다른 계정 흉내(열쇠 없음·지어낸 쿠키·틀린 열쇠·지어낸 실행 토큰)는 401, Origin 없는 상태 변경 POST 는 403, --open 링크는 1회용 HttpOnly·SameSite=Strict 쿠키', async t => {
  const S = await import(APP + 'session.mjs');
  const { writeNewKey } = await import('../src/local-first/session.mjs');
  const srv = await fakeServer(t);
  for (const [label, opts] of [['준비됨', {}], ['준비 전', { createDb: false }]]) {
    const f = await fixture(t, { server: srv, ...opts });
    const { app, base } = await start(t, f);
    const kf = path.join(path.dirname(f.file), 'pc-session.key');
    assert.equal(S.keyFileFor(f.file), kf, `${label}: 열쇠 파일은 설정 파일 옆`);
    const key = S.readKey(kf);
    assert.equal(key, app.auth.key);
    if (process.platform !== 'win32') assert.equal((await fs.stat(kf)).mode & 0o777, 0o600, `${label}: 0600`);
    const other = (await writeNewKey(path.join(f.root, '다른계정', 'k'))).key;
    const creds = [['자격 없음', {}], ['지어낸 쿠키', { cookie: `${S.COOKIE}=${'A'.repeat(43)}` }], ['local-first 쿠키 이름', { cookie: `tc_local_sid=${'A'.repeat(43)}` }], ['틀린 열쇠', { [S.KEY_HEADER]: other }]];
    for (const [what, h] of creds) {
      const r = await fetch(base + '/api/state', { headers: h });
      assert.equal(r.status, 401, `${label} ${what}: /api/state`);
      const raw = await r.text();
      assert.deepEqual(JSON.parse(raw), { ok: false, error: S.AUTH_REQUIRED, code: 'AUTH_REQUIRED' });
      assert.ok(!raw.includes('연결코드') && !raw.includes('000123'), `${label} ${what}: 자료 없음`);
      const page = await fetch(base + '/', { headers: h });
      assert.equal(page.status, 401, `${label} ${what}: 화면 첫 장`);
      assert.match(page.headers.get('content-type'), /^text\/plain/);
      assert.equal(await page.text(), S.AUTH_REQUIRED);
      for (const p of ['/api/shutdown', '/api/sync', '/api/conflicts/resolve', '/api/pending-deletes/decide', '/api/retention/confirm', '/api/folder-sync']) {
        const r2 = await fetch(base + p, { method: 'POST', headers: { ...h, origin: base, 'content-type': 'application/json' }, body: '{}' });
        assert.equal(r2.status, 401, `${label} ${what}: ${p}`);
      }
    }
    for (const p of ['/api/shutdown', '/api/sync', '/api/conflicts/resolve', '/api/pending-deletes/decide', '/api/retention/confirm']) {
      const r = await fetch(base + p, { method: 'POST', headers: { [S.KEY_HEADER]: key, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 403, `${label}: Origin 없는 ${p}`);
    }
    assert.equal((await fetch(base + '/api/state', { headers: { [S.KEY_HEADER]: key } })).status, 200, `${label}: 같은 계정 스크립트(열쇠 헤더)`);
    for (const tk of [S.mintLaunchToken(other), '', 'v1.a.1.b']) {
      const r = await fetch(`${base}/launch?t=${tk}`, { redirect: 'manual' });
      assert.equal(r.status, 401, `${label}: 지어낸 실행 토큰`);
      assert.equal(r.headers.get('set-cookie'), null);
      assert.equal(await r.text(), S.LAUNCH_INVALID);
    }
    /* 같은 계정: --open 이 연 주소(브라우저 대신 받아 둔다) → 303 / + 쿠키 → 화면·API */
    const opened = [];
    const { PC원본실행 } = await import(APP + 'main.mjs');
    const exits = [];
    await PC원본실행(f.file, { log: quiet, exit: c => exits.push(c), signals: false, open: true, browser: u => opened.push(u), syncOptions: FAST, analysisSchedule: { initialDelayMs: 3600e3 } });
    assert.deepEqual(exits, [0], `${label}: 이미 켜져 있으면 화면만 열고 0`);
    assert.equal(opened.length, 1);
    /* 127.0.0.1 — localhost 는 브라우저가 [::1] 먼저 붙어 다른 계정이 [::1]:포트 를 잡으면 토큰을 가로챈다(2026-11-25). */
    assert.match(opened[0], new RegExp(`^http://127\\.0\\.0\\.1:${app.conf.port}/launch\\?t=v1\\.`));
    const url = opened[0];
    const r = await fetch(url, { redirect: 'manual' });
    assert.equal(r.status, 303, `${label}: 실행 링크`);
    assert.equal(r.headers.get('location'), '/');
    const sc = r.headers.get('set-cookie');
    assert.ok(sc.startsWith(`${S.COOKIE}=`) && sc.includes('HttpOnly') && sc.includes('SameSite=Strict') && sc.includes('Path=/'), sc);
    const cookie = sc.split(';')[0];
    const st = await fetch(base + '/api/state', { headers: { cookie } });
    assert.equal(st.status, 200, `${label}: 세션 쿠키로 상태`);
    if (!opts.createDb && opts.createDb !== undefined) { /* 준비 전 */ } else assert.ok(String((await st.json()).연결코드).startsWith(`${app.conf.port}.`), '세션이 있으면 연결코드');
    const page = await fetch(base + '/', { headers: { cookie } });
    assert.equal(page.status, 200); assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 401, `${label}: 실행 링크는 1회용`);
    assert.equal((await fetch(base + '/api/state', { headers: { cookie } })).status, 200, '401·403 시도로 꺼지지 않았다');
    await app.stop();
  }
});
