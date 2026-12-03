// 동기화 루프 — 부록 C 모양의 가짜 서버(node:http)로 롱폴·ack 순서·429·야간·push·조회 대행·이관(C9)·정리·자동문자 제외를 시험한다.
// 실제 서버에 닿지 않는다. 이 파일이 가정한 계약(해시 식·page 시작값·queries 위치)은 보고서에 적는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { openStore, createBackupManager, randomKey } from '../src/pc/store/index.mjs';
import { createSyncClient, isIpBlocked, IP_BLOCKED_TEXT, processHandover, hashParts, hashRows, handoverDigest, retentionDatedDigest, ATTENDANCE_ROW, NOTICE_ROW, HANDOVER_ENROLLMENT_ROW } from '../src/pc/sync/index.mjs';
import { sha256Text, rowsText } from '../src/pc/sync/index.mjs';
/* 서버 정본의 해시 함수(pc-queries.js, 순수 함수) — PC 계산값과 교차 검증한다.
   저장소 상대 경로(통합 뒤) → 없으면 환경변수 TC_SERVER_SRC(서버 src 폴더) → 둘 다 없으면 교차검증만 skip 하고 가짜 서버는 PC 식으로 돈다. */
const serverModule = await (async () => {
  const candidates = [new URL('../../backend-base/worker/src/pc-queries.js', import.meta.url).href];
  if (process.env.TC_SERVER_SRC) candidates.push(new URL('pc-queries.js', `file://${process.env.TC_SERVER_SRC.replace(/\/?$/, '/')}`).href);
  for (const href of candidates) { try { return { ...(await import(href)), from: href }; } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; } }
  return null;
})();
if (!serverModule) console.warn('[pc-sync-loop] 서버 pc-queries.js 를 찾지 못해 해시 교차검증을 건너뜁니다(TC_SERVER_SRC=<worker/src> 로 지정 가능).');
const serverSha256 = serverModule ? serverModule.sha256Hex : async t => sha256Text(t);
const serverRowsText = serverModule ? serverModule.rowsText : rowsText;
import { 자동발송 } from '../src/auto.mjs';

const DAY = () => new Date('2026-10-13T03:00:00Z');   // 12:00 KST
const NIGHT = () => new Date('2026-10-13T15:00:00Z'); // 00:00 KST (다음날)
/* 서버 규칙(pc-queries.js classSnapshot · retention.js computeBuckets)대로 행 모양을 만들고 해시한다. */
const srvEnr = rows => rows.map(HANDOVER_ENROLLMENT_ROW).sort((a, b) => a.memberNo < b.memberNo ? -1 : 1);
const by = (...k) => (a, b) => { for (const x of k) { const p = a[x] ?? '', q = b[x] ?? ''; if (p < q) return -1; if (p > q) return 1; } return 0; };
const srvAtt = rows => rows.map(ATTENDANCE_ROW).sort(by('memberNo', 'roundNo'));          // classSnapshot: ORDER BY member_no, round_no, id (안정 정렬 = 삽입 순)
const srvNot = rows => rows.map(NOTICE_ROW).sort(by('memberNo', 'sessionDate'));
const srvRetAtt = rows => rows.map(ATTENDANCE_ROW).sort(by('sessionDate', 'memberNo', 'roundNo')); // computeBuckets: ORDER BY session_date, member_no, round_no, id
const srvRetNot = rows => rows.map(NOTICE_ROW).sort(by('sessionDate', 'memberNo'));
const serverHashParts = async (...parts) => serverSha256(parts.map(serverRowsText).join('\n'));

