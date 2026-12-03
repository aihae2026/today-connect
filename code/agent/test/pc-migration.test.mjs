import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openStore, randomKey } from '../src/pc/store/index.mjs';
import { createFakeServer, createBootstrapClient, runBootstrap, hashRows, rowsText, normalizeRow, importLegacyCsv, writeReviewFiles, applyReview, fingerprintFolder, importV1, fileHash, REVIEW_FILES, NAME_BROKEN } from '../src/pc/migration/index.mjs';

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'tc-pc-migration-'));
const sha = s => createHash('sha256').update(s).digest('hex');
const PARTS_ALL = ['classes', 'terms', 'members', 'enrollments', 'attendance', 'notices', 'interventions', 'analysisContext'];
const SCRIPT = new URL('../scripts/migrate-to-pc-original.mjs', import.meta.url).pathname;
const REAL_NAME = '가상실명표식';

/** 가짜 서버 데이터 — pc-queries.js bootstrapPart 가 돌려주는 행 모양 그대로(칸 순서 포함 — 해시 입력이다). */
function dataset() {
  return {
    classes: [
      { id: 'sAAAAAAAAA', name: '노래교실', term: null, day: '화', recurrence: 'weekly', anchorDate: null, time: '10:00', startTime: null, endTime: null, place: '강당', tch: '강사A', mgr: '담당', cap: 20, enr: 2, wait: 0, rowVersion: '2026-10-01T00:00:00.000Z' },
      { id: 'sBBBBBBBBB', name: '요가', term: null, day: '목', recurrence: 'weekly', anchorDate: null, time: '14:00', startTime: null, endTime: null, place: null, tch: null, mgr: null, cap: 10, enr: 0, wait: 0, rowVersion: '2026-10-01T00:00:00.000Z' },
      { id: 'sCCCCCCCCC', name: '서예', term: null, day: '금', recurrence: 'weekly', anchorDate: null, time: '09:00', startTime: null, endTime: null, place: null, tch: null, mgr: null, cap: 5, enr: 1, wait: 0, rowVersion: '2026-10-01T00:00:00.000Z' },
    ],
    terms: { terms: [{ id: 't1', name: '2026 2학기', start: '2026-09-01', end: '2026-12-20', sort: 0 }], classTerms: [{ classId: 'sCCCCCCCCC', start: '2026-09-15', end: '2026-12-01' }], breaks: [{ id: 7, scope: 'term', ownerId: 't1', name: '추석', start: '2026-10-03', end: '2026-10-06', sort: 0 }, { id: 9, scope: 'class', ownerId: 'sCCCCCCCCC', name: '휴강', start: '2026-11-01', end: '2026-11-02', sort: 0 }] },
    members: [
      { memberNo: '12', name: '김둘' },
      { memberNo: 'M100001', name: REAL_NAME },
      { memberNo: 'M100003', name: '', nameBroken: true },
      { memberNo: 'M100004', name: '최넷' },
    ],
    enrollments: [
      { classId: 'sAAAAAAAAA', memberNo: '12', status: 'active' },
      { classId: 'sAAAAAAAAA', memberNo: 'M100001', status: 'active' },
      { classId: 'sBBBBBBBBB', memberNo: 'M100003', status: 'inactive' },
      { classId: 'sCCCCCCCCC', memberNo: 'M100004', status: 'active' },
    ],
    attendance: [
      { classId: 'sAAAAAAAAA', memberNo: '12', roundNo: 5, sessionDate: '2026-10-06', status: '결석', recordedAt: '2026-10-06T01:00:00.000Z', recordedBy: 'tch' },
      { classId: 'sAAAAAAAAA', memberNo: 'M100001', roundNo: 5, sessionDate: '2026-10-06', status: '출석', recordedAt: '2026-10-06T01:00:00.000Z', recordedBy: 'tch' },
      { classId: 'sAAAAAAAAA', memberNo: 'M100001', roundNo: 10, sessionDate: '2026-10-13', status: null, recordedAt: null, recordedBy: null },
      { classId: 'sBBBBBBBBB', memberNo: 'M100003', roundNo: 2, sessionDate: '2026-10-09', status: '출석', recordedAt: '2026-10-09T01:00:00.000Z', recordedBy: 'tch' },
      { classId: 'sCCCCCCCCC', memberNo: 'M100004', roundNo: 1, sessionDate: '2026-10-10', status: '공결', recordedAt: '2026-10-10T01:00:00.000Z', recordedBy: 'web' },
    ],
    notices: [{ classId: 'sAAAAAAAAA', memberNo: '12', sessionDate: '2026-10-06', submittedAt: '2026-10-05T00:00:00Z', method: 'web' }],
    interventions: [
      { id: '1', classId: 'sAAAAAAAAA', memberNo: '12', sessionDate: '2026-10-06', action: '유선연락', reasons: ['건강'], recordedBy: 'staff', recordedAt: '2026-10-06T03:00:00.000Z', deletedAt: null },
      { id: '2', classId: 'sAAAAAAAAA', memberNo: '12', sessionDate: '2026-09-29', action: '보류', reasons: [], recordedBy: 'staff', recordedAt: '2026-09-29T03:00:00.000Z', deletedAt: '2026-09-30T00:00:00.000Z' },
    ],
    analysisContext: { scheduleWindows: [{ member_no: 'M100001', start_date: '2026-09-01', end_date: '2026-12-20' }], expectedSessions: [{ member_no: 'M100001', n: 3 }] },
  };
}
async function serverFixture({ retries = 1, ...opts } = {}) {
  const server = createFakeServer({ data: dataset(), pageSize: 2, ...opts });
  const baseUrl = await server.listen();
  const client = createBootstrapClient({ baseUrl, syncKey: 'tcsync_test', pcInstallId: 'install-1', approvalCode: '12345678', retries, backoffMs: 5 });
  return { server, baseUrl, client };
}
const seedFromServer = async store => { const f = await serverFixture(); try { await runBootstrap({ store, client: f.client, dryRun: true }); } finally { await f.server.close(); } };

