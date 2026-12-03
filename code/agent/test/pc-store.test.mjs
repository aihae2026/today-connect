import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { openStore, StoreError, DDL, TABLES, SCHEMA_VERSION, writeBackup, createBackupManager, restoreBackup, randomKey, loadOrCreateBackupKey, canonical, canonicalizeEvent, hashOf } from '../src/pc/store/index.mjs';

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'tc-pc-store-'));
const norm = s => s.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').trim();
const DESIGN = process.env.TC_DESIGN_DOC || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/pc-original-design-appendix.md');
/** 설계안 부록 D 의 ```sql 블록에서 CREATE 문만 뽑는다. */
async function appendixD() {
  const doc = await readFile(DESIGN, 'utf8');
  const block = doc.split('### 부록 D')[1]?.match(/```sql\n([\s\S]*?)```/)?.[1];
  assert.ok(block, '설계안 부록 D 의 sql 블록을 찾지 못했다: ' + DESIGN);
  return block.split(';').map(x => norm(x)).filter(x => /^CREATE /.test(x));
}
function seed(s) {
  s.upsertClass({ id: 'c1', name: '수업A', day: '화', time: '10:00', place: '교육실', tch: '강사', mgr: '담당', cap: 10 }, { source: 'bootstrap', serverRev: 1 });
  s.upsertClass({ id: 'c2', name: '수업B', day: '목', cap: 5 }, { source: 'bootstrap', serverRev: 1 });
  s.upsertMember({ memberNo: '0001', name: '가상회원', phone: '01000000000' }, { source: 'bootstrap' });
  s.upsertMember({ memberNo: '0002', name: '가상둘', phone: '01000000001' }, { source: 'bootstrap' });
  s.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'active' }, { source: 'bootstrap', effective: '2026-03-01T00:00:00Z' });
  s.upsertEnrollment({ classId: 'c1', memberNo: '0002', status: 'active' }, { source: 'bootstrap', effective: '2026-03-01T00:00:00Z' });
  s.upsertEnrollment({ classId: 'c2', memberNo: '0001', status: 'active' }, { source: 'bootstrap', effective: '2026-03-01T00:00:00Z' });
  s.putTerms({ terms: [{ id: 't1', name: '2026 1학기', startDate: '2026-03-01', endDate: '2026-06-30' }, { id: 't2', name: '2026 2학기', startDate: '2026-09-01', endDate: '2026-12-20' }] });
}

test('부록 D DDL 과 1:1 — 설계안 파일의 부록 D 를 직접 읽어 표·열·인덱스를 대조, user_version=2', async () => {
  const s = openStore(':memory:', 'yh');
  try {
    const got = new Map(s._all("SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL").map(r => [r.name, norm(r.sql)]));
    const design = await appendixD();
    const stmts = DDL.split(';').map(x => norm(x)).filter(Boolean);
    assert.equal(stmts.length, TABLES.length + 3, '표 26 + 인덱스 3');
    assert.deepEqual(stmts, design, 'schema.mjs 의 DDL 이 설계안 부록 D 와 다르다');
    for (const stmt of design) {
      const name = stmt.match(/^CREATE (?:TABLE|INDEX) (\w+)/)[1];
      assert.equal(got.get(name), stmt, `DDL 불일치: ${name}`);
    }
    assert.equal(got.size, design.length, 'DB 에 설계안에 없는 표·인덱스가 있다');
    assert.equal(s._one('PRAGMA user_version').user_version, SCHEMA_VERSION);
    assert.equal(s.getMeta('institution'), 'yh'); assert.equal(s.getMeta('schema'), '2');
    assert.deepEqual(s.inboxCursor(), { last_seq: 0, acked_seq: 0 });
    assert.equal(s._one('PRAGMA foreign_keys').foreign_keys, 1);
    assert.throws(() => s.setMeta('institution', 'x'), /기관·스키마/);
  } finally { s.close(); }
});