/** 부록 C 모양의 가짜 서버. 상태는 srv.state 로 들여다본다. */
async function fakeServer() {
  const st = { seq: 0, events: [], acks: [], pushes: [], replies: [], queries: [], requests: [], rate: null, pushResult: null, handover: {}, handoverAcks: [], retention: null, retentionCommits: [], waiters: [] };
  const json = (res, code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => r(b ? JSON.parse(b) : {})); });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    st.requests.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization, install: req.headers['x-pc-install'], at: Date.now() });
    if (st.rate) { const ra = st.rate; st.rate = null; res.setHeader('retry-after', String(ra)); return json(res, 429, { error: 'rate', code: 'PC_RATE', retryAfter: ra }); }
    if (st.ipBlock) return json(res, 403, { ok: false, code: 'IP_NOT_ALLOWED', error: '이 기관은 등록된 WiFi 에서만 쓸 수 있습니다 — 기관 관리자에게 문의해 주십시오.' }); // ★ 2026-10-14 접속 IP 고정
    if (u.pathname === '/api/pc/inbox') {
      st.onInbox?.();
      const after = Number(u.searchParams.get('after')), wait = Number(u.searchParams.get('wait')), limit = Number(u.searchParams.get('limit'));
      const pick = () => st.events.filter(e => e.seq > after).slice(0, limit);
      let evs = pick();
      if (!evs.length && wait > 0) await new Promise(r => { const t = setTimeout(r, wait * 1000); st.waiters.push(() => { clearTimeout(t); r(); }); });
      evs = pick();
      const queries = st.queries.splice(0);
      return json(res, 200, { ok: true, events: evs, nextAfter: evs.length ? evs[evs.length - 1].seq : after, headSeq: st.seq, serverTime: new Date().toISOString(), queries });
    }
    if (u.pathname === '/api/pc/ack') { const b = await read(req); st.ackTries = (st.ackTries || 0) + 1; if (st.ackFail > 0) { st.ackFail--; return json(res, 409, { error: 'not delivered', code: 'ACK_AHEAD' }); } if (b.upTo > st.seq) return json(res, 409, { error: 'ahead', code: 'ACK_AHEAD' }); st.acks.push(b); return json(res, 200, { ok: true, lastAckSeq: b.upTo, purged: { immediate: 0, expired: 0 } }); }
    if (u.pathname === '/api/pc/push') {
      const b = await read(req); st.pushes.push(b);
      const results = b.ops.map(o => st.pushResult?.(o) || { opId: o.opId, status: 'applied', serverRev: 10, ...(o.kind === 'member.new' ? { assigned: { tmpKey: o.key, memberNo: '0100' } } : {}) });
      const head = st.seq, evs = st.events.filter(e => e.seq > Number(b.after)).slice(0, st.pushInboxLimit || 1e9);
      return json(res, 200, { ok: true, results, inbox: { events: evs, nextAfter: evs.length ? evs[evs.length - 1].seq : b.after, ...(st.pushInboxLimit ? { headSeq: head } : {}) } });
    }
    if (u.pathname === '/api/pc/reply') { st.replies.push(await read(req)); return json(res, 200, { ok: true }); }
    let m = u.pathname.match(/^\/api\/pc\/class\/([^/]+)\/handover$/);
    if (m) {
      const h = st.handover[decodeURIComponent(m[1])]; if (!h) return json(res, 404, { error: 'no handover', code: 'HANDOVER_NONE' });
      const part = u.searchParams.get('part'), page = Number(u.searchParams.get('page') || 0), rows = h[part] || [], size = 2;
      return json(res, 200, { ok: true, part, rows: rows.slice(page * size, (page + 1) * size), page, more: (page + 1) * size < rows.length, counts: h.counts, hash: h.hash });
    }
    m = u.pathname.match(/^\/api\/pc\/class\/([^/]+)\/handover\/ack$/);
    if (m) {
      const id = decodeURIComponent(m[1]), h = st.handover[id], b = await read(req); st.handoverAcks.push({ classId: id, ...b });
      const countsMatch = h && ['attendance', 'enrollments', 'notices'].every(k => Number(b.counts?.[k]) === h.counts[k]);
      if (!countsMatch || String(b.hash || '') !== h.hash) return json(res, 409, { error: 'mismatch', code: 'HANDOVER_MISMATCH', server: { counts: h?.counts, hash: h?.hash } });
      h.deleted = true; return json(res, 200, { ok: true, deleted: { attendance: h.attendance.length, enrollments: h.enrollments.length, instructorCodes: 0, notices: h.notices.length, classes: 1 } });
    }
    if (u.pathname === '/api/pc/retention/proposal') return json(res, 200, st.retention ? { ok: true, proposalId: st.retention.proposalId, termsHash: 'th', window: { keepFrom: '2026-09-01' }, expiresAt: 'x', skipped: {}, buckets: st.retention.buckets.map(b => ({ key: b.key, classId: b.classId, month: b.month ?? null, kind: b.kind, counts: b.counts, hash: b.hash })) } : { ok: true, proposalId: null, buckets: [] });
    if (u.pathname === '/api/pc/retention/slice') { const b = st.retention.buckets.find(x => x.key === u.searchParams.get('key')); if (u.searchParams.get('proposalId') !== st.retention.proposalId) return json(res, 409, { code: 'RETENTION_STALE', reason: 'unknown' }); return json(res, 200, { ok: true, key: b?.key, counts: b?.counts, hash: b?.hash, rows: b?.rows || {} }); }
    if (u.pathname === '/api/pc/retention/commit') {
      const b = await read(req); st.retentionCommits.push(b);
      if (b.proposalId !== st.retention?.proposalId) return json(res, 409, { error: 'stale', code: 'RETENTION_STALE', reason: 'unknown' });
      if (!b.backupAt) return json(res, 409, { error: 'backup', code: 'BACKUP_STALE', reason: 'missing' });
      if (st.retention.windowMoved) return json(res, 409, { error: 'moved', code: 'RETENTION_STALE', reason: 'window-moved' });
      const bad = st.retention.buckets.filter(x => b.hashes[x.key] !== x.hash).map(x => x.key);
      if (bad.length) return json(res, 409, { error: 'mismatch', code: 'RETENTION_MISMATCH', buckets: bad });
      return json(res, 200, { ok: true, runId: 'run-1', replay: false, deleted: { attendance: 1 } });
    }
    json(res, 404, { error: 'not found' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const emit = (kind, key, payload, origin = 'web') => { const e = { seq: ++st.seq, opId: `srv-${st.seq}`, kind, key, payload, origin, createdAt: new Date().toISOString() }; st.events.push(e); st.waiters.splice(0).forEach(w => w()); return e; };
  /* 서버 classSnapshot 과 같은 식으로 counts·hash 를 만든다(서버 sha256Hex 로). */
  const setHandover = async (classId, parts) => { const h = { enrollments: srvEnr(parts.enrollments || []), attendance: srvAtt(parts.attendance || []), notices: srvNot(parts.notices || []) }; /* 서버는 스냅숏(정렬된 행)을 그대로 페이지로 자른다 */ h.counts = { attendance: h.attendance.length, enrollments: h.enrollments.length, notices: h.notices.length }; h.hash = await serverHashParts(srvEnr(h.enrollments), srvAtt(h.attendance), srvNot(h.notices)); st.handover[classId] = h; return h; };
  /* retention.js computeBuckets 모양의 묶음. dated: 출결+결석계 한 해시 / enrollments: {memberNo,status,createdAt} */
  const setRetention = async (proposalId, list, extra = {}) => { const buckets = []; for (const b of list) { if (b.kind === 'enrollments') buckets.push({ ...b, key: `${b.classId}|enrollments`, counts: { enrollmentsInactive: b.rows.enrollments.length }, hash: await serverSha256(serverRowsText(b.rows.enrollments)) }); else buckets.push({ ...b, key: `${b.classId}|${b.month}`, counts: { attendance: b.rows.attendance.length, notices: (b.rows.notices || []).length }, hash: await serverHashParts(srvRetAtt(b.rows.attendance), srvRetNot(b.rows.notices || [])) }); } st.retention = { proposalId, buckets, ...extra }; return st.retention; };
  return { state: st, url: `http://127.0.0.1:${server.address().port}`, emit, setHandover, setRetention, close: () => new Promise(r => server.close(r)), count: p => st.requests.filter(r => r.path === p).length };
}

async function rig(t, { now = DAY, badBackup = false, ...opts } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pc-sync-'));
  const srv = await fakeServer();
  const store = openStore(path.join(dir, 'db', 'yh.sqlite'), 'yh');
  store.upsertClass({ id: 'c1', name: '수업A' }, { source: 'bootstrap', serverRev: 1 });
  store.upsertMember({ memberNo: '0001', name: '가상회원', phone: '01000000001' }, { source: 'bootstrap' });
  store.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'active' }, { source: 'bootstrap' });
  const backupKey = randomKey(), backupDirectory = path.join(dir, badBackup ? 'file.txt/x' : 'backup');
  if (badBackup) await fs.writeFile(path.join(dir, 'file.txt'), 'x');
  const backup = createBackupManager(store, { backupDirectory, backupKey, debounceMs: 10 });
  const sync = createSyncClient({ store, backup, server: srv.url, syncKey: 'tcsync_test', pcInstallId: 'inst-1', now, longPollSeconds: 1, nightIntervalMs: 80, minBackoffMs: 30, maxBackoffMs: 200, minPollGapMs: 0, autoRetentionCheck: false, log: { warn() {}, error() {} }, ...opts });
  t.after(async () => { await sync.stop(); await backup.close(); store.close(); await srv.close(); await fs.rm(dir, { recursive: true, force: true }); });
  return { srv, store, backup, sync, dir, backupDirectory, backupKey };
}
const until = async (fn, ms = 4000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('시간 초과: ' + fn.toString()); await new Promise(r => setTimeout(r, 15)); } };