/** 옛 agent 자료 폴더 — 명부(0 빠진 번호·중복·번호오류·수신거부·이름 불일치), 출결(겹침·CSV 전용·수업ID 없음), 개입, 메모, 상태. */
async function csvFixture(dir) {
  const w = (name, text) => writeFile(path.join(dir, name), '﻿' + text.replace(/\n/g, '\r\n'), 'utf8');
  await w('회원명부.csv', `회원번호,이름,전화번호,수신거부
M100001,${REAL_NAME},010-1111-2222,
0012,김둘,01033334444,Y
M100003,박셋,010-5555-6666,
M100004,최넷(다른이름),1055556666,
M100009,명부에만있음,010-9999-9999,
`);
  await w('출결_실명.csv', `날짜,회차,수업명,회원번호,이름,상태,결석계,수업ID
2026-10-06,5,노래교실,M100001,${REAL_NAME},출석,,sAAAAAAAAA
2026-10-06,5,노래교실,0012,김둘,출석,,sAAAAAAAAA
2026-05-12,3,노래교실,M100001,${REAL_NAME},결석,,sAAAAAAAAA
2026-05-12,3,옛수업,M100001,${REAL_NAME},출석,Y,sOLDOLDOLD
2026-04-01,1,요가,M100003,박셋,출석,,
2026-04-01,1,없는수업,M100001,${REAL_NAME},출석,,
2026-04-02,1,노래교실,M777777,(명부에 없음),출석,,sAAAAAAAAA
`);
  await w('개입기록.csv', `결석일,수업명,수업ID,회원번호,이름,조치,기록시각,수정시각,삭제,개입ID
2026-10-06,노래교실,sAAAAAAAAA,12,김둘,대면,2026-10-06T05:00:00.000Z,2026-10-06T05:00:00.000Z,,1
2026-05-12,노래교실,sAAAAAAAAA,M100001,${REAL_NAME},유선연락,2026-05-12T03:00:00.000Z,2026-05-12T03:00:00.000Z,,iv-csv-1
2026-05-12,노래교실,sAAAAAAAAA,M100001,${REAL_NAME},보류,2026-05-12T04:00:00.000Z,2026-05-13T04:00:00.000Z,Y,iv-csv-2
2026-05-12,노래교실,sAAAAAAAAA,M100001,${REAL_NAME},보류,2026-05-12T04:00:00.000Z,2026-05-13T04:00:00.000Z,Y,iv-csv-2
2026-05-12,없는수업,,M100001,${REAL_NAME},보류,2026-05-12T04:00:00.000Z,,,iv-csv-3
`);
  await w('연락메모.csv', `적은시각,결석일,수업명,회원번호,이름,메모,적은사람
2026-10-06T06:00:00.000Z,2026-10-06,노래교실,0012,김둘,통화함 — 병원,담당
2026-10-06T06:00:00.000Z,2026-10-06,노래교실,0012,김둘,통화함 — 병원,담당
2026-10-07T06:00:00.000Z,2026-10-07,요가,M100003,박셋,"두 줄,
메모",담당
`);
  await writeFile(path.join(dir, '.동기화상태.json'), JSON.stringify({ 커서: '2026-10-13T00:00:00.000Z|5', 개입커서: '2026-10-06T05:00:00.000Z', 마지막동기화: '2026-10-13T01:00:00.000Z',
    보낸것: { '2026-10-06|노래교실|0012': '2026-10-06T04:00:00.000Z' }, 모의보낸것: { '2026-10-07|요가|M100003': { 시각: '2026-10-07T04:00:00.000Z', 모의: true } },
    처음본시각: { '2026-10-06|노래교실|0012': '2026-10-06T01:05:00.000Z' },
    삭제대기: { 'sAAAAAAAAA\u001f2026-09-29\u001f12': { 날짜: '2026-09-29', 수업명: '노래교실', 회원번호: '0012', 수업ID: 'sAAAAAAAAA', 이름: '김둘', 상태: '결석', 등록: '2026-10-12T00:00:00.000Z' } } }, null, 2));
}
async function v1Fixture(file) {
  const { LocalDatabase } = await import('../src/local-first/database.mjs');
  const db = new LocalDatabase(file, 'yh');
  const admin = { id: 'admin-1', role: 'admin' };
  let n = 0; const ex = (action, payload, baseVersion = 0) => db.execute({ operationId: `op-${++n}`, action, payload, baseVersion }, admin);
  ex('program.save', { code: 'p1', name: '옛 프로그램', time: '10:00', place: '교실', instructor: '강사', capacity: 5 });
  ex('member.save', { no: 'V001', name: '브이원', phone: '010-1234-5678' });
  ex('member.save', { no: 'V002', name: '브이투', phone: '' });
  ex('enrollment.change', { program: 'p1', member: 'V001', status: 'active', effective: '2026-01-01T00:00:00.000Z' });
  ex('enrollment.change', { program: 'p1', member: 'V002', status: 'active', effective: '2026-01-01T00:00:00.000Z' });
  ex('enrollment.change', { program: 'p1', member: 'V002', status: 'cancelled', effective: '2026-03-01T00:00:00.000Z', reason: '이사' }, 1);
  ex('session.save', { id: 'ses-1', program: 'p1', starts: '2026-02-03T01:00:00.000Z', status: 'scheduled' }); // KST 2026-02-03 10:00
  ex('session.save', { id: 'ses-2', program: 'p1', starts: '2026-02-09T16:00:00.000Z', status: 'scheduled' }); // KST 2026-02-10 01:00 → 날짜 경계
  ex('attendance.record', { session: 'ses-1', member: 'V001', status: 'present' });
  ex('attendance.record', { session: 'ses-1', member: 'V002', status: 'absent' });
  ex('attendance.record', { session: 'ses-2', member: 'V001', status: 'excused' });
  ex('intervention.create', { session: 'ses-1', member: 'V002', id: 'v1-iv-1', action: '유선연락', reasons: ['건강', '건강'] });
  ex('intervention.create', { session: 'ses-1', member: 'V002', id: 'v1-iv-2', action: '보류', reasons: [] });
  ex('intervention.cancel', { session: 'ses-1', member: 'V002', id: 'v1-iv-2' }, 1);
  db.close();
}

test('계약 해시: 서버 pc-queries.js 규칙 SHA-256(rows.map(JSON.stringify).join("\\n")) 과 같은 값, 행 모양 변환', () => {
  const rows = dataset().attendance;
  const serverWay = createHash('sha256').update(rows.map(r => JSON.stringify(r)).join('\n')).digest('hex');
  assert.equal(hashRows(rows), serverWay);
  assert.equal(hashRows(JSON.parse(JSON.stringify(rows))), serverWay, 'HTTP 왕복(JSON.parse)을 거쳐도 같다');
  assert.notEqual(hashRows([...rows].reverse()), serverWay, '순서가 다르면 다르다(서버 순서 그대로 써야 한다)');
  assert.equal(hashRows([]), createHash('sha256').update('').digest('hex'), '빈 part');
  assert.equal(rowsText([{ a: 1 }, { b: null }]), '{"a":1}\n{"b":null}');
  assert.deepEqual(normalizeRow('members', { memberNo: 'M1', name: 'x' }), { memberNo: 'M1', name: 'x', nameBroken: false });
  assert.deepEqual(normalizeRow('members', { member_no: 'M1', name: '', nameBroken: true }), { memberNo: 'M1', name: null, nameBroken: true });
  const t = normalizeRow('terms', dataset().terms);
  assert.deepEqual(t.terms[0], { id: 't1', name: '2026 2학기', start: '2026-09-01', end: '2026-12-20', sort: 0 });
  assert.deepEqual(t.classTerms[0], { classId: 'sCCCCCCCCC', start: '2026-09-15', end: '2026-12-01' }, '서버 모양 그대로');
  assert.equal(t.breaks[0].id, 7, 'D1 term_breaks.id 그대로'); assert.equal(t.breaks[0].start, '2026-10-03');
  assert.deepEqual(normalizeRow('interventions', { id: 7, classId: 'c', memberNo: 'm', sessionDate: '2026-01-01', action: 'a', reasons: '건강,가족', recordedBy: 'x', recordedAt: 't', deletedAt: null }).reasons, ['건강', '가족']);
  assert.deepEqual(normalizeRow('analysisContext', dataset().analysisContext).entries.map(e => e[0]), ['scheduleWindows', 'expectedSessions']);
  assert.equal(normalizeRow('classes', dataset().classes[0]).rowVersion, '2026-10-01T00:00:00.000Z');
});