test('v1(local-first) DB·다른 기관·모르는 판은 열지 않는다', async () => {
  const dir = await tmp();
  try {
    const v1 = path.join(dir, 'v1.sqlite');
    const { LocalDatabase } = await import('../src/local-first/database.mjs');
    new LocalDatabase(v1, 'yh').close();
    assert.throws(() => openStore(v1, 'yh'), e => e instanceof StoreError && e.code === 'migration_required');
    const v2 = path.join(dir, 'sub', 'v2.sqlite');
    openStore(v2, 'yh').close();
    assert.throws(() => openStore(v2, 'other'), e => e.code === 'institution_mismatch');
    const raw = new DatabaseSync(v2); raw.exec('PRAGMA user_version=9'); raw.close();
    assert.throws(() => openStore(v2, 'yh'), e => e.code === 'schema_mismatch');
    // 재개방은 데이터를 보존한다
    const again = path.join(dir, 'again.sqlite');
    const a = openStore(again, 'yh'); a.upsertClass({ id: 'c1', name: '수업' }); a.close();
    const b = openStore(again, 'yh'); assert.equal(b.getClass('c1').name, '수업'); b.close();
    if (process.platform !== 'win32') assert.equal((await stat(again)).mode & 0o777, 0o600);
    assert.throws(() => openStore(path.join(dir, 'none.sqlite'), 'yh', { readOnly: true }), e => e.code === 'missing');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('operationId 멱등: 재적용은 값을 덮지 않고 이전 결과를 돌려주며, 같은 id 다른 내용은 거절', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    const req = { kind: 'attendance.set', key: 'c1|0001|2026-10-06', payload: { status: '출석', roundNo: 1 } };
    const first = s.operation('op-1', { device: 'web', op: 'attendance.set', key: req.key, request: req }, st => st.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', roundNo: 1, status: '출석', recordedBy: 'web' }, { source: 'web', serverRev: 1 }));
    assert.equal(first.replayed, false); assert.equal(first.result.row.status, '출석');
    // 그 뒤 PC 가 결석으로 고침
    s.operation('op-2', { op: 'attendance.set', key: req.key, request: { x: 2 } }, st => st.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '결석' }, { source: 'pc' }));
    assert.equal(s.getAttendance('c1', '0001', '2026-10-06').status, '결석');
    // op-1 재전송(키 순서가 달라도 같은 해시) → fn 미실행, 값 유지
    let ran = 0;
    const replay = s.operation('op-1', { device: 'web', op: 'attendance.set', key: req.key, request: { payload: { roundNo: 1, status: '출석' }, key: req.key, kind: 'attendance.set' } }, () => { ran++; });
    assert.equal(replay.replayed, true); assert.equal(ran, 0);
    assert.equal(replay.result.row.status, '출석', '이전 결과를 그대로');
    assert.equal(s.getAttendance('c1', '0001', '2026-10-06').status, '결석', '재적용이 현재 값을 덮지 않는다');
    assert.throws(() => s.operation('op-1', { request: { different: true } }, () => {}), e => e.code === 'conflict');
    assert.equal(s._one('SELECT COUNT(*) n FROM operations').n, 2);
    assert.equal(s.recentAudit().length, 2);
    assert.ok(s.hasOperation('op-1') && !s.hasOperation('op-9'));
    assert.equal(canonical({ b: 1, a: [1, { d: 2, c: 3 }] }), canonical({ a: [1, { c: 3, d: 2 }], b: 1 }));
    assert.equal(canonical({ a: null, b: 1 }), canonical({ b: 1, a: undefined }), 'null 과 undefined 는 같다'); assert.equal(canonical({ a: null, b: 1 }), canonical({ b: 1 }));
    assert.equal(canonical([null, 1]), canonical([undefined, 1])); assert.equal(canonical(null), canonical(undefined));
    assert.notEqual(canonical({ v: 1 }), canonical({ v: '1' }), '숫자와 숫자형 문자열은 다르게 둔다(문서화)');
    for (const bad of [new Date(), new Map(), new Set(), () => 1, 10n]) assert.throws(() => hashOf({ bad }), e => e.code === 'invalid');
    const ev = canonicalizeEvent({ seq: 9, createdAt: 'x', origin: 'web', opId: 'o', kind: 'attendance.set', key: 'k', payload: { z: undefined, b: null, a: [undefined, { y: 1, x: undefined }] } });
    assert.deepEqual(ev, { key: 'k', kind: 'attendance.set', opId: 'o', payload: { a: [null, { y: 1 }], b: null } }); assert.deepEqual(Object.keys(ev.payload), ['a', 'b']);
    assert.throws(() => canonicalizeEvent({ opId: 'o', payload: { d: new Date() } }), e => e.code === 'invalid'); assert.throws(() => canonicalizeEvent(null), e => e.code === 'invalid');
  } finally { s.close(); }
});

test('버전 충돌: expectVersion 이 다르면 conflict 와 현재 행을 돌려준다(판단은 sync-client)', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    const r1 = s.upsertClass({ id: 'c1', place: '새 장소' }, { source: 'pc', expectVersion: 1 });
    assert.deepEqual(r1.changed, ['place']); assert.equal(r1.row.version, 2); assert.equal(r1.row.dirty, 1); assert.equal(r1.row.local_rev, 2, '새 행 1 → 변경 2 (모든 출처 +1)');
    assert.equal(r1.row.name, '수업A', '주지 않은 칸은 유지(C2 칸 단위)');
    assert.throws(() => s.upsertClass({ id: 'c1', name: '낡은 이름' }, { source: 'web', expectVersion: 1 }), e => e.code === 'conflict' && e.detail.current === 2 && e.detail.row.place === '새 장소');
    assert.equal(s.getClass('c1').name, '수업A');
    const same = s.upsertClass({ id: 'c1', place: '새 장소' }, { source: 'web', expectVersion: 2 });
    assert.deepEqual(same.changed, []); assert.equal(same.row.version, 2, '같은 값은 버전을 올리지 않는다');
    const m = s.upsertMember({ memberNo: '0001', phone: '01099999999' }, { source: 'excel', expectVersion: 1 });
    assert.deepEqual(m.changed, ['phone']); assert.equal(m.row.name, '가상회원'); assert.equal(m.row.dirty, 1, '엑셀 출처도 미전송 표식'); assert.equal(m.row.local_rev, 2);
    assert.equal(s.upsertMember({ memberNo: '0002', phone: '01000000009' }, { source: 'web' }).row.dirty, 0, '웹 출처는 dirty 를 올리지 않는다');
    assert.throws(() => s.upsertMember({ memberNo: '0001', name: 'x' }, { expectVersion: 1 }), e => e.code === 'conflict');
    // 출결·등록은 local_rev 가 버전 — 모든 출처가 +1 (A-3): 웹 사건이 칸을 바꾸면 PC 의 낡은 expectVersion 이 걸린다
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '출석' }, { source: 'pc' });
    assert.throws(() => s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '결석' }, { source: 'web', expectVersion: 0 }), e => e.code === 'conflict' && e.detail.current === 1);
    assert.equal(s.getAttendance('c1', '0001', '2026-10-06').status, '출석');
    const web = s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '공결' }, { source: 'web', serverRev: 5, expectVersion: 1 });
    assert.equal(web.row.local_rev, 2, '웹 변경도 버전을 올린다'); assert.equal(web.row.dirty, 1, '미전송 PC 변경 표식은 유지(sync-client 가 판정)');
    assert.throws(() => s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '결석' }, { source: 'pc', expectVersion: 1 }), e => e.code === 'conflict' && e.detail.current === 2, 'PC 화면의 낡은 버전이 웹 값을 덮지 못한다');
    assert.equal(s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '공결' }, { source: 'web', expectVersion: 2 }).row.local_rev, 2, '같은 값은 버전 불변');
    const en = s.upsertEnrollment({ classId: 'c2', memberNo: '0002', status: 'waiting' }, { source: 'web', expectVersion: 0 });
    assert.equal(en.row.local_rev, 1); assert.throws(() => s.upsertEnrollment({ classId: 'c2', memberNo: '0002', status: 'active' }, { source: 'pc', expectVersion: 0 }), e => e.code === 'conflict');
    // 미전송 PC 변경 조회(§2-5 재료)
    s.enqueueOutbox({ opId: 'o1', kind: 'attendance.set', key: 'c1|0001|2026-10-06', payload: { status: '출석' }, baseRev: 1 });
    assert.equal(s.pendingOutboxFor('c1|0001|2026-10-06').length, 1);
    assert.equal(s.enqueueOutbox({ opId: 'o1', kind: 'attendance.set', key: 'k', payload: {} }).replayed, true);
    assert.equal(s.markPushed('o1', { status: 'applied', serverRev: 7 }), 1);
    assert.equal(s.markPushed('o1', {}), 0, '두 번 표시 안 함');
    assert.equal(s.pendingOutbox().length, 0);
    s.markSynced('attendance', 'c1|0001|2026-10-06', 7);
    const att = s.getAttendance('c1', '0001', '2026-10-06'); assert.equal(att.dirty, 0); assert.equal(att.server_rev, 7);
  } finally { s.close(); }
});