test('롱폴: 웹 [저장] 사건이 들어오면 즉시 받아 반영 → 백업 → markAcked → ack 순서, 응답 헤더에 키·설치ID', async t => {
  const { srv, store, sync } = await rig(t);
  sync.start();
  await until(() => srv.count('/api/pc/inbox') >= 1);
  assert.equal(srv.state.requests[0].auth, 'Bearer tcsync_test'); assert.equal(srv.state.requests[0].install, 'inst-1');
  assert.equal(srv.state.requests.find(r => r.path === '/api/pc/inbox').query.wait, '1', '운영시간은 롱폴');
  const t0 = Date.now();
  srv.emit('attendance.set', 'c1|0001|2026-10-13', { roundNo: 1, status: '결석', recordedAt: new Date().toISOString(), recordedBy: 'web', rowVersion: 1 });
  srv.emit('intervention.record', 'iv-1', { classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', action: '유선연락', reasons: [], recordedBy: '담당', recordedAt: new Date().toISOString() });
  await until(() => srv.state.acks.length >= 1);
  assert.ok(Date.now() - t0 < 4000, '롱폴이라 사건 직후 받는다(병렬 부하 여유 포함)');
  assert.equal(store.getAttendance('c1', '0001', '2026-10-13').status, '결석'); assert.equal(store.getIntervention('iv-1').action, '유선연락');
  const ack = srv.state.acks[0], b = store.latestBackup();
  assert.equal(ack.upTo, 2); assert.equal(ack.backupAt, b.at); assert.equal(ack.dbHash, b.db_hash); assert.ok(b.ack_seq >= 2, '백업이 ack 대상 seq 를 담는다');
  assert.deepEqual(store.inboxCursor(), { last_seq: 2, acked_seq: 2 });
  const s = sync.status(); assert.ok(s.lastPollAt && s.lastAckAt); assert.equal(s.inboxUnacked, 0); assert.equal(s.mode, 'day'); assert.equal(s.events.applied, 2);
  // 서버가 같은 사건을 다시 주어도(재수신) 중복 0
  srv.state.events[0].seq = 3; srv.state.seq = 3; srv.state.waiters.splice(0).forEach(w => w());
  await until(() => srv.state.acks.length >= 2);
  assert.equal(store.counts().attendance, 1); assert.equal(store.counts().operations, 2);
});

test('ack 순서 강제: 백업이 실패하면 반영은 되지만 ack 는 나가지 않고, 백업이 살아나면 그때 ack', async t => {
  const { srv, store, sync, backup, dir } = await rig(t, { badBackup: true });
  sync.start();
  srv.emit('attendance.set', 'c1|0001|2026-10-13', { status: '출석' });
  await until(() => store.getAttendance('c1', '0001', '2026-10-13')?.status === '출석');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(srv.state.acks.length, 0, '백업 없이는 ack 없음'); assert.deepEqual(store.inboxCursor(), { last_seq: 1, acked_seq: 0 });
  assert.ok(sync.status().lastError, '오류가 상태에 보인다'); assert.ok(sync.status().backup.error);
  // 백업 폴더를 고친다 → 다음 사이클에서 백업 → ack
  await fs.rm(path.join(dir, 'file.txt'), { force: true });
  await until(() => srv.state.acks.length >= 1, 6000);
  assert.equal(srv.state.acks[0].upTo, 1); assert.equal(store.inboxCursor().acked_seq, 1); assert.equal(backup.state.error, null);
});

test('429 는 Retry-After 만큼 쉬고, 야간은 wait=0 간격 폴링, 네트워크 오류는 후퇴하며 stop 은 즉시', async t => {
  const { srv, sync } = await rig(t, { now: NIGHT });
  srv.state.rate = 1; // 첫 요청에 429 Retry-After:1
  sync.start();
  await until(() => srv.count('/api/pc/inbox') >= 1);
  const first = srv.state.requests.find(r => r.path === '/api/pc/inbox').at;
  await until(() => sync.status().rateLimitedUntil);
  await until(() => srv.count('/api/pc/inbox') >= 2, 3000);
  const second = srv.state.requests.filter(r => r.path === '/api/pc/inbox')[1];
  assert.ok(second.at - first >= 900, `Retry-After 1초를 지킨다(${second.at - first}ms)`);
  assert.equal(second.query.wait, '0', '야간은 wait=0'); assert.equal(sync.status().mode, 'night');
  await until(() => srv.count('/api/pc/inbox') >= 4, 3000);
  const gaps = srv.state.requests.filter(r => r.path === '/api/pc/inbox').slice(1).map((r, i, a) => i ? r.at - a[i - 1].at : null).filter(x => x != null);
  assert.ok(gaps.every(g => g >= 60), `야간 간격(80ms) 유지: ${gaps}`);
  await sync.stop(); assert.equal(sync.status().running, false);
  // 네트워크 오류 후퇴: 닫힌 포트
  const dead = createSyncClient({ store: openStore(':memory:', 'yh'), backup: { backupNow: async () => ({}) , state: {} }, server: 'http://127.0.0.1:1', now: DAY, minBackoffMs: 20, maxBackoffMs: 50, log: { warn() {}, error() {} } });
  dead.start(); await until(() => dead.status().backoffMs >= 40, 3000); assert.match(dead.status().lastError, /연결하지 못했/); await dead.stop();
});

test('push: PC 변경 즉시 올림 → markPushed·markSynced·회원번호 발급, 거절은 보존+충돌 기록, 응답 동봉 inbox 처리', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', status: '출석' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p1', kind: 'attendance.set', key: 'c1|0001|2026-10-13', payload: { status: '출석' }, baseRev: 1 });
  store.upsertMember({ memberNo: 'tmp-a', name: '새회원' }, { source: 'pc' }); store.upsertEnrollment({ classId: 'c1', memberNo: 'tmp-a', status: 'active' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p2', kind: 'member.new', key: 'tmp-a', payload: { tmpKey: 'tmp-a', name: '새회원' } });
  store.enqueueOutbox({ opId: 'p3', kind: 'class.upsert', key: 'c1', payload: { cap: 'x' } });
  srv.state.pushResult = o => o.opId === 'p3' ? { opId: 'p3', status: 'rejected', code: 'INVALID' } : null;
  srv.emit('terms.put', 'terms', { terms: [{ id: 't1', name: '2학기', startDate: '2026-09-01', endDate: '2026-12-20' }] });
  const n = await sync.pushNow();
  assert.equal(n, 3); assert.equal(srv.state.pushes.length, 1); assert.deepEqual(srv.state.pushes[0].ops.map(o => o.opId), ['p1', 'p2', 'p3']); assert.equal(srv.state.pushes[0].after, 0);
  assert.equal(store.pendingOutbox().length, 0);
  const att = store.getAttendance('c1', '0001', '2026-10-13'); assert.equal(att.dirty, 0); assert.equal(att.server_rev, 10);
  assert.equal(store.getMember('tmp-a'), null); assert.equal(store.getEnrollment('c1', '0100').status, 'active', '회원번호 발급 반영');
  assert.ok(store.listConflicts().some(c => c.field === 'push.rejected' && c.key === 'c1')); assert.equal(sync.status().pushed.rejected, 1);
  assert.equal(store.termWindow({ today: '2026-10-13' }).termId, 't1', 'push 응답에 동봉된 inbox 를 처리'); assert.equal(store.inboxCursor().last_seq, 1);
  await sync.ackNow(); assert.equal(srv.state.acks[0].upTo, 1);
  // 두 번 올리지 않는다
  await sync.pushNow(); assert.equal(srv.state.pushes.length, 1);
});

test('sync.resolveConflictWithWeb: 웹 값 적용 뒤 바로 push(attendance.set), status() 는 저장소 close 뒤에도 예외 없이 {closed:true}', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-12', status: '결석', roundNo: 2 }, { source: 'pc' });
  store.recordConflict({ key: 'c1|0001|2026-10-12', field: 'status', pcValue: '결석', webValue: '출석', chosen: 'pc' });
  const id = store.listConflicts()[0].id;
  const r = await sync.resolveConflictWithWeb(id);
  assert.equal(r.applied, 'attendance');
  assert.equal(srv.state.pushes.length, 1); const op = srv.state.pushes[0].ops[0];
  assert.deepEqual([op.kind, op.key, op.payload.status, op.payload.roundNo], ['attendance.set', 'c1|0001|2026-10-12', '출석', 2]);
  assert.equal(store.pendingOutbox().length, 0); assert.equal(store.getAttendance('c1', '0001', '2026-10-12').dirty, 0, 'push 반영 뒤 markSynced');
  assert.equal(sync.status().conflictsOpen, 0);
  const other = openStore(':memory:', 'yh');
  const s2 = createSyncClient({ store: other, backup: { backupNow: async () => ({}), state: {} }, server: srv.url, now: DAY, log: { warn() {}, error() {} } });
  other.close();
  const st = s2.status(); assert.equal(st.closed, true); assert.equal(st.running, false);
});

test('서버 ack 실패(409) 뒤: 새 사건이 없어도 다음 사이클에 같은 upTo 로 다시 보내고, 첫머리 ack 거절은 push·inbox 를 막지 않는다', async t => {
  const { srv, store, sync } = await rig(t);
  srv.emit('attendance.set', 'c1|0001|2026-10-13', { status: '출석', roundNo: 1 });
  srv.state.ackFail = 2;
  await assert.rejects(sync.syncNow(), e => e.code === 'ACK_AHEAD');
  assert.equal(store.inboxCursor().acked_seq, 1, '로컬 markAcked 는 됐다'); assert.equal(srv.state.acks.length, 0);
  // 두 번째 사이클: 첫머리 ack 재전송이 또 409 — 그래도 push·inbox 는 돈다
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-12', status: '결석', roundNo: 0 }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p-ack', kind: 'attendance.set', key: 'c1|0001|2026-10-12', payload: { status: '결석', roundNo: 0 } });
  const polls = srv.count('/api/pc/inbox');
  assert.equal(await sync.syncNow(), 0, '새 사건 없음');
  assert.equal(srv.state.pushes.length, 1, '첫머리 ack 가 409 여도 push 가 나갔다'); assert.equal(srv.count('/api/pc/inbox'), polls + 1, 'inbox 도 받았다');
  // 같은 사이클 끝(inbox 처리 뒤 ack)에서 같은 upTo 재전송 → 성공
  assert.equal(srv.state.ackTries, 3); assert.equal(srv.state.acks.length, 1); assert.equal(srv.state.acks[0].upTo, 1); assert.ok(srv.state.acks[0].backupAt);
  assert.equal(sync.status().ackRetry, null);
  await sync.syncNow(); assert.equal(srv.state.ackTries, 3, '확정된 뒤엔 다시 보내지 않는다');
  // 새 사건 1건 → ack 409 한 번(사이클 실패) → 다음 syncNow 가 새 사건 없이도 같은 upTo(2) 로 다시
  srv.emit('attendance.set', 'c1|0001|2026-10-11', { status: '출석', roundNo: 2 });
  srv.state.ackFail = 1;
  await assert.rejects(sync.syncNow(), e => e.code === 'ACK_AHEAD');
  await sync.syncNow();
  assert.deepEqual(srv.state.acks.map(a => a.upTo), [1, 2]);
});