test('부트스트랩 전체: 페이지 수신 → 멱등 적용 → 대조 → 백업 → done(한 번), 깨진 이름 표식', async () => {
  const dir = await tmp();
  const { server, client } = await serverFixture();
  const store = openStore(path.join(dir, 'db', 'yh.sqlite'), 'yh');
  try {
    const logs = [];
    const report = await runBootstrap({ store, client, backup: { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() }, log: l => logs.push(l) });
    assert.equal(report.done, true); assert.equal(report.mismatches.length, 0); assert.equal(report.serverMode, 'pc'); assert.equal(report.purgedInterventions, 2);
    assert.deepEqual(report.received, { classes: 3, terms: 1, members: 4, enrollments: 4, attendance: 5, notices: 1, interventions: 2, analysisContext: 1 });
    assert.equal(report.appliedPages, 2 + 1 + 2 + 2 + 3 + 1 + 1 + 1, '페이지 크기 2 → 13페이지'); assert.equal(report.replayedPages, 0);
    assert.equal(report.brokenNames, 1);
    assert.equal(server.state.doneCalls.length, 1);
    const done = server.state.doneCalls[0];
    assert.equal(done.seq, 42); assert.equal(done.hashes.attendance, hashRows(dataset().attendance)); assert.ok(done.backupAt); assert.equal(done.code, '12345678', '승인 코드는 done 본문으로');
    assert.deepEqual(Object.keys(done).sort(), ['backupAt', 'code', 'counts', 'hashes', 'seq']);
    assert.ok(logs.every(l => !l.includes(REAL_NAME)), '로그에 실명 없음');
    // 원본 내용
    assert.equal(store.getClass('sAAAAAAAAA').server_rev, null, 'rowVersion 이 updated_at 문자열이면 server_rev 는 비움'); assert.equal(store.getClass('sAAAAAAAAA').dirty, 0); assert.equal(store.getClass('sAAAAAAAAA').cap, 20);
    assert.equal(store.getMember('M100001').name, REAL_NAME); assert.equal(store.getMember('M100003').name, NAME_BROKEN); assert.equal(store.getMember('M100003').name_broken, 1);
    assert.equal(store.getEnrollment('sBBBBBBBBB', 'M100003').status, 'inactive'); assert.equal(store.enrollmentHistory('sBBBBBBBBB', 'M100003')[0].source, 'bootstrap');
    const att = store.getAttendance('sAAAAAAAAA', '12', '2026-10-06'); assert.equal(att.status, '결석'); assert.equal(att.round_no, 5); assert.equal(att.dirty, 0);
    assert.equal(store.getAttendance('sAAAAAAAAA', 'M100001', '2026-10-13').status, null, '미체크 칸');
    assert.equal(store.getIntervention('1').reasons[0], '건강'); assert.ok(store.getIntervention('2').deleted_at);
    const terms = store.getTerms();
    assert.equal(terms.terms[0].name, '2026 2학기'); assert.deepEqual(terms.terms[0].breaks, [{ id: 7, name: '추석', start: '2026-10-03', end: '2026-10-06' }], 'D1 id·name 보존');
    assert.deepEqual(terms.classOverrides.sCCCCCCCCC, { start: '2026-09-15', end: '2026-12-01', breaks: [{ id: 9, name: '휴강', start: '2026-11-01', end: '2026-11-02' }] });
    assert.equal(store.getAnalysisContext('expectedSessions')[0].n, 3); assert.equal(store.getAnalysisContext('scheduleWindows')[0].member_no, 'M100001');
    assert.equal(store.classCounts('sAAAAAAAAA').notices, 1);
    assert.deepEqual(store.inboxCursor(), { last_seq: 42, acked_seq: 0 }); assert.equal(store.latestBackup().ack_seq, 42);
    assert.ok(store.getMeta('bootstrap_at')); assert.equal(JSON.parse(store.getMeta('bootstrap_counts')).attendance, 5);
    assert.equal((await readdir(path.join(dir, 'backup'))).filter(f => f.endsWith('.tcbackup')).length, 1);
    assert.equal(store.integrity().foreignKeys, 0);
    // 다시 돌리면 받지도 보내지도 않는다(서버도 pc 모드라 403 PC_MODE_OFF 를 줄 것이다)
    const again = await runBootstrap({ store, client, backup: { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() } });
    assert.equal(again.skipped, true); assert.equal(server.state.doneCalls.length, 1);
    await assert.rejects(client.getPart('classes', 0), e => e.code === 'PC_MODE_OFF');
    const replay = await client.done({ counts: report.received, hashes: report.hashes, seq: 42, backupAt: 'x' });
    assert.equal(replay.replayed, true, 'done 재시도는 replayed(해시 대조 없이)'); assert.equal(server.state.doneCalls.length, 2);
    server.state.approvalExpired = true;
    await assert.rejects(client.done({ counts: {}, hashes: {}, seq: 0, backupAt: 'x' }), e => e.code === 'PC_MODE_OFF', '승인 코드 만료 뒤엔 PC_MODE_OFF');
  } finally { store.close(); await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('중단·재개: 중간에 서버가 500 → 실패 후 다시 실행하면 이어서 끝나고 중복·누락 0, done 1회', async () => {
  const dir = await tmp();
  const { server, client } = await serverFixture({ failAt: 5, retries: 0 }); // classes 2페이지·terms 1·members 1페이지 뒤 → members 둘째 페이지에서 500(재시도 없음)
  const store = openStore(path.join(dir, 'db', 'yh.sqlite'), 'yh');
  const backup = { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() };
  try {
    await assert.rejects(runBootstrap({ store, client, backup }), e => e.code === 'HTTP' || e.code === 'FAIL_AT');
    const partial = store.counts();
    assert.ok(partial.classes === 3 && partial.members < 4, '일부만 적용된 상태'); assert.equal(server.state.doneCalls.length, 0);
    assert.equal(store.getMeta('bootstrap_at'), null); assert.ok(JSON.parse(store.getMeta('bootstrap_progress')).part);
    const report = await runBootstrap({ store, client, backup });
    assert.equal(report.done, true); assert.ok(report.replayedPages >= 4, `이미 적용된 페이지는 건너뛴다(${report.replayedPages})`);
    assert.deepEqual([store.counts().classes, store.counts().members, store.counts().enrollments, store.counts().attendance, store.counts().interventions], [3, 4, 4, 5, 2]);
    assert.equal(store.enrollmentHistory('sAAAAAAAAA', 'M100001').length, 1, '재적용이 이력을 늘리지 않는다');
    assert.equal(store._one("SELECT COUNT(*) n FROM operations WHERE id LIKE 'bootstrap|%'").n, 13, '페이지 작업ID 가 중복 생성되지 않는다');
    assert.equal(server.state.doneCalls.length, 1);
  } finally { store.close(); await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('대조 불일치(해시·건수·DB 누락)면 done 을 보내지 않고 백업도 쓰지 않는다; 드라이런은 파일·백업·done 없음', async () => {
  const dir = await tmp();
  for (const tamper of [{ attendance: 'hash' }, { members: 'count' }]) {
    const { server, client } = await serverFixture({ tamper });
    const store = openStore(':memory:', 'yh');
    try {
      await assert.rejects(runBootstrap({ store, client, backup: { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() } }), e => e.code === 'mismatch' && e.detail.mismatches.length === 1 && e.detail.mismatches[0].part === Object.keys(tamper)[0]);
      assert.equal(server.state.doneCalls.length, 0); assert.equal(store.latestBackup(), null); assert.equal(store.getMeta('bootstrap_at'), null);
      assert.equal(store.counts().attendance, 5, '받은 것은 원본에 남는다(재실행 때 이어서)');
    } finally { store.close(); await server.close(); }
  }
  await assert.rejects(stat(path.join(dir, 'backup')), /ENOENT/);
  // 서버 쪽 재집계 거절(409 BOOTSTRAP_MISMATCH {mismatch:[…]}) 모양
  {
    const { server, client } = await serverFixture();
    try {
      const counts = Object.fromEntries(PARTS_ALL.map(p => [p, 0])), hashes = Object.fromEntries(PARTS_ALL.map(p => [p, '0'.repeat(64)]));
      await assert.rejects(client.done({ counts, hashes, seq: 42, backupAt: new Date().toISOString() }), e => e.code === 'BOOTSTRAP_MISMATCH' && e.status === 409 && e.body.mismatch.length === 8 && e.body.mismatch[0].server.hash.length === 64);
      assert.equal(server.state.mode, 'pc-migrating');
    } finally { await server.close(); }
  }
  // DB 누락 변이: 적용은 됐다고 속이는 저장소 — missingInStore 가 잡는다
  {
    const { server, client } = await serverFixture();
    const store = openStore(':memory:', 'yh');
    const realSet = store.setAttendance.bind(store); let skip = true;
    store.setAttendance = (input, opts) => { if (skip && input.sessionDate === '2026-10-10') { skip = false; return { prior: null, row: null, changed: [] }; } return realSet(input, opts); };
    try {
      await assert.rejects(runBootstrap({ store, client, backup: { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() } }), e => e.code === 'mismatch' && e.detail.mismatches.some(m => m.kind === 'missing_in_db' && m.missing === 1));
      assert.equal(server.state.doneCalls.length, 0);
    } finally { store.close(); await server.close(); }
  }
  // 드라이런
  {
    const { server, client } = await serverFixture();
    const store = openStore(':memory:', 'yh');
    try {
      const r = await runBootstrap({ store, client, dryRun: true });
      assert.equal(r.done, false); assert.equal(r.mismatches.length, 0); assert.equal(server.state.doneCalls.length, 0); assert.equal(store.latestBackup(), null); assert.equal(store.getMeta('bootstrap_at'), null);
      await assert.rejects(runBootstrap({ store, client }), e => e.code === 'backup_required');
      assert.equal(server.state.doneCalls.length, 0);
    } finally { store.close(); await server.close(); }
  }
  // 인증 실패는 코드로 드러난다(키·코드 본문은 없다)
  {
    const { server, baseUrl } = await serverFixture();
    try {
      const bad = createBootstrapClient({ baseUrl, syncKey: 'tcsync_wrong', pcInstallId: 'i', approvalCode: '00000000', retries: 0 });
      await assert.rejects(bad.getPart('classes', 0), e => e.code === 'SYNC_KEY' && !e.message.includes('tcsync_wrong'));
      const badCode = createBootstrapClient({ baseUrl, syncKey: 'tcsync_test', pcInstallId: 'i', approvalCode: '00000000', retries: 0 });
      await assert.rejects(badCode.getPart('classes', 0), e => e.code === 'APPROVAL_CODE' && e.status === 403);
      await assert.rejects(badCode.done({ counts: {}, hashes: {}, seq: 0, backupAt: 'x' }), e => e.code === 'APPROVAL_CODE');
      assert.equal(server.state.mode, 'pc-migrating');
      assert.throws(() => createBootstrapClient({ baseUrl, syncKey: 'k', pcInstallId: 'i' }), /승인 코드/);
    } finally { await server.close(); }
  }
  await rm(dir, { recursive: true, force: true });
});

test('옛 CSV 이관: 서버값 우선·앞자리 0·중복·번호오류·수신거부·이름 불일치 대조·CSV 전용 출결 검토·개입ID 병합·메모 중복 방지·상태 파일·원본 불변·재실행 멱등', async () => {
  const dir = await tmp();
  const folder = path.join(dir, '자료'); await import('node:fs/promises').then(f => f.mkdir(folder));
  await csvFixture(folder);
  const before = await fingerprintFolder(folder);
  const store = openStore(path.join(dir, 'yh.sqlite'), 'yh');
  try {
    await seedFromServer(store);
    const logs = [];
    const r = await importLegacyCsv(store, folder, { log: l => logs.push(l) });
    assert.ok(logs.every(l => !l.includes(REAL_NAME) && !l.includes('김둘')), '로그에 실명 없음');
    // 명부: M100001 같은 이름 → 전화 반영 / 0012 → 서버 '12' 보정, 수신거부 / M100003 서버 이름 깨짐 → 후보 + 전화 반영 / M100004 이름 다름 → 대조만 / M100009 서버에 없음 → 대조
    assert.equal(r.counts.명부.읽음, 5); assert.equal(r.counts.명부.번호보정, 1); assert.equal(r.counts.명부.수신거부, 1); assert.equal(r.counts.명부.이름불일치, 1); assert.equal(r.counts.명부.서버에없음, 1); assert.equal(r.counts.명부.이름깨짐후보, 1); assert.equal(r.counts.명부.번호오류, 1);
    assert.equal(store.getMember('M100001').phone, '01011112222'); assert.equal(store.getMember('M100001').dirty, 0);
    assert.equal(store.getMember('12').phone, '01033334444'); assert.equal(store.getMember('12').opt_out, 1);
    assert.equal(store.getMember('M100003').phone, '01055556666'); assert.equal(store.getMember('M100003').name, NAME_BROKEN, '이름은 자동으로 바꾸지 않는다');
    assert.equal(store.getMember('M100004').phone, null, '이름이 다르면 전화도 넣지 않는다'); assert.equal(store.getMember('M100004').name, '최넷');
    assert.equal(store.getMember('M100009'), null); assert.equal(store.getMember('0012'), null);
    assert.equal(r.review.members.length, 3); assert.deepEqual(r.review.members.map(x => x.사유).sort(), ['서버 이름 복호 실패 — 명부 이름 후보', '서버에 없음', '이름 불일치(서버 ≠ 명부)']);
    // 출결: 겹침 2(그중 상태 다름 1 — 서버 '결석' 유지), 검토 5(지난 학기·옛 수업·수업ID 없음 요가→유일 매칭·없는수업·회원 미상)
    assert.equal(r.counts.출결.서버와겹침, 2); assert.equal(r.counts.출결.상태다름, 1); assert.equal(store.getAttendance('sAAAAAAAAA', '12', '2026-10-06').status, '결석', '서버값 우선');
    assert.equal(r.counts.출결.검토, 5); assert.equal(store.counts().attendance, 5, 'CSV 전용 출결은 자동으로 넣지 않는다');
    const yoga = r.review.attendance.find(x => x.수업명 === '요가'); assert.equal(yoga.수업ID, 'sBBBBBBBBB', '수업명이 유일하면 수업ID 를 채워 준다'); assert.equal(yoga.회원번호, 'M100003');
    assert.ok(r.review.attendance.find(x => x.수업명 === '없는수업').사유.includes('수업ID 없음'));
    assert.ok(r.review.attendance.find(x => x.회원번호 === 'M777777').사유.includes('회원번호 미상'));
    // 개입: iv-server-1 서버 우선(대면 아님), iv-csv-1 추가, iv-csv-2 삭제표시(중복 줄은 검토), iv-csv-3 수업 불명 → 검토
    assert.equal(r.counts.개입.서버와겹침, 1); assert.equal(r.counts.개입.추가, 2); assert.equal(r.counts.개입.삭제표시, 1); assert.equal(r.counts.개입.검토, 2);
    assert.equal(store.getIntervention('1').action, '유선연락', '서버 우선'); assert.equal(store.getIntervention('iv-csv-1').source, 'csv'); assert.equal(store.getIntervention('iv-csv-1').member_no, 'M100001');
    assert.ok(store.getIntervention('iv-csv-2').deleted_at); assert.equal(store.getIntervention('iv-csv-3'), null);
    assert.equal(store.counts().interventions, 4);
    // 메모: 같은 줄 2개 → 1건, 따옴표 안 줄바꿈 보존
    assert.equal(r.counts.메모.추가, 2); assert.equal(store.counts().memos, 2);
    assert.equal(store.listMemos({ memberNo: '12' })[0].memo, '통화함 — 병원'); assert.ok(store.listMemos({ memberNo: 'M100003' })[0].memo.includes('\n')); assert.equal(store.listMemos({ memberNo: 'M100003' })[0].class_id, 'sBBBBBBBBB');
    // 상태 파일
    assert.ok(store.smsLogGet('2026-10-06|노래교실|0012').sent_at); assert.equal(store.smsLogGet('2026-10-06|노래교실|0012').first_seen_at, '2026-10-06T01:05:00.000Z');
    assert.equal(store.smsLogGet('모의|2026-10-07|요가|M100003').kind, '모의');
    assert.equal(store.listPendingDeletes()[0].key, 'sAAAAAAAAA|12|2026-09-29'); assert.equal(JSON.parse(store.getMeta('legacy_cursor')).커서, '2026-10-13T00:00:00.000Z|5');
    // 원본 불변·재실행
    assert.deepEqual(await fingerprintFolder(folder), before);
    const snapshot = store.counts();
    const again = await importLegacyCsv(store, folder);
    assert.equal(again.replayed, true); assert.deepEqual(store.counts(), snapshot); assert.equal(again.review.attendance.length, 5);
    assert.deepEqual(await fingerprintFolder(folder), before);
    assert.equal((await readdir(folder)).length, 5, '폴더에 새 파일을 만들지 않는다');
    // 검토 목록 파일 → 담당자가 고른 줄만 반영
    const out = path.join(dir, '검토');
    const files = await writeReviewFiles(out, r.review, { institution: 'yh' });
    assert.equal(files.find(f => f.kind === 'attendance').rows, 5);
    const csvText = await readFile(path.join(out, REVIEW_FILES.attendance), 'utf8');
    assert.ok(csvText.startsWith('﻿날짜,회차')); assert.ok(csvText.includes('적용'));
    const marked = csvText.split('\r\n').map(line => (line.startsWith('2026-05-12') || line.startsWith('2026-04-01,1,요가')) ? line.replace(/,$/, ',Y') : line).join('\r\n');
    await writeFile(path.join(out, REVIEW_FILES.attendance), marked, 'utf8');
    const mem = (await readFile(path.join(out, REVIEW_FILES.members), 'utf8')).split('\r\n').map(line => line.includes('M100009') || line.includes('M100003') ? line.replace(/,$/, ',Y') : line).join('\r\n');
    await writeFile(path.join(out, REVIEW_FILES.members), mem, 'utf8');
    const ap = await applyReview(store, out);
    assert.equal(ap.attendance.적용, 3); assert.equal(ap.attendance.건너뜀, 2); assert.equal(ap.members.적용, 2); assert.equal(ap.members.건너뜀, 1);
    assert.equal(store.getAttendance('sAAAAAAAAA', 'M100001', '2026-05-12').status, '결석'); assert.equal(store.getAttendance('sAAAAAAAAA', 'M100001', '2026-05-12').dirty, 0);
    assert.equal(store.getClass('sOLDOLDOLD').status, 'ended', '서버에 없는 옛 수업은 종료 수업으로'); assert.equal(store.classCounts('sOLDOLDOLD').notices, 1);
    assert.equal(store.getAttendance('sBBBBBBBBB', 'M100003', '2026-04-01').status, '출석');
    assert.equal(store.getMember('M100009').name, '명부에만있음'); assert.equal(store.getMember('M100003').name, '박셋'); assert.equal(store.getMember('M100003').name_broken, 0);
    assert.equal(store.getMember('M100004').name, '최넷', '고르지 않은 줄은 그대로');
    const ap2 = await applyReview(store, out); assert.equal(ap2.attendance.이미적용, 3); assert.equal(ap2.attendance.적용, 0);
    assert.equal(store.integrity().foreignKeys, 0);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('local-first v1 → v2: 매핑·KST 날짜·취소 개입 묘비·등록 이력·재실행 멱등·v1 파일 불변·다른 기관 거절', async () => {
  const dir = await tmp();
  const v1 = path.join(dir, 'v1.sqlite'); await v1Fixture(v1);
  const h0 = await fileHash(v1);
  const store = openStore(path.join(dir, 'v2.sqlite'), 'yh');
  try {
    const r = await importV1(store, v1);
    assert.equal(r.replayed, false); assert.equal(r.counts.attendance, 3); assert.equal(r.counts.attendanceSameDayCollisions, 0);
    const c = store.getClass('p1'); assert.equal(c.name, '옛 프로그램'); assert.equal(c.tch, '강사'); assert.equal(c.cap, 5); assert.equal(c.dirty, 0);
    assert.equal(store.getMember('V001').phone, '010-1234-5678'); assert.equal(store.getMember('V002').phone, null);
    assert.equal(store.getEnrollment('p1', 'V002').status, 'inactive'); assert.equal(store.enrollmentHistory('p1', 'V002').length, 2); assert.equal(store.enrollmentHistory('p1', 'V002')[1].reason, '이사');
    assert.equal(store.activeAt('p1', 'V002', '2026-02-03T01:00:00.000Z'), true);
    assert.equal(store.getAttendance('p1', 'V001', '2026-02-03').status, '출석'); assert.equal(store.getAttendance('p1', 'V002', '2026-02-03').status, '결석');
    assert.equal(store.getAttendance('p1', 'V001', '2026-02-10').status, '공결', 'UTC 16시 → KST 다음 날');
    assert.deepEqual(store.getIntervention('v1-iv-1').reasons, ['건강']); assert.equal(store.getIntervention('v1-iv-1').session_date, '2026-02-03'); assert.ok(store.getIntervention('v1-iv-2').deleted_at);
    assert.equal(await fileHash(v1), h0);
    const snap = store.counts();
    const again = await importV1(store, v1); assert.equal(again.replayed, true); assert.deepEqual(store.counts(), snap);
    assert.equal(store.enrollmentHistory('p1', 'V002').length, 2, '재실행이 이력을 늘리지 않는다');
    assert.equal(store.integrity().foreignKeys, 0);
    const other = openStore(':memory:', 'demo');
    try { await assert.rejects(importV1(other, v1), /기관/); } finally { other.close(); }
    await assert.rejects(importV1(store, path.join(dir, 'v2.sqlite')), /v1 DB 가 아닙니다/);
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('done 재시도: 503 CONTROL_DOWN·BOOTSTRAP_INCOMPLETE 는 백오프 재시도로 마무리, 그 밖의 오류는 바로 던진다', async () => {
  const dir = await tmp();
  const { server, client } = await serverFixture({ retries: 3, doneFailures: ['CONTROL_DOWN', 'BOOTSTRAP_INCOMPLETE'] });
  const store = openStore(path.join(dir, 'db', 'yh.sqlite'), 'yh');
  try {
    const report = await runBootstrap({ store, client, backup: { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() } });
    assert.equal(report.done, true); assert.equal(report.doneReplayed, true, 'BOOTSTRAP_INCOMPLETE 뒤 재전송은 replay 로 마무리');
    assert.equal(server.state.doneCalls.length, 3); assert.equal(server.state.finished, true); assert.equal(server.state.mode, 'pc');
    assert.ok(store.getMeta('bootstrap_at')); assert.equal(store.getMeta('bootstrap_done_pending'), null, '확정되면 표식 삭제');
  } finally { store.close(); await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('done 재개: BOOTSTRAP_INCOMPLETE 가 재시도를 다 쓰면 표식을 남기고 멈춤 → 다시 실행하면 받기(GET) 없이 같은 본문으로 done 만 → 완료', async () => {
  const dir = await tmp();
  const { server, client } = await serverFixture({ retries: 1, doneFailures: ['BOOTSTRAP_INCOMPLETE', 'BOOTSTRAP_INCOMPLETE'] });
  const store = openStore(path.join(dir, 'db', 'yh.sqlite'), 'yh');
  const backup = { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() };
  try {
    await assert.rejects(runBootstrap({ store, client, backup }), e => e.code === 'done_retry' && e.detail.serverCode === 'BOOTSTRAP_INCOMPLETE');
    assert.equal(server.state.mode, 'pc'); assert.equal(server.state.finished, false); assert.equal(store.getMeta('bootstrap_at'), null);
    const pending = JSON.parse(store.getMeta('bootstrap_done_pending'));
    assert.ok(pending.body.hashes.attendance && pending.body.backupAt && !('code' in pending.body), '표식에는 본문만(승인 코드 없음)');
    // 서버가 이미 pc 라 GET 은 403 — 재개 경로는 GET 을 하지 않는다
    await assert.rejects(client.getPart('classes', 0), e => e.code === 'PC_MODE_OFF');
    const gets = server.state.log.filter(l => l.startsWith('GET')).length;
    const dry = await runBootstrap({ store, client, dryRun: true });
    assert.equal(dry.donePending, true); assert.equal(server.state.doneCalls.length, 2, '드라이런은 done 을 보내지 않는다');
    const report = await runBootstrap({ store, client, backup });
    assert.equal(report.done, true); assert.equal(report.resumed, true); assert.equal(report.doneReplayed, true);
    assert.equal(server.state.log.filter(l => l.startsWith('GET')).length, gets, '재개는 GET 없이');
    assert.deepEqual(server.state.doneCalls.at(-1), { ...pending.body, code: '12345678' }, '같은 본문 재전송');
    assert.equal(server.state.finished, true); assert.ok(store.getMeta('bootstrap_at')); assert.equal(store.getMeta('bootstrap_done_pending'), null);
    assert.equal(store.recentAudit().find(a => a.op === 'bootstrap.done').detail.resumed, true);
    // 이미 끝났으면 --resume-done 도 skipped
    assert.equal((await runBootstrap({ store, client, backup, resumeDone: true })).skipped, true);
  } finally { store.close(); await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('done 재개: 표식 없이 resumeDone 이면 거절; 재전송이 승인 코드 만료(PC_MODE_OFF)면 done_unconfirmed; 서버가 BOOTSTRAP_MISMATCH 로 확정 거절하면 표식을 지우고 처음부터', async () => {
  const dir = await tmp();
  const backup = { backupDirectory: path.join(dir, 'backup'), backupKey: randomKey() };
  const f1 = await serverFixture({ retries: 0 });
  const s1 = openStore(path.join(dir, 'a', 'yh.sqlite'), 'yh');
  try {
    await assert.rejects(runBootstrap({ store: s1, client: f1.client, backup, resumeDone: true }), e => e.code === 'no_pending_done');
    assert.equal(f1.server.state.requests, 0);
    s1.setMeta('bootstrap_done_pending', JSON.stringify({ body: { counts: {}, hashes: {}, seq: 0, backupAt: 'x' }, at: 'x' }));
    f1.server.state.mode = 'pc'; f1.server.state.approvalExpired = true;
    await assert.rejects(runBootstrap({ store: s1, client: f1.client, backup }), e => e.code === 'done_unconfirmed');
    assert.ok(s1.getMeta('bootstrap_done_pending'), '닿았는지 모르면 표식을 남긴다'); assert.equal(s1.getMeta('bootstrap_at'), null);
  } finally { s1.close(); await f1.server.close(); }
  const f3 = await serverFixture({ retries: 0 });
  const s3 = openStore(path.join(dir, 'c', 'yh.sqlite'), 'yh');
  try { // 첫 done 이 409(받은 뒤 서버 자료가 바뀜) → 표식을 지워 다음 실행은 낡은 본문을 다시 보내지 않고 처음부터
    const racing = { ...f3.client, done: body => { f3.server.data.members.push({ memberNo: 'M100009', name: '늦게온사람' }); return f3.client.done(body); } };
    await assert.rejects(runBootstrap({ store: s3, client: racing, backup }), e => e.code === 'BOOTSTRAP_MISMATCH');
    assert.equal(s3.getMeta('bootstrap_done_pending'), null, '확정 거절이면 미확정 표식 없음');
    await assert.rejects(runBootstrap({ store: s3, client: f3.client, backup, resumeDone: true }), e => e.code === 'no_pending_done');
  } finally { s3.close(); await f3.server.close(); }
  const f4 = await serverFixture({ retries: 0 });
  const s4 = openStore(path.join(dir, 'd', 'yh.sqlite'), 'yh');
  try { // 받는 사이 관리자가 웹에서 [전환 취소] → done 은 403 PC_MODE_OFF(data_mode=server) → migration_cancelled · 표식 없음 · bootstrap_at 없음
    const cancelling = { ...f4.client, done: body => { f4.server.state.mode = 'server'; return f4.client.done(body); } };
    await assert.rejects(runBootstrap({ store: s4, client: cancelling, backup }), e => e.code === 'migration_cancelled' && /전환이 취소/.test(e.message));
    assert.equal(s4.getMeta('bootstrap_done_pending'), null); assert.equal(s4.getMeta('bootstrap_at'), null);
    // ★ M2 — 취소된 전환의 DB 로는 다시 이행하지 않는다(서버에서 지운 행이 되살아난 채 통과하므로) — 새 파일 요구
    assert.ok(s4.getMeta('migration_cancelled'), '취소 표식');
    const other = createBootstrapClient({ baseUrl: 'http://127.0.0.1:1', syncKey: 'tcsync_test', pcInstallId: 'install-1', approvalCode: '87654321', retries: 0, backoffMs: 1 });
    await assert.rejects(runBootstrap({ store: s4, client: other, backup }), e => e.code === 'db_from_cancelled' && /새 원본 DB 파일/.test(e.message));
    s4.setMeta('migration_cancelled', null);
    await assert.rejects(runBootstrap({ store: s4, client: other, backup }), e => e.code === 'db_from_other_attempt', '다른 승인 코드로 받다 만 DB 도 거절');
  } finally { s4.close(); await f4.server.close(); }
  { // 부트스트랩 전인데 행이 있는 DB(이 실행이 넣지 않은) → 거절 · 같은 실행에서 v1 을 먼저 들여온 경우(allowExisting)만 허용
    const f5 = await serverFixture({ retries: 0 });
    const s5 = openStore(path.join(dir, 'e', 'yh.sqlite'), 'yh');
    try {
      s5.upsertMember({ memberNo: 'M100001', name: '옛사람' }, { source: 'pc' });
      await assert.rejects(runBootstrap({ store: s5, client: f5.client, backup }), e => e.code === 'db_not_empty' && /빈 DB/.test(e.message));
      assert.equal(f5.server.state.requests, 0, '받기 전에 멈춘다');
      const r = await runBootstrap({ store: s5, client: f5.client, backup, allowExisting: true });
      assert.equal(r.done, true);
    } finally { s5.close(); await f5.server.close(); }
  }
  const f2 = await serverFixture({ retries: 0 });
  const s2 = openStore(path.join(dir, 'b', 'yh.sqlite'), 'yh');
  try { // 서버는 아직 pc-migrating — 낡은 본문은 409 → 표식 삭제 → 처음부터 받아 done
    s2.setMeta('bootstrap_done_pending', JSON.stringify({ body: { counts: {}, hashes: {}, seq: 0, backupAt: 'x' }, at: 'x' }));
    const report = await runBootstrap({ store: s2, client: f2.client, backup });
    assert.equal(report.done, true); assert.ok(!report.resumed); assert.equal(f2.server.state.doneCalls.length, 2); assert.equal(s2.getMeta('bootstrap_done_pending'), null);
  } finally { s2.close(); await f2.server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('CLI: PC 프로그램 실행 중(<db>.lock 의 pid 생존)이면 거절; 설정 파일 BOM 허용; BOOTSTRAP_INCOMPLETE 로 멈춘 뒤 재실행은 done 만 다시 보내 완료', async () => {
  const dir = await tmp();
  const run = args => new Promise(resolve => { const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TC_SYNC_KEY: 'tcsync_test' } }); let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.on('close', code => resolve({ code, out, err })); });
  const { server, baseUrl } = await serverFixture({ doneFailures: ['BOOTSTRAP_INCOMPLETE', 'BOOTSTRAP_INCOMPLETE', 'BOOTSTRAP_INCOMPLETE', 'BOOTSTRAP_INCOMPLETE'] });
  try {
    const db = path.join(dir, '원본', 'yh.sqlite');
    await import('node:fs/promises').then(f => f.mkdir(path.dirname(db), { recursive: true }));
    const cfg = path.join(dir, 'pc-settings.json');
    await writeFile(cfg, '﻿' + JSON.stringify({ institution: 'yh', server: baseUrl, backupDirectory: path.join(dir, '백업') }));
    const args = ['--db', db, '--commit', '--from-server', '--approval-code', '12345678', '--config', cfg];
    await writeFile(`${db}.lock`, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    for (const a of [args, args.filter(x => x !== '--commit')]) {
      const locked = await run(a);
      assert.equal(locked.code, 2); assert.match(locked.err, /실행 중입니다/); assert.equal(server.state.requests, 0);
    }
    await rm(`${db}.lock`);
    const first = await run(args);
    assert.equal(first.code, 1, first.err); const rep1 = JSON.parse(first.out);
    assert.equal(rep1.error.code, 'done_retry'); assert.equal(server.state.mode, 'pc'); assert.equal(server.state.finished, false);
    assert.equal(rep1.institution, 'yh', 'BOM 붙은 설정 파일의 기관 코드를 읽었다');
    const cfgAfter = JSON.parse((await readFile(cfg, 'utf8')).replace(/^﻿/, ''));
    assert.ok(cfgAfter.backupKey && cfgAfter.pcInstallId, 'BOM 파일에서도 백업 키·설치 ID 저장');
    await assert.rejects(stat(`${db}.lock`), /ENOENT/, '끝나면 잠금 파일을 지운다');
    const gets = server.state.log.filter(l => l.startsWith('GET')).length;
    const second = await run(args);
    assert.equal(second.code, 0, second.err + second.out); const rep2 = JSON.parse(second.out);
    assert.equal(rep2.steps.server.done, true); assert.equal(rep2.steps.server.resumed, true);
    assert.equal(server.state.log.filter(l => l.startsWith('GET')).length, gets, '재실행은 GET 없이 done 만');
    assert.equal(server.state.finished, true);
    const s = openStore(db, 'yh'); try { assert.ok(s.getMeta('bootstrap_at')); } finally { s.close(); }
  } finally { await server.close(); await rm(dir, { recursive: true, force: true }); }
});

test('CLI: 드라이런이 기본이고 원본 DB 를 만들지 않으며 출력에 실명이 없다; --commit 은 쓴다; 원본 파일 해시 불변', async () => {
  const dir = await tmp();
  const run = args => new Promise(resolve => { const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TC_SYNC_KEY: 'tcsync_test' } }); let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.on('close', code => resolve({ code, out, err })); });
  try {
    const v1 = path.join(dir, 'v1.sqlite'); await v1Fixture(v1);
    const folder = path.join(dir, '자료'); await import('node:fs/promises').then(f => f.mkdir(folder)); await csvFixture(folder);
    const before = { v1: await fileHash(v1), csv: await fingerprintFolder(folder) };
    const db = path.join(dir, '원본', 'yh.sqlite');
    const { server } = await serverFixture();
    try {
      const dry = await run(['--institution', 'yh', '--db', db, '--from-v1', v1, '--from-csv', folder, '--from-server']);
      assert.notEqual(dry.code, 0, '서버 주소·승인 코드가 없으면 실패'); assert.equal(server.state.requests, 0);
      await assert.rejects(stat(db), /ENOENT/);
      const { server: s2, baseUrl } = await serverFixture();
      try {
        const dry2 = await run(['--institution', 'yh', '--db', db, '--from-v1', v1, '--from-csv', folder, '--from-server', '--server', baseUrl, '--approval-code', '12345678']);
        assert.equal(dry2.code, 0, dry2.err + dry2.out); const rep = JSON.parse(dry2.out);
        assert.equal(rep.dryRun, true); assert.equal(rep.steps.server.done, false); assert.equal(rep.steps.v1.counts.attendance, 3); assert.equal(rep.steps.csv.review.attendance, 5);
        assert.ok(!dry2.out.includes(REAL_NAME) && !dry2.err.includes(REAL_NAME) && !dry2.out.includes('tcsync_test') && !dry2.out.includes('12345678'), '출력에 실명·키·코드 없음');
        await assert.rejects(stat(db), /ENOENT/, '드라이런은 원본 DB 를 만들지 않는다'); assert.equal(s2.state.doneCalls.length, 0);
        assert.equal((await readdir(dir)).includes('이관검토'), false);
        // 실제 적용
        const cfg = path.join(dir, 'pc-settings.json');
        const real = await run(['--institution', 'yh', '--db', db, '--commit', '--from-v1', v1, '--from-csv', folder, '--out', path.join(dir, '검토'), '--from-server', '--server', baseUrl, '--approval-code', '12345678', '--backup-dir', path.join(dir, '백업'), '--config', cfg]);
        assert.equal(real.code, 0, real.err); const rep2 = JSON.parse(real.out);
        assert.equal(rep2.steps.server.done, true); assert.equal(s2.state.doneCalls.length, 1); assert.equal(rep2.counts.attendance, 8); assert.equal(rep2.integrity.integrity, 'ok');
        assert.ok(JSON.parse(await readFile(cfg, 'utf8')).pcInstallId && JSON.parse(await readFile(cfg, 'utf8')).backupKey, '설정 파일에 설치 ID·백업 키');
        assert.ok((await readdir(path.join(dir, '검토'))).includes(REVIEW_FILES.attendance));
        const s = openStore(db, 'yh'); try { assert.equal(s.getMeta('pc_install_id'), JSON.parse(await readFile(cfg, 'utf8')).pcInstallId); assert.ok(s.getMeta('bootstrap_at')); } finally { s.close(); }
        // 다시 --commit: 전부 건너뛰고 아무 것도 안 바뀐다
        const rerun = await run(['--institution', 'yh', '--db', db, '--commit', '--from-v1', v1, '--from-csv', folder, '--out', path.join(dir, '검토'), '--from-server', '--server', baseUrl, '--approval-code', '12345678', '--backup-dir', path.join(dir, '백업'), '--config', cfg]);
        assert.equal(rerun.code, 0, rerun.err); const rep3 = JSON.parse(rerun.out);
        assert.equal(rep3.steps.server.skipped, true); assert.equal(rep3.steps.v1.replayed, true); assert.equal(rep3.steps.csv.replayed, true); assert.deepEqual(rep3.counts, rep2.counts); assert.equal(s2.state.doneCalls.length, 1);
      } finally { await s2.close(); }
    } finally { await server.close(); }
    assert.equal(await fileHash(v1), before.v1); assert.deepEqual(await fingerprintFolder(folder), before.csv);
    assert.equal((await run(['--institution', 'yh', '--db', db, '--from-v1', db])).code, 2, 'v1 파일과 db 가 같으면 거절');
    assert.equal((await run([])).code, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('CLI --mark-bootstrapped: 취소된 전환의 DB·done 을 보낸 적 없는 DB 는 거절, 미확정 표식이 있는 DB 만 표시(표식은 지움)', async () => {
  const dir = await tmp();
  const run = args => new Promise(resolve => { const p = spawn(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TC_SYNC_KEY: 'tcsync_test' } }); let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.on('close', code => resolve({ code, json: (() => { try { return JSON.parse(out); } catch { return null; } })(), err })); });
  try {
    const db = path.join(dir, '원본', 'yh.sqlite');
    const s = openStore(db, 'yh');
    s.setMeta('bootstrap_done_pending', JSON.stringify({ body: { counts: {}, hashes: {}, seq: 0, backupAt: 'x' }, at: 'x' }));
    s.setMeta('migration_cancelled', '2026-10-14T00:00:00Z'); s.close();
    let r = await run(['--institution', 'yh', '--db', db, '--mark-bootstrapped', '--commit']);
    assert.equal(r.code, 1); assert.equal(r.json.error.code, 'mark_refused'); assert.match(r.json.error.message, /취소된 전환/);
    const s2 = openStore(db, 'yh'); s2.setMeta('migration_cancelled', null); s2.setMeta('bootstrap_done_pending', null); s2.close();
    r = await run(['--institution', 'yh', '--db', db, '--mark-bootstrapped', '--commit']);
    assert.equal(r.json.error.code, 'mark_refused'); assert.match(r.json.error.message, /미확정 표식/);
    const s3 = openStore(db, 'yh'); s3.setMeta('bootstrap_done_pending', JSON.stringify({ body: {}, at: 'x' })); s3.close();
    r = await run(['--institution', 'yh', '--db', db, '--mark-bootstrapped', '--commit']);
    assert.equal(r.code, 0, r.err); assert.equal(r.json.steps.mark.marked, true);
    const s4 = openStore(db, 'yh'); try { assert.ok(s4.getMeta('bootstrap_at')); assert.equal(s4.getMeta('bootstrap_done_pending'), null); } finally { s4.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