test('트랜잭션: 중간 실패 시 전부 원복(operations·audit 포함), 중첩 SAVEPOINT 도 되돌린다', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    const before = s.counts();
    assert.throws(() => s.operation('op-x', { request: 1 }, st => {
      st.upsertClass({ id: 'c3', name: '새 수업' });
      st.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '출석' });
      st.upsertEnrollment({ classId: 'c9', memberNo: '0001', status: 'active' }); // FK 위반 → 실패
    }));
    assert.deepEqual(s.counts(), before, '아무 것도 남지 않는다');
    assert.equal(s.getClass('c3'), null); assert.equal(s.hasOperation('op-x'), false);
    const out = s.transaction(st => {
      st.upsertClass({ id: 'c3', name: '새 수업' });
      assert.throws(() => st.transaction(inner => { inner.upsertClass({ id: 'c4', name: '안쪽' }); throw new Error('boom'); }), /boom/);
      return st.getClass('c4');
    });
    assert.equal(out, null); assert.ok(s.getClass('c3'));
    assert.throws(() => s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '10/06', status: '출석' }), e => e.code === 'invalid');
    assert.throws(() => s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: 'present' }), e => e.code === 'invalid');
    assert.throws(() => s.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'cancelled' }), e => e.code === 'invalid');
  } finally { s.close(); }
});