test('C1 순서(종단 검수 4b·4d): push 시점보다 앞선 웹 사건(동봉 inbox)은 미전송 표식이 살아 있을 때 반영 → PC 값 유지·충돌 기록, 서버 통지는 중복 기록 안 함', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '출석', roundNo: 2 }, { source: 'bootstrap' });
  // 오프라인 동안 PC 가 결석으로, 웹이 공결로 같은 칸을 고침(웹 사건이 먼저 서버에 쌓임)
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '결석' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p-c1', kind: 'attendance.set', key: 'c1|0001|2026-10-07', payload: { roundNo: 2, status: '결석', prevStatus: '출석' } });
  srv.emit('attendance.set', 'c1|0001|2026-10-07', { roundNo: 2, status: '공결', recordedAt: '2026-10-13T00:00:00Z', recordedBy: 'web' });
  srv.emit('conflict.notice', 'c1|0001|2026-10-07', { field: 'status', webValue: '공결', pcValue: '결석' }, 'pc');   // 서버가 PC 값으로 덮으며 보내는 통지
  // 수업 칸·명단도 같은 구조: PC 미전송 장소 vs 앞선 웹 장소
  store.upsertClass({ id: 'c1', place: 'PC장소' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p-c2', kind: 'class.upsert', key: 'c1', payload: { place: 'PC장소' } });
  srv.emit('class.upsert', 'c1', { place: '웹장소' });
  srv.state.pushResult = o => ({ opId: o.opId, status: 'applied', serverRev: 'r', ...(o.kind === 'attendance.set' ? { recordedAt: '2026-10-13T05:00:00.000Z', recordedBy: 'pc' } : {}) });
  await sync.pushNow();
  const att = store.getAttendance('c1', '0001', '2026-10-07');
  assert.equal(att.status, '결석', 'PC 원본이 자기 수정을 잃지 않는다'); assert.equal(store.getClass('c1').place, 'PC장소');
  assert.deepEqual([att.recorded_at, att.recorded_by, att.dirty], ['2026-10-13T05:00:00.000Z', 'pc', 0], '서버가 적은 기록 시각·기록자로 맞춤(이관 해시)');
  const cf = store.listConflicts().filter(c => c.key === 'c1|0001|2026-10-07' && c.field === 'status');
  assert.equal(cf.length, 1, '충돌 한 건(서버 통지와 중복 없음)'); assert.deepEqual([cf[0].pc_value, cf[0].web_value, cf[0].chosen], ['결석', '공결', 'pc']);
  assert.ok(store.listConflicts().some(c => c.key === 'c1' && c.field === 'place' && c.web_value === '웹장소'));
  assert.equal(store.inboxCursor().last_seq, 3); assert.equal(store.pendingOutbox().length, 0);
  // 그 뒤(push 이후)의 웹 사건은 그대로 반영된다
  srv.emit('attendance.set', 'c1|0001|2026-10-07', { roundNo: 2, status: '출석', recordedBy: 'web' });
  await sync.syncNow();
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').status, '출석');
});

test('appliedAtSeq 경계(재검수 4e): 서버가 PC 값을 적용한 뒤 생긴 웹 사건(seq > appliedAtSeq)은 웹이 최신 — 정상 반영, 앞선 것만 C1', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '출석', roundNo: 2 }, { source: 'bootstrap' });
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-08', status: '출석', roundNo: 3 }, { source: 'bootstrap' });
  for (const [d, r] of [['2026-10-07', 2], ['2026-10-08', 3]]) {
    store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: d, status: '결석' }, { source: 'pc' });
    store.enqueueOutbox({ opId: `p-${d}`, kind: 'attendance.set', key: `c1|0001|${d}`, payload: { roundNo: r, status: '결석' } });
  }
  srv.emit('attendance.set', 'c1|0001|2026-10-08', { roundNo: 3, status: '공결', recordedBy: 'web' });   // seq 1: PC 적용 **전** 웹 저장
  // 서버가 두 op 를 seq 1 시점에 적용했다고 답하고, 그 **뒤** 웹이 10-07 을 공결로(seq 2) — 동봉 inbox 에 둘 다
  srv.state.pushResult = o => { if (o.opId === 'p-2026-10-08' && srv.state.seq === 1) srv.emit('attendance.set', 'c1|0001|2026-10-07', { roundNo: 2, status: '공결', recordedBy: 'web', recordedAt: 'tW' }); return { opId: o.opId, status: 'applied', serverRev: 'tS', recordedAt: 'tS', recordedBy: 'pc', appliedAtSeq: 1 }; };
  await sync.pushNow();
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').status, '공결', '★ PC 적용 뒤 웹 저장은 웹 값(서버와 같음)');
  assert.equal(store.getAttendance('c1', '0001', '2026-10-08').status, '결석', 'PC 적용 전 웹 저장은 C1(PC 값)');
  assert.ok(store.listConflicts().some(c => c.key === 'c1|0001|2026-10-08' && c.web_value === '공결'));
  assert.ok(!store.listConflicts().some(c => c.key === 'c1|0001|2026-10-07'), '웹 최신은 충돌 아님');
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').recorded_at, 'tW', '서버 적용 시각으로 덮지 않는다');
  assert.equal(store.pendingOutbox().length, 0);
});

test('동봉 inbox 이어 받기는 첫 응답의 headSeq 까지만 — 그 뒤 생긴 웹 사건은 표식을 내린 뒤 정상 반영', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '출석', roundNo: 2 }, { source: 'bootstrap' });
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '결석' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p-h', kind: 'attendance.set', key: 'c1|0001|2026-10-07', payload: { roundNo: 2, status: '결석' } });
  srv.emit('class.upsert', 'c1', { place: '웹1' }); srv.emit('class.upsert', 'c1', { cap: 12 });   // push 전 사건 2건(머리 = 2)
  srv.state.pushInboxLimit = 1;   // 동봉 inbox 가 잘려 이어 받기가 필요
  srv.state.onInbox = () => { srv.state.onInbox = null; srv.emit('attendance.set', 'c1|0001|2026-10-07', { roundNo: 2, status: '공결', recordedBy: 'web', recordedAt: 'tW' }); };  // 첫 머리 **뒤** 웹 저장
  await sync.pushNow();
  assert.equal(store.getClass('c1').cap, 12, '머리까지는 이어 받음');
  await sync.syncNow();
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').status, '공결', '★ 머리 뒤 웹 사건은 PC 가 이긴 것으로 다루지 않는다');
  assert.ok(!store.listConflicts().some(c => c.key === 'c1|0001|2026-10-07'));
});

test('새 참여자(tmp-): member.new 를 먼저 보내고, tmp 키 작업은 번호 확정·키 교체 뒤 다음 묶음으로 / 거절은 화면 상태에 보인다', async t => {
  const { srv, store, sync } = await rig(t);
  store.upsertMember({ memberNo: 'tmp-z', name: '새사람' }, { source: 'excel' }); store.upsertEnrollment({ classId: 'c1', memberNo: 'tmp-z', status: 'active' }, { source: 'excel' });
  store.enqueueOutbox({ opId: 'n1', kind: 'member.new', key: 'tmp-z', payload: { tmpKey: 'tmp-z', name: '새사람', classId: 'c1' } });
  store.setAttendance({ classId: 'c1', memberNo: 'tmp-z', sessionDate: '2026-10-07', status: '출석', roundNo: 41 }, { source: 'excel' });
  store.enqueueOutbox({ opId: 'n2', kind: 'attendance.set', key: 'c1|tmp-z|2026-10-07', payload: { roundNo: 41, status: '출석' } });
  await sync.pushNow();
  assert.equal(srv.state.pushes.length, 2);
  assert.deepEqual(srv.state.pushes[0].ops.map(o => o.kind), ['member.new'], '첫 묶음엔 tmp 키 작업을 싣지 않는다');
  assert.deepEqual(srv.state.pushes[1].ops.map(o => o.key), ['c1|0100|2026-10-07'], '번호 확정 뒤 정식 번호 키로');
  assert.equal(store.getMember('tmp-z'), null); assert.equal(store.getEnrollment('c1', '0100').status, 'active');
  // 거절: 표식은 내리되 conflicts·상태에 남고 행은 dirty 그대로
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '결석', roundNo: 40 }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'r1', kind: 'attendance.set', key: 'c1|0001|2026-10-06', payload: { roundNo: 40, status: '결석' } });
  srv.state.pushResult = o => ({ opId: o.opId, status: 'rejected', code: 'BAD_ROUND' });
  await sync.pushNow();
  const st = sync.status();
  assert.equal(st.pushRejectedOpen, 1); assert.equal(store.getAttendance('c1', '0001', '2026-10-06').dirty, 1, '거절된 행은 dirty 유지');
  const rc = store.listConflicts().find(c => c.field === 'push.rejected');
  assert.equal(rc.pc_value.kind, 'attendance.set'); assert.equal(rc.web_value, 'BAD_ROUND');
});

test('수업 이관: PC 가 서버에 확정시키지 못한(dirty) 행이 서버 값과 다르면 덮지 않고 mismatch(pc-unsynced)·ack 없음 — 종단 검수 5b', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '결석', roundNo: 2 }, { source: 'excel' }); // 거절돼 dirty 로 남은 PC 수정(미전송 없음)
  const h = await srv.setHandover('c1', { enrollments: [{ memberNo: '0001', name: '가상회원', status: 'active' }], attendance: [{ memberNo: '0001', sessionDate: '2026-10-07', roundNo: 2, status: '출석', recordedAt: 't1', recordedBy: 'web' }], notices: [] });
  srv.emit('class.end', 'c1', { requestedAt: '2026-10-13T01:00:00Z', counts: h.counts, hash: h.hash });
  await sync.syncNow();
  const log = store.getHandover('c1');
  assert.equal(log.status, 'mismatch'); assert.equal(log.counts.pcUnsynced, 1); assert.deepEqual(log.counts.keys, ['c1|0001|2026-10-07']);
  assert.equal(sync.status().handovers.c1.reason, 'pc-unsynced');
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').status, '결석', 'PC 원본 값 유지');
  assert.equal(srv.state.handoverAcks.length, 0, 'ack 하지 않는다(서버가 지우지 않게)'); assert.ok(!srv.state.handover.c1.deleted);
  assert.notEqual(store.getClass('c1').status, 'ended');
  assert.deepEqual(log.counts.items[0].pc.status, '결석'); assert.equal(log.counts.items[0].server.status, '출석', '화면이 보일 PC 값·서버 값');
  // [서버 값 받기] — PC 가 고른 것이므로 기록을 남기고, 남은 칸이 없으니 이관을 저절로 다시 한다
  await assert.rejects(sync.resolveHandoverUnsynced('c1', 'c1|0001|2026-10-99', 'server'), e => e.code === 'stale');
  const r = await sync.resolveHandoverUnsynced('c1', 'c1|0001|2026-10-07', 'server');
  assert.equal(r.remaining, 0); assert.equal(r.handover, 'acked');
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').status, '출석'); assert.equal(store.getAttendance('c1', '0001', '2026-10-07').dirty, 0);
  assert.ok(store.recentAudit(50).some(a => a.op === 'handover.accept-server' && a.key === 'c1|0001|2026-10-07'), '서버 값 받기 기록');
  assert.equal(srv.state.handoverAcks.length, 1);
});

test('이관 pc-unsynced [PC 값을 다시 올리기] — 재push 뒤 이관 자동 재시도, PC 값이 서버에 가고 이관 완료', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '결석', roundNo: 2 }, { source: 'excel' });
  const row = st => ({ memberNo: '0001', sessionDate: '2026-10-07', roundNo: 2, status: st, recordedAt: 't1', recordedBy: 'web' });
  const h = await srv.setHandover('c1', { enrollments: [{ memberNo: '0001', name: '가상회원', status: 'active' }], attendance: [row('출석')], notices: [] });
  srv.emit('class.end', 'c1', { requestedAt: '2026-10-13T01:00:00Z', counts: h.counts, hash: h.hash });
  await sync.syncNow();
  assert.equal(store.getHandover('c1').status, 'mismatch');
  // 서버가 PC 의 재push 를 받으면 이관 스냅숏도 PC 값이 된다(진짜 서버와 같게 흉내)
  srv.state.pushResult = o => { if (o.kind === 'attendance.set') srv.setHandover('c1', { enrollments: [{ memberNo: '0001', name: '가상회원', status: 'active' }], attendance: [{ ...row(o.payload.status), recordedAt: 'tP', recordedBy: 'pc:excel' }], notices: [] }); return { opId: o.opId, status: 'applied', serverRev: 'tP', recordedAt: 'tP', recordedBy: 'pc:excel' }; };
  const pushes = srv.state.pushes.length;
  const r = await sync.resolveHandoverUnsynced('c1', 'c1|0001|2026-10-07', 'pc');
  const op = srv.state.pushes.slice(pushes).flatMap(p => p.ops).find(o => o.key === 'c1|0001|2026-10-07');
  assert.deepEqual([op.kind, op.payload.status, op.payload.roundNo, op.payload.prevStatus], ['attendance.set', '결석', 2, '출석']);
  assert.equal(r.remaining, 0); assert.equal(store.getHandover('c1').status, 'acked', '자동 재시도로 이관 완료');
  assert.equal(store.getAttendance('c1', '0001', '2026-10-07').status, '결석', 'PC 값 유지');
  assert.ok(store.recentAudit(50).some(a => a.op === 'handover.repush'));
});