test('삭제는 없다: 수업 종료·출결 묘비·개입 취소만 있고 행 수는 줄지 않는다', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', roundNo: 3, status: '결석', recordedBy: 'web' }, { source: 'web' });
    const iv = s.recordIntervention({ id: 'iv-1', classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', action: '유선연락', reasons: ['건강', '건강'], recordedBy: '담당', recordedAt: '2026-10-06T03:00:00Z' }, { source: 'web' });
    assert.deepEqual(iv.row.reasons, ['건강']);
    assert.equal(s.recordIntervention({ id: 'iv-1', classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', action: '대면', recordedBy: 'x' }).row.action, '유선연락', '같은 id 는 덮지 않는다');
    const before = s.counts();
    const end = s.endClass('c1', { endedBy: 'admin', endedAt: '2026-10-07T00:00:00Z' });
    assert.equal(end.row.status, 'ended'); assert.equal(end.row.ended_by, 'admin'); assert.deepEqual(end.changed, ['status']);
    assert.deepEqual(s.endClass('c1').changed, [], '종료 재적용은 멱등');
    const cleared = s.clearAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06' }, { clearedBy: 'web', clearedAt: '2026-10-07T01:00:00Z' });
    assert.equal(cleared.row.deleted_at, '2026-10-07T01:00:00Z'); assert.equal(cleared.row.status, '결석', '묘비는 값을 지우지 않는다');
    assert.deepEqual(s.clearAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06' }).changed, []);
    assert.equal(s.clearAttendance({ classId: 'c1', memberNo: '0002', sessionDate: '2026-10-06' }).row, null, '없는 행은 만들지 않는다');
    const del = s.deleteIntervention('iv-1', { deletedBy: 'web' });
    assert.ok(del.row.deleted_at); assert.equal(s.listInterventions({ sessionDate: '2026-10-06' }).length, 0); assert.equal(s.listInterventions({ memberNo: '0001', includeDeleted: true }).length, 1);
    s.removeEnrollment('c1', '0002', { source: 'web' });
    assert.equal(s.getEnrollment('c1', '0002').status, 'inactive'); assert.equal(s.enrollmentHistory('c1', '0002').length, 2);
    assert.equal(s.activeAt('c1', '0002', '2026-05-01T00:00:00Z'), true);
    const after = s.counts();
    for (const k of ['classes', 'members', 'enrollments', 'interventions']) assert.equal(after[k], before[k], `${k} 행 수 불변`);
    assert.equal(after.attendance, before.attendance); assert.equal(after.attendanceDeleted, 1);
    assert.equal(s.listClasses().length, 1); assert.equal(s.listClasses({ includeEnded: true }).length, 2);
    assert.equal(s.reopenClass('c1').row.status, 'active');
    // C5 되살림
    assert.equal(s.restoreAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06' }).row.deleted_at, null);
    // 물리 삭제 API 가 없다
    const names = Object.getOwnPropertyNames(Object.getPrototypeOf(s)).filter(n => /^(delete|remove|purge|drop|truncate)/i.test(n));
    assert.deepEqual(names.sort(), ['deleteIntervention', 'removeEnrollment'], '이름이 delete/remove 인 것은 묘비·상태 변경뿐');
    assert.equal(s.integrity().foreignKeys, 0);
  } finally { s.close(); }
});

test('회원번호 발급(member.assigned)·설정 사본·문자 이력·삭제 대기·충돌·이관·정리 기록', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    s.upsertMember({ memberNo: 'tmp-abc', name: '새 회원' }, { source: 'pc' });
    s.upsertEnrollment({ classId: 'c2', memberNo: 'tmp-abc', status: 'waiting' }, { source: 'pc' });
    s.setAttendance({ classId: 'c2', memberNo: 'tmp-abc', sessionDate: '2026-10-08', status: '출석' }, { source: 'pc' });
    s.recordIntervention({ id: 'iv-t', classId: 'c2', memberNo: 'tmp-abc', sessionDate: '2026-10-08', action: '보류', recordedBy: 'pc' });
    assert.throws(() => s.assignMemberNo('tmp-abc', '0001'), e => e.code === 'conflict' && e.detail.collisions.members === 1 && e.detail.collisions.enrollments === 1);
    // 대상 번호에 회원은 없지만 같은 수업·날짜 출결이 있는 경우도 StoreError('conflict')
    s.setAttendance({ classId: 'c2', memberNo: '0004', sessionDate: '2026-10-08', status: '결석' }, { source: 'web' });
    assert.throws(() => s.assignMemberNo('tmp-abc', '0004'), e => e.code === 'conflict' && e.detail.collisions.attendance === 1);
    assert.equal(s.getMember('tmp-abc').name, '새 회원', 'fail 은 아무 것도 바꾸지 않는다');
    assert.throws(() => s.assignMemberNo('tmp-abc', '0004', { onExisting: 'bogus' }), e => e.code === 'invalid');
    s.assignMemberNo('tmp-abc', '0003');
    assert.equal(s.getMember('tmp-abc'), null); assert.equal(s.getAttendance('c2', '0003', '2026-10-08').status, '출석'); assert.equal(s.getIntervention('iv-t').member_no, '0003');
    assert.equal(s.integrity().foreignKeys, 0);
    // merge: 대상 행을 덮지 않고 겹치는 tmp 행만 묘비·inactive, 나머지는 옮긴다
    s.upsertMember({ memberNo: 'tmp-m', name: '중복후보' }, { source: 'pc' }); s.upsertClass({ id: 'c3', name: '수업C' });
    s.upsertEnrollment({ classId: 'c1', memberNo: 'tmp-m', status: 'active' }, { source: 'pc' }); s.upsertEnrollment({ classId: 'c2', memberNo: 'tmp-m', status: 'waiting' }, { source: 'pc' }); s.upsertEnrollment({ classId: 'c3', memberNo: 'tmp-m', status: 'waiting' }, { source: 'pc' });
    s.setAttendance({ classId: 'c1', memberNo: 'tmp-m', sessionDate: '2026-10-06', status: '결석' }, { source: 'pc' }); s.setAttendance({ classId: 'c1', memberNo: 'tmp-m', sessionDate: '2026-10-07', status: '출석' }, { source: 'pc' });
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', status: '출석' }, { source: 'web' });
    s.recordIntervention({ id: 'iv-m', classId: 'c1', memberNo: 'tmp-m', sessionDate: '2026-10-06', action: '보류', recordedBy: 'pc' });
    const before = s.counts();
    const merged = s.assignMemberNo('tmp-m', '0001', { onExisting: 'merge' });
    assert.equal(merged.merged, true); assert.deepEqual(merged.collisions, { members: 1, enrollments: 2, attendance: 1, absence_notices: 0 });
    assert.equal(s.getMember('0001').name, '가상회원', '대상 회원 행은 덮지 않는다'); assert.equal(s.getAttendance('c1', '0001', '2026-10-06').status, '출석', '대상 출결은 그대로');
    assert.equal(s.getAttendance('c1', 'tmp-m', '2026-10-06').deleted_by, 'merged', '겹친 tmp 출결은 묘비'); assert.equal(s.getAttendance('c1', '0001', '2026-10-07').status, '출석', '안 겹친 출결은 옮김');
    assert.equal(s.getEnrollment('c1', 'tmp-m').status, 'inactive'); assert.equal(s.getEnrollment('c2', 'tmp-m').status, 'inactive'); assert.equal(s.getEnrollment('c2', '0001').status, 'active', '대상 등록은 그대로'); assert.equal(s.getEnrollment('c3', '0001').status, 'waiting', '안 겹친 등록은 옮김'); assert.equal(s.getEnrollment('c3', 'tmp-m'), null); assert.equal(s.getIntervention('iv-m').member_no, '0001');
    const after = s.counts(); for (const k of ['members', 'enrollments', 'attendance', 'interventions']) assert.equal(after[k], before[k], `${k} 행 수 불변(물리 삭제 없음)`);
    assert.equal(s.integrity().foreignKeys, 0); assert.equal(s.rosterRows().some(r => r.memberNo === 'tmp-m'), false, 'tmp 는 명단에서 사라진다');
    assert.equal(s.getTerms().terms.length, 2);
    assert.deepEqual(s.termWindow({ today: '2026-10-13' }), { termId: 't2', name: '2026 2학기', from: '2026-09-01', to: '2026-12-20', classSpecific: false });
    assert.equal(s.termWindow({ today: '2026-07-15' }).termId, 't1', '방학엔 직전 학기');
    // A-2: 서버 terms.js readTermCalendar 의 GET 응답 모양 그대로(breaks 의 id·name 은 D1 값)
    const fromServer = { available: true, termCalendar: { terms: [{ id: 'tm1', name: '1학기', start: '2026-03-01', end: '2026-06-30', breaks: [{ id: 7, name: '봄방학', start: '2026-05-01', end: '2026-05-05' }] }],
      classOverrides: { c2: { start: '2026-04-01', end: '2026-05-31', breaks: [{ id: 9, name: '', start: '2026-04-10', end: '2026-04-12' }] } } } };
    assert.deepEqual(s.putTerms(fromServer), { terms: 1, classTerms: 1, breaks: 2 });
    assert.deepEqual(s.putTerms(fromServer.termCalendar), { terms: 1, classTerms: 1, breaks: 2 }, 'termCalendar 만 넘겨도 된다');
    const back = s.getTerms();
    assert.deepEqual({ terms: back.terms, classOverrides: back.classOverrides }, fromServer.termCalendar, '저장 → 조회가 서버 모양을 보존');
    assert.deepEqual(back.raw.breaks.map(b => [b.id, b.scope, b.owner_id, b.name]), [[9, 'class', 'c2', ''], [7, 'term', 'tm1', '봄방학']]);
    assert.deepEqual(s.termWindow({ today: '2026-04-15', classId: 'c2' }), { termId: null, from: '2026-04-01', to: '2026-05-31', classSpecific: true });
    assert.throws(() => s.putTerms({ terms: [{ id: 't', start: '2026-01-01', end: '2026-02-01', breaks: [{ id: 1, start: '2026-01-02', end: '2026-01-03' }, { id: 1, start: '2026-01-04', end: '2026-01-05' }] }] }), e => e.code === 'invalid');
    assert.equal(s.getTerms().terms[0].id, 'tm1', '실패한 교체는 원복');
    // A-7: 경계(>=·<=)·전부 미래·예외 기간 비면 기관 학기로
    s.putTerms({ terms: [{ id: 'a', name: 'A', start: '2026-03-01', end: '2026-06-30' }, { id: 'b', name: 'B', start: '2026-09-01', end: '2026-12-20' }], classOverrides: { c2: { start: null, end: null, breaks: [] } } });
    assert.equal(s.termWindow({ today: '2026-03-01' }).termId, 'a', '첫날 포함'); assert.equal(s.termWindow({ today: '2026-06-30' }).termId, 'a', '마지막날 포함');
    assert.equal(s.termWindow({ today: '2026-07-01' }).termId, 'a', '하루 뒤는 직전 학기'); assert.equal(s.termWindow({ today: '2026-09-01' }).termId, 'b'); assert.equal(s.termWindow({ today: '2026-08-31' }).termId, 'a');
    assert.equal(s.termWindow({ today: '2026-02-28' }), null, '학기가 전부 미래면 null');
    assert.equal(s.termWindow({ today: '2026-10-13', classId: 'c2' }).termId, 'b', 'class_terms 의 start/end 가 비면 기관 학기로');
    assert.equal(s.termWindow({ today: '2027-01-01' }).termId, 'b', '모두 지났으면 마지막 학기');
    s.putAnalysisContext('expectedSessions', [{ memberNo: '0001', n: 3 }]); assert.equal(s.getAnalysisContext('expectedSessions')[0].n, 3);
    s.putAnalysisInput({ month: '2026-09', periodDays: 168, input: { items: [] } }); s.putAnalysisResult({ month: '2026-09', result: { mode: 'ai', items: [] } });
    assert.equal(s.getAnalysisResult().result.mode, 'ai');
    s.recordAnalysisAction({ id: 'a1', memberNo: '0001', action: '유선연락', resultMonth: '2026-09' }); assert.equal(s.listAnalysisActions({ memberNo: '0001' }).length, 1);
    s.smsLogSeen('c1|0001|2026-10-06', { kind: 'absence' }); s.smsLogSent('c1|0001|2026-10-06'); assert.ok(s.smsLogGet('c1|0001|2026-10-06').sent_at);
    s.notePendingDelete({ key: 'c1|0001|2026-09-01', kind: 'attendance.clear', fromSeq: 12 }); s.notePendingDelete({ key: 'c1|0001|2026-09-01', kind: 'attendance.clear', fromSeq: 13 });
    assert.equal(s.listPendingDeletes()[0].from_seq, 12); assert.equal(s.decidePendingDelete('c1|0001|2026-09-01', 'keep').decided, 'keep'); assert.equal(s.listPendingDeletes().length, 0);
    assert.throws(() => s.decidePendingDelete('nope', 'delete'), e => e.code === 'missing');
    const c = s.recordConflict({ key: 'c1|0001|2026-10-06', field: 'status', pcValue: '결석', webValue: '출석', chosen: 'pc' });
    assert.equal(s.listConflicts()[0].web_value, '출석'); assert.equal(s.resolveConflict(c.id, 'web'), 1);
    s.upsertHandover({ classId: 'c1', status: 'pending', requestedAt: '2026-10-10T00:00:00Z', counts: { attendance: 3 }, hash: 'h' });
    assert.equal(s.upsertHandover({ classId: 'c1', status: 'acked', ackedAt: '2026-10-10T00:01:00Z' }).counts.attendance, 3, '이전 값 보존');
    assert.equal(s.listHandovers({ pendingOnly: true }).length, 0);
    s.recordRetention({ runId: 'r1', proposalId: 'p1', counts: { attendance: 10 }, hashes: { 'c1|2026-03': 'x' } }); s.recordRetention({ runId: 'r1', proposalId: 'p1' });
    assert.equal(s.listRetention().length, 1);
    assert.equal(s.addMemo({ memo: '메모', memberNo: '0001', writtenBy: '담당' }).id, 1); assert.equal(s.listMemos({ memberNo: '0001' }).length, 1);
    s.upsertAbsenceNotice({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-06', method: 'web' }); assert.equal(s.classCounts('c1').notices, 1);
  } finally { s.close(); }
});

test('엑셀 조회(§5 fsRows 모양): 수업·명단·현재 학기 출결 행 집합', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    for (const [d, st] of [['2026-05-10', '출석'], ['2026-09-08', '결석'], ['2026-10-06', '출석'], ['2026-10-13', null]]) s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: d, status: st, roundNo: 1 }, { source: 'web' });
    s.setAttendance({ classId: 'c2', memberNo: '0001', sessionDate: '2026-10-09', status: '공결' }, { source: 'web' });
    s.clearAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-09-08' });
    const cls = s.classRows(); assert.deepEqual(Object.keys(cls[0]).slice(0, 8), ['id', 'name', 'day', 'time', 'place', 'tch', 'mgr', 'cap']);
    const roster = s.rosterRows(); assert.equal(roster.length, 3); assert.deepEqual(roster[0], { memberNo: '0001', name: '가상회원', nameBroken: false, classId: 'c1', className: '수업A', status: 'active', classStatus: 'active', optOut: false });
    assert.equal(roster[0].phone, undefined, '명단엔 전화 없음(기본)'); assert.equal(s.rosterRows({ withPhone: true })[0].phone, '01000000000');
    const term = s.attendanceRows({ today: '2026-10-13' });
    assert.deepEqual(term.map(r => [r.sessionDate, r.classId, r.status]), [['2026-10-06', 'c1', '출석'], ['2026-10-09', 'c2', '공결'], ['2026-10-13', 'c1', '']], '현재 학기(9/1~)만, 묘비 제외, 미체크는 빈칸');
    assert.deepEqual(Object.keys(term[0]).slice(0, 7), ['sessionDate', 'roundNo', 'classId', 'className', 'memberNo', 'name', 'status']);
    assert.equal(s.attendanceRows({ scope: 'all', today: '2026-10-13' }).length, 4);
    assert.equal(s.attendanceRows({ scope: 'all', includeDeleted: true }).length, 5);
    assert.equal(s.attendanceRows({ scope: { from: '2026-05-01', to: '2026-05-31' } }).length, 1);
    assert.equal(s.attendanceRows({ scope: 'term', today: '2026-07-15' }).length, 1, '방학: 직전 학기');
    s.endClass('c2'); assert.equal(s.attendanceRows({ today: '2026-10-13' }).length, 2); assert.equal(s.attendanceRows({ today: '2026-10-13', includeEnded: true }).length, 3);
    s.putTerms({}); assert.equal(s.termWindow(), null); assert.deepEqual(s.getTerms().classOverrides, {}); assert.equal(s.attendanceRows({ scope: 'term' }).length, 3, '학기 미등록이면 자르지 않는다(Q1)');
    assert.throws(() => s.attendanceRows({ scope: 'bogus' }), e => e.code === 'invalid');
  } finally { s.close(); }
});

test('백업: 2초 디바운스 암호화 .tcbackup, ack 는 백업 뒤에만, 복원은 새 파일로만·last_ack_seq 보존', async () => {
  const dir = await tmp();
  try {
    const file = path.join(dir, 'db', 'institution.sqlite'), backupDirectory = path.join(dir, 'backup');
    const backupKey = await loadOrCreateBackupKey(path.join(dir, 'settings.json'));
    assert.equal(await loadOrCreateBackupKey(path.join(dir, 'settings.json')), backupKey, '키는 한 번만 만든다');
    const s = openStore(file, 'yh');
    const mgr = createBackupManager(s, { backupDirectory, backupKey, debounceMs: 30 });
    try {
      seed(s);
      s.upsertMember({ memberNo: 'MNO-PLAINTEXT-MARK-9f2c', name: 'PRIVATE_NAME_표식', phone: '01012345678' });   /* 번호는 암호문에 우연히 나올 수 없는 긴 표식(짧은 '0009' 는 base64 안에 간헐적으로 나왔다) */
      await assert.rejects(writeBackup(s, { backupDirectory: path.dirname(file), backupKey }), /다른 폴더/);
      await assert.rejects(writeBackup(s, { backupDirectory, backupKey: 'short' }), e => e.code === 'invalid');
      // 사건 3건 반영했지만 백업 전 → ack 불가
      s.advanceInbox(3); assert.equal(s.advanceInbox(2).last_seq, 3, '커서는 뒤로 가지 않는다'); assert.ok(s.inboxSeen(3) && !s.inboxSeen(4));
      assert.throws(() => s.markAcked(3), e => e.code === 'backup_required');
      assert.throws(() => s.markAcked(4), e => e.code === 'ack_ahead');
      // A-4: 가짜 backups 행으로 우회 불가 — 파일이 없거나 머리의 dbHash 가 다르면 backup_required
      s._recordBackup({ at: '2026-01-01T00:00:00.000Z', path: path.join(dir, 'ghost.tcbackup'), ackSeq: 3, dbHash: 'f'.repeat(64) });
      assert.throws(() => s.markAcked(3), e => e.code === 'backup_required', '파일 없는 행');
      await writeFile(path.join(dir, 'fake.tcbackup'), JSON.stringify({ v: 2, institution: 'yh', dbHash: 'a'.repeat(64), ciphertext: '' }));
      s._recordBackup({ at: '2026-01-01T00:00:01.000Z', path: path.join(dir, 'fake.tcbackup'), ackSeq: 3, dbHash: 'b'.repeat(64) });
      assert.throws(() => s.markAcked(3), e => e.code === 'backup_required', '해시 다른 행');
      assert.equal(typeof s.recordBackup, 'undefined', 'recordBackup 은 공개 API 가 아니다'); assert.equal(typeof s.run, 'undefined');
      mgr.schedule(); mgr.schedule(); assert.equal(mgr.pending, true);
      await new Promise(r => setTimeout(r, 120));
      const files = (await readdir(backupDirectory)).filter(f => f.endsWith('.tcbackup'));
      assert.equal(files.length, 1, '여러 번 예약해도 한 번'); assert.equal(mgr.state.error, null); assert.ok(mgr.state.at);
      const raw = await readFile(path.join(backupDirectory, files[0]), 'utf8');
      assert.ok(!raw.includes('PRIVATE_NAME') && !raw.includes('01012345678') && !raw.includes('MNO-PLAINTEXT-MARK-9f2c'), '백업은 암호문');
      const archive = JSON.parse(raw); assert.equal(archive.v, 2); assert.equal(archive.ackSeq, 3);
      const latest = s.latestBackup(); assert.equal(latest.ack_seq, 3); assert.equal(latest.db_hash.length, 64);
      const ack = s.markAcked(3); assert.equal(ack.backupAt, latest.at); assert.equal(ack.dbHash, latest.db_hash);
      assert.deepEqual(s.inboxCursor(), { last_seq: 3, acked_seq: 3 }); assert.equal(s.getMeta('last_ack_seq'), '3');
      // 백업 뒤에 들어온 seq 4 는 새 백업 전엔 ack 불가
      s.advanceInbox(4); assert.throws(() => s.markAcked(4), e => e.code === 'backup_required');
      const second = await mgr.backupNow(); assert.equal(second.ackSeq, 4); assert.equal(s.markAcked(4).ackedSeq, 4);
      assert.equal(s.markAcked(2).ackedSeq, 4, '낮은 upTo 는 acked 를 내리지 않는다');
      // 복원
      const dest = path.join(dir, 'restored', 'institution.sqlite');
      await assert.rejects(restoreBackup(second.path, { institution: 'yh', backupKey: randomKey() }, dest), e => e.code === 'decrypt_failed');
      await assert.rejects(restoreBackup(second.path, { institution: 'demo', backupKey }, dest), e => e.code === 'institution_mismatch');
      await assert.rejects(stat(dest), /ENOENT/, '실패한 복원은 파일을 남기지 않는다');
      // A-10: 본문 해시 변조 → corrupt, 파일 없음
      const tampered = JSON.parse(await readFile(second.path, 'utf8')); tampered.dbHash = '0'.repeat(64);
      await writeFile(path.join(dir, 'tampered.tcbackup'), JSON.stringify(tampered));
      await assert.rejects(restoreBackup(path.join(dir, 'tampered.tcbackup'), { institution: 'yh', backupKey }, dest), e => e.code === 'corrupt');
      await assert.rejects(stat(dest), /ENOENT/);
      const info = await restoreBackup(second.path, { institution: 'yh', backupKey }, dest);
      assert.equal(info.lastSeq, 4); assert.equal(info.ackedSeq, 3, '스냅숏 시점 상태'); assert.equal(info.lastAckSeq, 3);
      await assert.rejects(restoreBackup(second.path, { institution: 'yh', backupKey }, dest), e => e.code === 'exists');
      await assert.rejects(restoreBackup(second.path, { institution: 'yh', backupKey }, file), e => e.code === 'exists', '운영 DB 를 덮지 않는다');
      const r = openStore(dest, 'yh');
      try { assert.equal(r.getMember('MNO-PLAINTEXT-MARK-9f2c').name, 'PRIVATE_NAME_표식'); assert.equal(r.getMeta('last_ack_seq'), '3'); assert.equal(r.counts().classes, 2); assert.equal(r.integrity().integrity, 'ok'); } finally { r.close(); }
      // 원본은 그대로
      assert.deepEqual(s.inboxCursor(), { last_seq: 4, acked_seq: 4 });
      const bad = createBackupManager(s, { backupDirectory: path.join(dir, 'nope.txt', 'x'), backupKey, debounceMs: 5 });
      await require_fail(bad); assert.ok(bad.state.error);
      await bad.close();
    } finally { await mgr.close(); s.close(); }
    // 닫힌 뒤 이 프로세스의 스냅숏 임시 폴더가 남지 않는다(다른 세션의 동시 실행과 섞이지 않게 PID 접두어만 본다)
    assert.equal((await readdir(os.tmpdir())).filter(f => f.startsWith(`tc-pc-backup-${process.pid}-`)).length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
  async function require_fail(m) { await import('node:fs/promises').then(f => f.writeFile(path.join(dir, 'nope.txt'), 'x')); await assert.rejects(m.backupNow()); }
});

test('A-1 트랜잭션: COMMIT 자체가 실패(지연 FK)해도 depth 가 오염되지 않고 전부 원복', () => {
  const s = openStore(':memory:', 'yh');
  try {
    seed(s);
    assert.throws(() => s.transaction(st => {
      st.db.exec('PRAGMA defer_foreign_keys=ON');
      st.upsertClass({ id: 'c3', name: '새 수업' });
      st._run("INSERT INTO enrollments(class_id,member_no,status) VALUES ('c9','0001','active')"); // 지연 FK 위반 → COMMIT 에서 터진다
    }), /FOREIGN KEY|foreign key/i);
    assert.equal(s.depth, 0, 'depth 는 0 으로 돌아온다'); assert.equal(s.getClass('c3'), null, 'COMMIT 실패분은 남지 않는다');
    // 이후 바깥 트랜잭션이 안쪽 실패를 삼켜도 안쪽만 빠지고 바깥은 정상 커밋
    const out = s.transaction(st => {
      st.upsertClass({ id: 'c3', name: '바깥' });
      try { st.transaction(inner => { inner.upsertClass({ id: 'c4', name: '안쪽' }); throw new Error('inner'); }); } catch { /* 삼킴 */ }
      assert.equal(st.depth, 1);
      return st.transaction(inner => inner.getClass('c3')?.name);
    });
    assert.equal(out, '바깥'); assert.ok(s.getClass('c3')); assert.equal(s.getClass('c4'), null); assert.equal(s.depth, 0);
    // BEGIN 이 실패하는 경우(바깥에서 직접 연 트랜잭션)도 depth 불변
    s.db.exec('BEGIN'); assert.throws(() => s.transaction(() => {}), /within a transaction/i); s.db.exec('ROLLBACK'); assert.equal(s.depth, 0);
    assert.equal(s.transaction(() => 1), 1);
  } finally { s.close(); }
});

test('A-9 복원 후검사 실패(스키마 판·기관)는 파일을 남기지 않는다', async () => {
  const dir = await tmp();
  try {
    const backupKey = randomKey(), backupDirectory = path.join(dir, 'b');
    const s = openStore(path.join(dir, 'db', 'i.sqlite'), 'yh');
    try {
      seed(s);
      s.db.exec('PRAGMA user_version=9'); // 스냅숏에 잘못된 판을 심는다
      const bad = await writeBackup(s, { backupDirectory, backupKey });
      const dest = path.join(dir, 'r', 'i.sqlite');
      await assert.rejects(restoreBackup(bad.path, { institution: 'yh', backupKey }, dest), e => e.code === 'schema_mismatch');
      await assert.rejects(stat(dest), /ENOENT/, '후검사 실패 시 파일 삭제');
      s.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      s._run("UPDATE meta SET value='other' WHERE key='institution'");
      const bad2 = await writeBackup(s, { backupDirectory, backupKey });
      s._run("UPDATE meta SET value='yh' WHERE key='institution'");
      // 봉투(AAD)는 yh 로 봉해졌으니 열리지만 안의 meta 가 다르다
      await assert.rejects(restoreBackup(bad2.path, { institution: 'yh', backupKey }, dest), e => e.code === 'institution_mismatch');
      await assert.rejects(stat(dest), /ENOENT/);
      const good = await writeBackup(s, { backupDirectory, backupKey });
      assert.equal((await restoreBackup(good.path, { institution: 'yh', backupKey }, dest)).destination, dest);
    } finally { s.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('백업 키 설정: BOM 붙은 파일도 읽고, 키가 있는데 모양이 틀리면 새 키로 바꾸지 않고 멈춘다(옛 백업 보호)', async () => {
  const dir = await tmp();
  try {
    const f = path.join(dir, 'settings.json');
    const key = randomKey();
    await writeFile(f, '﻿' + JSON.stringify({ institution: 'yh', backupKey: key }));
    assert.equal(await loadOrCreateBackupKey(f), key, 'BOM 을 걷고 기존 키');
    const bad = key.slice(0, 20);
    await writeFile(f, JSON.stringify({ institution: 'yh', backupKey: bad }));
    await assert.rejects(loadOrCreateBackupKey(f), e => e instanceof StoreError && e.code === 'invalid' && /backupKey/.test(e.message));
    assert.equal(JSON.parse(await readFile(f, 'utf8')).backupKey, bad, '파일을 바꾸지 않는다');
    await writeFile(f, JSON.stringify({ institution: 'yh', backupKey: '' }));
    const fresh = await loadOrCreateBackupKey(f);
    assert.equal(Buffer.from(fresh, 'base64').length, 32, '비어 있으면 새로 만든다');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