test('조회 대행: inbox 의 queries 와 query.interventions 사건에 /api/pc/reply 로 답한다(이름 없음)', async t => {
  const { srv, store, sync } = await rig(t);
  store.recordIntervention({ id: 'iv-9', classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', action: '대면', recordedBy: 'pc' });
  srv.state.queries.push({ id: 'q1', kind: 'interventions', params: { date: '2026-10-13' } });
  srv.emit('query.interventions', 'q2', { queryId: 'q2', params: { memberNo: '0001' } });
  await sync.syncNow();
  assert.equal(srv.state.replies.length, 2);
  const r1 = srv.state.replies.find(r => r.queryId === 'q1'); assert.equal(r1.payload.items[0].id, 'iv-9'); assert.equal(r1.payload.items[0].name, undefined);
  assert.equal(srv.state.replies.find(r => r.queryId === 'q2').payload.items.length, 1);
  assert.equal(sync.status().queriesAnswered, 2);
});

test('수업 종료 이관: C9 미전송 push 먼저 → 전부 받기(페이지) → 저장·종료 → 건수·해시 대조 → 백업 → ack 에 해시', async t => {
  const { srv, store, sync } = await rig(t);
  store.upsertMember({ memberNo: '0002', name: '가상둘' }, { source: 'bootstrap' });
  // PC 미전송 출결(서버엔 없음) — C9: push 한 뒤에야 이관을 받아야 한다
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '출석', recordedAt: 'tA' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p1', kind: 'attendance.set', key: 'c1|0001|2026-10-07', payload: { status: '출석' } });
  const rows = [
    { memberNo: '0001', sessionDate: '2026-10-06', roundNo: 1, status: '결석', recordedAt: 't1', recordedBy: 'web' },
    { memberNo: '0002', sessionDate: '2026-10-06', roundNo: 1, status: '출석', recordedAt: 't1', recordedBy: 'web' },
    { memberNo: '0001', sessionDate: '2026-10-07', roundNo: 2, status: '출석', recordedAt: 'tA', recordedBy: 'pc' },
  ];
  const h = await srv.setHandover('c1', { enrollments: [{ memberNo: '0001', name: '가상회원', status: 'active' }, { memberNo: '0002', name: '가상둘', status: 'inactive' }], attendance: rows, notices: [{ memberNo: '0002', sessionDate: '2026-10-06', submittedAt: 't0', method: 'web' }] });
  srv.emit('class.end', 'c1', { requestedAt: '2026-10-13T01:00:00Z', requestedBy: 'admin', counts: { attendance: 3, enrollments: 2, notices: 1 }, hash: h.hash });
  await sync.syncNow();
  const order = srv.state.requests.map(r => r.path);
  assert.ok(order.indexOf('/api/pc/push') < order.indexOf('/api/pc/class/c1/handover'), 'C9: push 가 이관 받기보다 먼저');
  const pages = srv.state.requests.filter(r => r.path === '/api/pc/class/c1/handover' && r.query.part === 'attendance').map(r => r.query.page); assert.deepEqual(pages, ['0', '1'], '페이지 0 부터 이어받기');
  const log = store.getHandover('c1');
  assert.equal(log.status, 'acked'); assert.equal(log.hash, h.hash); assert.deepEqual(log.counts, { enrollments: 2, attendance: 3, notices: 1 });
  assert.equal(store.getClass('c1').status, 'ended'); assert.equal(store.getClass('c1').ended_at, '2026-10-13T01:00:00Z');
  assert.equal(store.getAttendance('c1', '0002', '2026-10-06').status, '출석'); assert.equal(store.getEnrollment('c1', '0002').status, 'inactive'); assert.equal(store.classCounts('c1').notices, 1);
  const ack = srv.state.handoverAcks[0]; assert.equal(ack.hash, h.hash); assert.ok(ack.backupAt && ack.backupAt <= store.latestBackup().at && store.counts().backups >= 1, 'ack 의 backupAt 은 실제 스냅숏'); assert.ok(h.deleted);
  assert.equal(sync.status().handovers.c1.status, 'acked');
  // 불일치: 서버가 알리는 건수가 PC 에 저장된 행 수와 다르면(서버가 더 가졌다고 주장) mismatch, ack 없음. class.end 의 hash 는 push 뒤 낡을 수 있어 GET 응답 값이 기준이다(C9)
  store.upsertClass({ id: 'c2', name: '수업B' }, { source: 'bootstrap' });
  const h2 = await srv.setHandover('c2', { enrollments: [{ memberNo: '0001', name: '가상회원', status: 'active' }], attendance: [{ memberNo: '0001', sessionDate: '2026-10-01', roundNo: 1, status: '출석', recordedAt: 't' }] });
  h2.counts = { ...h2.counts, attendance: 2 };
  srv.emit('class.end', 'c2', { requestedAt: '2026-10-13T01:00:00Z', counts: {}, hash: 'deadbeef' + h2.hash.slice(8) });
  await sync.syncNow();
  assert.equal(store.getHandover('c2').status, 'mismatch'); assert.equal(sync.status().handovers.c2.reason, 'counts'); assert.equal(srv.state.handoverAcks.filter(a => a.classId === 'c2').length, 0, '불일치면 ack 하지 않는다'); assert.ok(!h2.deleted);
  assert.equal(sync.status().handoversPending, 1);
  // 전송 손상(서버 표 해시가 행과 안 맞음)도 mismatch
  store.upsertClass({ id: 'c3', name: '수업C' }, { source: 'bootstrap' });
  const h3 = await srv.setHandover('c3', { attendance: [{ memberNo: '0001', sessionDate: '2026-10-02', status: '출석', recordedAt: 't' }] }); h3.hash = 'bad' + h3.hash.slice(3);
  srv.emit('class.end', 'c3', { requestedAt: '2026-10-13T01:00:00Z', counts: {}, hash: h3.hash });
  await sync.syncNow();
  assert.equal(store.getHandover('c3').status, 'mismatch'); assert.equal(srv.state.handoverAcks.filter(a => a.classId === 'c3').length, 0);
  assert.equal(store.getClass('c3').status, 'active', '손상 전송은 종료 처리도 하지 않는다');
});

test('C9 단위: 미전송이 있으면 pushFirst 를 먼저 부르고, pushFirst 없이 미전송이 남아 있으면 이관을 받지 않는다', async t => {
  const { srv, store, backup } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-07', status: '출석' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p1', kind: 'attendance.set', key: 'c1|0001|2026-10-07', payload: { status: '출석' } });
  const h = await srv.setHandover('c1', { enrollments: [{ memberNo: '0001', name: '가상회원', status: 'active' }], attendance: [{ memberNo: '0001', sessionDate: '2026-10-07', roundNo: 1, status: '출석', recordedAt: 't' }] });
  store.upsertHandover({ classId: 'c1', status: 'pending', requestedAt: 't0', counts: {}, hash: h.hash });
  const r0 = await processHandover({ api: (await import('../src/pc/sync/index.mjs')).createApi({ server: srv.url }), store, backup, classId: 'c1', pushFirst: null });
  assert.equal(r0.status, 'pending-push'); assert.equal(srv.count('/api/pc/class/c1/handover'), 0, '미전송이 남아 있으면 이관을 받지 않는다');
  const calls = [];
  const api = (await import('../src/pc/sync/index.mjs')).createApi({ server: srv.url });
  const spyApi = { ...api, handover: (...a) => { calls.push('handover'); return api.handover(...a); } };
  const r1 = await processHandover({ api: spyApi, store, backup, classId: 'c1', pushFirst: async () => { calls.push('push'); store.markPushed('p1', {}); } });
  assert.equal(r1.status, 'acked'); assert.equal(calls[0], 'push', 'push 가 이관 받기보다 먼저');
});

test('학기 정리: 제안 대조(서버 식 해시) → 다르면 slice 합치고 재대조 → 퇴록 묶음 → 조건 검사 → 백업 → commit(모든 key) → retention_log', async t => {
  const { srv, store, sync, backup } = await rig(t);
  store.upsertMember({ memberNo: '0002', name: '가상둘' }, { source: 'bootstrap' });
  store.upsertEnrollment({ classId: 'c1', memberNo: '0002', status: 'inactive' }, { source: 'bootstrap' });
  const att = [{ memberNo: '0001', roundNo: 1, sessionDate: '2026-05-10', status: '출석', recordedAt: 't1', recordedBy: 'web' }, { memberNo: '0001', roundNo: 2, sessionDate: '2026-05-17', status: '결석', recordedAt: 't2', recordedBy: 'web' }];
  const notices = [{ memberNo: '0001', sessionDate: '2026-05-17', submittedAt: 't3', method: 'web' }];
  await srv.setRetention('prop-1', [{ classId: 'c1', month: '2026-05', kind: 'dated', rows: { attendance: att, notices } }, { classId: 'c1', kind: 'enrollments', rows: { enrollments: [{ memberNo: '0002', status: 'inactive', createdAt: '2026-01-01T00:00:00Z' }] } }]);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-05-10', roundNo: 1, status: '출석', recordedAt: 't1', recordedBy: 'web' }, { source: 'bootstrap' }); // 두 번째 줄·결석계는 PC 에 없다
  const r = await sync.checkRetention();
  assert.equal(r.ok, true, JSON.stringify(r.buckets));
  assert.deepEqual(r.buckets.map(b => b.key), ['c1|2026-05', 'c1|enrollments']);
  assert.deepEqual(r.buckets[0].pc.counts, { attendance: 2, notices: 1 }, 'slice 로 빠진 행을 합쳤다');
  assert.equal(store.getAttendance('c1', '0001', '2026-05-17').status, '결석'); assert.equal(store.classCounts('c1').notices, 1);
  assert.ok(r.blockers.includes('24시간 내 백업이 없습니다.'));
  await assert.rejects(sync.confirmRetention('prop-1'), e => e.code === 'RETENTION_BLOCKED');
  assert.equal(srv.state.retentionCommits.length, 0, '조건 미달이면 commit 요청 자체가 없다');
  await assert.rejects(sync.confirmRetention('prop-9'), e => e.code === 'RETENTION_STALE');
  await backup.backupNow();
  const res = await sync.confirmRetention('prop-1');
  assert.equal(res.runId, 'run-1');
  const sent = srv.state.retentionCommits[0];
  assert.deepEqual(Object.keys(sent.hashes).sort(), ['c1|2026-05', 'c1|enrollments'], '모든 묶음의 해시');
  assert.equal(sent.hashes['c1|2026-05'], srv.state.retention.buckets[0].hash); assert.ok(sent.backupAt);
  assert.equal(store.listRetention()[0].proposal_id, 'prop-1'); assert.equal(store.listRetention()[0].counts.attendance, 2); assert.equal(store.listRetention()[0].counts.enrollmentsInactive, 1);
  assert.equal(store.attendanceRows({ scope: 'all' }).length, 2, 'PC 원본은 그대로');
  assert.equal(sync.status().retention, null);
  // 퇴록 묶음: PC 에 그 등록이 inactive 가 아니면 불일치
  store.upsertEnrollment({ classId: 'c1', memberNo: '0002', status: 'active' }, { source: 'pc' });
  await srv.setRetention('prop-2', [{ classId: 'c1', kind: 'enrollments', rows: { enrollments: [{ memberNo: '0002', status: 'inactive', createdAt: '2026-01-01T00:00:00Z' }] } }]);
  const r2 = await sync.checkRetention(); assert.equal(r2.ok, false); assert.deepEqual(r2.buckets[0].pc.missing, ['0002']);
  await assert.rejects(sync.confirmRetention('prop-2'), e => e.code === 'RETENTION_MISMATCH');
  // 날짜 묶음: PC 가 같은 키를 다른 값으로 가지면(C1 유지) slice 로도 안 맞는다 → 확정 불가
  await srv.setRetention('prop-3', [{ classId: 'c1', month: '2026-06', kind: 'dated', rows: { attendance: [{ memberNo: '0001', roundNo: 1, sessionDate: '2026-06-01', status: '출석', recordedAt: 'x', recordedBy: 'web' }], notices: [] } }]);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-06-01', roundNo: 1, status: '출석', recordedAt: 'PC값', recordedBy: 'web' }, { source: 'bootstrap' });
  const r3 = await sync.checkRetention(); assert.equal(r3.ok, false);
  await assert.rejects(sync.confirmRetention('prop-3'), e => e.code === 'RETENTION_MISMATCH');
  assert.equal(srv.state.retentionCommits.length, 1);
  // 서버 거절(자정 넘김 window-moved) → code 그대로, 상태에 사유, 다시 대조해야 한다
  await srv.setRetention('prop-4', [{ classId: 'c1', month: '2026-05', kind: 'dated', rows: { attendance: att, notices } }], { windowMoved: true });
  assert.equal((await sync.checkRetention()).ok, true);
  await assert.rejects(sync.confirmRetention('prop-4'), e => e.code === 'RETENTION_STALE' && e.reason === 'window-moved');
  assert.equal(sync.status().retention.rejected.reason, 'window-moved');
});

test('해시 교차 검증: PC SQLite 재구성값 = 서버 pc-queries.js sha256Hex/rowsText 로 같은 행을 해시한 값', { skip: serverModule ? false : '서버 pc-queries.js 없음(TC_SERVER_SRC 미지정)' }, async t => {
  const store = openStore(':memory:', 'yh'); t.after(() => store.close());
  store.upsertClass({ id: 'c1', name: '수업A' }, { source: 'bootstrap' });
  for (const [no, name, broken] of [['0003', '셋', 0], ['0001', '가상회원', 0], ['0002', '(이름 확인 필요)', 1]]) store.upsertMember({ memberNo: no, name, nameBroken: broken }, { source: 'bootstrap' });
  store.upsertEnrollment({ classId: 'c1', memberNo: '0003', status: 'waiting' }, { source: 'bootstrap' });
  store.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'active' }, { source: 'bootstrap' });
  store.upsertEnrollment({ classId: 'c1', memberNo: '0002', status: 'inactive' }, { source: 'bootstrap' });
  const att = [
    { memberNo: '0001', roundNo: 2, sessionDate: '2026-05-17', status: '결석', recordedAt: 't2', recordedBy: 'web' },
    { memberNo: '0001', roundNo: 1, sessionDate: '2026-05-10', status: '출석', recordedAt: 't1', recordedBy: null },
    { memberNo: '0003', roundNo: null, sessionDate: '2026-05-10', status: null, recordedAt: 't0', recordedBy: 'web' },
    { memberNo: '0002', roundNo: 1, sessionDate: '2026-06-01', status: '공결', recordedAt: 't9', recordedBy: 'web' },
  ];
  for (const r of att) store.setAttendance({ classId: 'c1', memberNo: r.memberNo, sessionDate: r.sessionDate, roundNo: r.roundNo, status: r.status, recordedAt: r.recordedAt, recordedBy: r.recordedBy }, { source: 'web' });
  store.setAttendance({ classId: 'c1', memberNo: '0003', sessionDate: '2026-05-11', status: '출석', recordedAt: 'tz' }, { source: 'web' }); store.clearAttendance({ classId: 'c1', memberNo: '0003', sessionDate: '2026-05-11' }); // 묘비 — 서버엔 없는 행
  const notices = [{ memberNo: '0003', sessionDate: '2026-05-10', submittedAt: 'n1', method: 'web' }, { memberNo: '0001', sessionDate: '2026-05-17', submittedAt: null, method: null }];
  for (const n of notices) store.upsertAbsenceNotice({ classId: 'c1', ...n });
  // 서버 classSnapshot 과 같은 모양·정렬을 손으로 만든다(enrollments memberNo 순 · attendance memberNo,roundNo,id 순 · notices memberNo,sessionDate 순)
  const srvEnrRows = [{ memberNo: '0001', name: '가상회원', status: 'active' }, { memberNo: '0002', name: '(이름 확인 필요)', status: 'inactive', nameBroken: true }, { memberNo: '0003', name: '셋', status: 'waiting' }];
  const srvAttRows = [att[1], att[0], att[3], att[2]];
  const srvNotRows = [notices[1], notices[0]];
  const expectHandover = await serverSha256([srvEnrRows, srvAttRows, srvNotRows].map(serverRowsText).join('\n'));
  const pc = handoverDigest(store, 'c1');
  assert.deepEqual(pc.counts, { attendance: 4, enrollments: 3, notices: 2 }, '묘비 제외');
  assert.equal(pc.hash, expectHandover, '이관 해시 = 서버 식');
  // 정리 날짜 묶음(retention.js): attendance sessionDate,memberNo,roundNo 순 · notices sessionDate,memberNo 순, 한 해시
  const expectMay = await serverSha256(serverRowsText([att[1], att[2], att[0]]) + '\n' + serverRowsText([notices[0], notices[1]]));
  assert.equal(retentionDatedDigest(store, 'c1', '2026-05').hash, expectMay, '정리 해시 = 서버 식');
  assert.deepEqual(retentionDatedDigest(store, 'c1', '2026-05').counts, { attendance: 3, notices: 2 });
  assert.equal(retentionDatedDigest(store, 'c1', '2026-07').hash, await serverSha256('\n'), '빈 묶음도 같은 식');
  assert.equal(hashRows([{ a: 1, b: null }]), await serverSha256(serverRowsText([{ a: 1, b: null }])));
  assert.equal(hashParts([{ a: 1 }], [], [{ b: 2 }]), await serverSha256([[{ a: 1 }], [], [{ b: 2 }]].map(serverRowsText).join('\n')));
});

test('이관 ack 의 해시는 PC 저장 행에서 재계산한 값이다(서버 해시 echo 금지): 건수는 같고 내용만 다르면 mismatch·ack 없음', async t => {
  const { srv, store, backup, sync } = await rig(t);
  // 서버는 0001 의 이름 봉투를 열지 못했다(nameBroken) — PC 는 멀쩡한 이름을 지킨다(apply 규칙) → 행 수는 같고 내용만 다르다
  const h = await srv.setHandover('c1', { enrollments: [{ memberNo: '0001', name: '(이름 확인 필요)', status: 'active', nameBroken: true }], attendance: [{ memberNo: '0001', sessionDate: '2026-10-07', roundNo: 1, status: '출석', recordedAt: 't', recordedBy: 'web' }] });
  srv.emit('class.end', 'c1', { requestedAt: '2026-10-13T01:00:00Z', counts: h.counts, hash: h.hash });
  await sync.syncNow();
  const log = store.getHandover('c1');
  assert.equal(log.status, 'mismatch'); assert.equal(sync.status().handovers.c1.reason, 'hash');
  assert.deepEqual(log.counts.pc, log.counts.server, '건수는 같다');
  assert.equal(store.getMember('0001').name, '가상회원', 'PC 이름 유지');
  assert.equal(srv.state.handoverAcks.length, 0, '해시가 다르면 ack 를 보내지 않는다'); assert.ok(!h.deleted);
  assert.notEqual(handoverDigest(store, 'c1').hash, h.hash);
  void backup;
});

test('자기 origin(pc) 사건이 되돌아와도 무해(멱등): 값·충돌·커서만 전진, ack upTo 는 처리한 마지막 seq', async t => {
  const { srv, store, sync } = await rig(t);
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', roundNo: 1, status: '결석', recordedAt: 'tp', recordedBy: 'pc' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'p1', kind: 'attendance.set', key: 'c1|0001|2026-10-13', payload: { roundNo: 1, status: '결석', recordedAt: 'tp', recordedBy: 'pc' } });
  await sync.pushNow();
  // 서버가 그 push 의 결과 사건을 origin 'pc' 로 되돌려 보낸 경우 + 서버 head 는 더 앞(아직 전달 안 된 사건)
  srv.emit('attendance.set', 'c1|0001|2026-10-13', { roundNo: 1, status: '결석', recordedAt: 'tp', recordedBy: 'pc', rowVersion: 10 }, 'pc');
  await sync.syncNow();
  const row = store.getAttendance('c1', '0001', '2026-10-13');
  assert.equal(row.status, '결석'); assert.equal(row.recorded_at, 'tp'); assert.equal(store.listConflicts().length, 0, '자기 사건은 충돌이 아니다');
  assert.equal(store.counts().attendance, 1);
  assert.equal(srv.state.acks.at(-1).upTo, 1, 'ack 는 처리한 마지막 seq');
  // 서버에 아직 전달 안 된 seq 가 더 있어도(headSeq 2) ack 는 받은 것(1)까지만
  srv.state.seq = 5; srv.state.events.push({ seq: 5, opId: 'srv-5', kind: 'class.upsert', key: 'c1', payload: { place: 'x' }, origin: 'web' });
  await sync.syncNow();
  assert.equal(srv.state.acks.at(-1).upTo, 5); assert.equal(store.inboxCursor().last_seq, 5);
  assert.ok(srv.state.acks.every(a => a.upTo <= srv.state.events.filter(e => e.seq <= a.upTo).at(-1).seq), 'ack 가 전달된 seq 를 넘지 않는다');
});

test('자동문자 후보 제외: PC 모드면 SQLite interventions 기준(서버 개입 조회 없음), 서버 모드는 옛 경로', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pc-auto-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, '회원명부.csv'), '회원번호,이름,전화번호,수신거부\nM001,가나다,01000000001,\nM002,라마바,01000000002,\n', 'utf8');
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const when = new Date(Math.max(Date.now() - 5 * 60e3, Date.parse(`${today}T00:00:01+09:00`))).toISOString();
  const conf = { 기관: { 이름: '시험기관', 서버: 'http://127.0.0.1:1', 동기화키: 'tcsync_test' }, 폴더: { 경로: dir, 회원명부: '회원명부.csv' },
    문자: { 사용: true, 모의발송: true, 기본문구: '[{기관}] {이름} 님', 발송금지시간: { 시작: 0, 끝: 0 }, 자동발송: { 사용: true, 지연분: 0, 하루최대: 50 } } };
  const 결합 = ['M001', 'M002'].map(no => ({ 날짜: today, 회차: 1, 수업ID: 'c1', 수업명: '노래교실', 회원번호: no, 이름: no, 상태: '결석', 결석계: '', 기록시각: when }));
  const store = openStore(':memory:', 'yh'); t.after(() => store.close());
  store.upsertClass({ id: 'c1', name: '노래교실' }, { source: 'bootstrap' });
  store.upsertMember({ memberNo: 'M001', name: '가나다' }, { source: 'bootstrap' }); store.upsertMember({ memberNo: 'M002', name: '라마바' }, { source: 'bootstrap' });
  store.recordIntervention({ id: 'iv-1', classId: 'c1', memberNo: 'M001', sessionDate: today, action: '유선연락', recordedBy: '담당' }, { source: 'web' });
  store.recordIntervention({ id: 'iv-2', classId: 'c1', memberNo: 'M002', sessionDate: today, action: '유선연락', recordedBy: '담당' }, { source: 'web' });
  store.deleteIntervention('iv-2'); // 취소된 개입은 없는 것과 같다
  const r = await 자동발송(conf, { 마지막: { 결합 } }, { store });
  assert.equal(r.돌았나, true); assert.equal(r.개입으로건너뜀, 1, 'M001 만 개입으로 제외'); assert.equal(r.보낸수, 1);
  // 서버 모드(store 없음)는 옛 경로 → 서버(닫힌 포트)에 묻다가 실패해 건너뛴다
  const r2 = await 자동발송(conf, { 마지막: { 결합 } });
  assert.equal(r2.돌았나, false); assert.match(r2.이유, /개입 기록을 확인하지 못해/);
});

test('★ 403 IP_NOT_ALLOWED(기관 접속 IP 고정) — 백오프(폭주 없음) · "등록된 기관 WiFi 아님" 상태 · 미전송 보존 · 풀리면 그대로 올림', async t => {
  const { srv, store, sync } = await rig(t, { ipBlockedBackoffMs: 120, maxBackoffMs: 200 });
  store.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', roundNo: 1, status: '결석' }, { source: 'pc' });
  store.enqueueOutbox({ opId: 'ip1', kind: 'attendance.set', key: 'c1|0001|2026-10-13', payload: { status: '결석', roundNo: 1 }, baseRev: 1 });
  const pending0 = store.pendingOutbox(500).length;
  assert.ok(pending0 >= 1, '시험 전제 — 미전송 1건 이상');
  srv.state.ipBlock = true;
  sync.start();
  await until(() => sync.status().ipBlocked);
  const st1 = sync.status();
  assert.equal(st1.lastError, IP_BLOCKED_TEXT, '사람 말 상태');
  assert.match(st1.lastError, /등록된 기관 WiFi 가 아닙니다/);
  assert.ok(st1.backoffMs >= 120, `후퇴는 일반 오류(30ms)가 아니라 IP 차단 기본값부터: ${st1.backoffMs}`);
  assert.ok(st1.ipBlocked.since && st1.ipBlocked.retryAt, '언제부터·다음 확인 시각');
  const n0 = srv.state.requests.length;
  await new Promise(r => setTimeout(r, 450));
  const hits = srv.state.requests.length - n0;
  assert.ok(hits <= 4, `★ 재시도 폭주 없음 — 450ms 동안 요청 ${hits}회(1사이클 ≤ ack·push·inbox)`);
  assert.ok(sync.status().backoffMs <= 200, '상한(maxBackoffMs)을 넘지 않는다');
  assert.equal(store.pendingOutbox(500).length, pending0, '★ 미전송 보존(표식이 안 내려간다)');
  assert.equal(srv.state.pushes.length, 0, '서버는 아무것도 받지 않았다');
  srv.state.ipBlock = false;               // 관리자가 새 IP 를 등록했다
  await until(() => srv.state.pushes.length >= 1 && store.pendingOutbox(500).length === 0, 4000);
  await until(() => !sync.status().ipBlocked && !sync.status().lastError);
  assert.equal(sync.status().backoffMs, 0, '풀리면 후퇴 초기화');
  assert.ok(srv.state.pushes[0].ops.length >= pending0, '★ 막혀 있던 미전송이 그대로 올라갔다(유실 0)');
});

test('isIpBlocked — 403 + code 만 본다(다른 403·다른 코드는 아님)', async () => {
  const { SyncHttpError } = await import('../src/pc/sync/http.mjs');
  assert.equal(isIpBlocked(new SyncHttpError(403, { code: 'IP_NOT_ALLOWED', error: 'x' })), true);
  assert.equal(isIpBlocked(new SyncHttpError(403, { code: 'PC_INSTALL_MISMATCH', error: 'x' })), false);
  assert.equal(isIpBlocked(new SyncHttpError(401, { code: 'IP_NOT_ALLOWED', error: 'x' })), false);
  assert.equal(isIpBlocked(new Error('IP_NOT_ALLOWED')), false);
});
