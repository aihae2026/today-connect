// 받은편지함 사건 반영(applyEvent) — 멱등·C1~C9·삭제 대기·조회 대행 답. 서버 없이 저장소만.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/pc/store/index.mjs';
import { applyEvent, applyEvents, decidePendingDelete, answerInterventionQuery, hashRows, hashParts, resolveConflictWithWeb } from '../src/pc/sync/index.mjs';

const TODAY = '2026-10-13', NOW = () => '2026-10-13T03:00:00.000Z';
const ctx = () => ({ now: NOW, today: () => TODAY, queries: [], after: [] });
function seeded() {
  const s = openStore(':memory:', 'yh');
  s.upsertClass({ id: 'c1', name: '수업A', day: '화', place: '교육실', cap: 10 }, { source: 'bootstrap', serverRev: 1 });
  s.upsertMember({ memberNo: '0001', name: '가상회원', phone: '01000000000' }, { source: 'bootstrap' });
  s.upsertMember({ memberNo: '0002', name: '가상둘' }, { source: 'bootstrap' });
  s.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'active' }, { source: 'bootstrap' });
  s.upsertEnrollment({ classId: 'c1', memberNo: '0002', status: 'active' }, { source: 'bootstrap' });
  return s;
}
let seq = 0;
const ev = (kind, key, payload, extra = {}) => ({ seq: ++seq, opId: `op-${kind}-${key}-${seq}`, kind, key, payload, origin: 'web', createdAt: NOW(), ...extra });

test('멱등: 같은 사건 재수신은 replay, 같은 seq 는 건너뜀, 순서 뒤바뀜·중복에서 누락 0 중복 0', () => {
  const s = seeded();
  try {
    const e1 = ev('attendance.set', 'c1|0001|2026-10-13', { roundNo: 1, status: '출석', recordedAt: NOW(), recordedBy: 'web', rowVersion: 1 });
    const r1 = applyEvent(s, e1, ctx());
    assert.equal(r1.replayed, false); assert.equal(s.getAttendance('c1', '0001', '2026-10-13').status, '출석');
    assert.equal(s.inboxCursor().last_seq, e1.seq);
    // PC 가 그 뒤 결석으로 고침 → 같은 사건을 다시 받아도(복원 뒤 재수신 등) 값을 덮지 않는다
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', status: '결석' }, { source: 'pc' });
    assert.equal(applyEvent(s, e1, ctx()).skipped, 'seen', '같은 seq 는 손대지 않는다');
    // 순서 뒤바뀜·중복: 5,3,4,4 → 모두 한 번씩만
    const base = s.inboxCursor().last_seq;
    const a = ev('attendance.set', 'c1|0002|2026-10-13', { status: '출석' }), b = ev('attendance.set', 'c1|0002|2026-10-12', { status: '결석' }), c = ev('attendance.set', 'c1|0002|2026-10-11', { status: '공결' });
    const r = applyEvents(s, [c, a, b, b], ctx());
    assert.equal(r.applied, 3); assert.equal(r.skipped + r.replayed, 1); assert.equal(r.error, null);
    assert.equal(s.inboxCursor().last_seq, Math.max(a.seq, b.seq, c.seq)); assert.ok(s.inboxCursor().last_seq > base);
    assert.equal(s.counts().attendance, 4);
    // 같은 opId 다른 내용(서버 이상) — 첫 판 유지, 원문은 audit 에, 커서는 전진
    const dup = { ...a, seq: 999, payload: { status: '결석' } };
    const rd = applyEvent(s, dup, ctx()); assert.equal(rd.opIdConflict, true);
    assert.equal(s.getAttendance('c1', '0002', '2026-10-13').status, '출석');
    assert.ok(s.recentAudit().some(x => x.op === 'inbox.opid-conflict'));
    assert.equal(s.inboxCursor().last_seq, 999);
    assert.equal(applyEvent(s, { ...e1, seq: 1000 }, ctx()).replayed, true, '같은 opId 다른 seq(복원 뒤 재수신)는 replay');
    assert.equal(s.getAttendance('c1', '0001', '2026-10-13').status, '결석', 'replay 는 값을 덮지 않는다');
  } finally { s.close(); }
});

test('부분 실패: 중간 사건이 실패하면 그 앞까지만 반영·커서 전진, 뒤는 손대지 않는다', () => {
  const s = seeded();
  try {
    const ok1 = ev('attendance.set', 'c1|0001|2026-10-13', { status: '출석' });
    const bad = ev('attendance.set', 'c1|0001|10/13', { status: '출석' }); // 날짜 형식 오류 → invalid
    const ok2 = ev('attendance.set', 'c1|0002|2026-10-13', { status: '출석' });
    const r = applyEvents(s, [ok1, bad, ok2], ctx());
    assert.equal(r.applied, 1); assert.ok(r.error); assert.equal(r.failedAt, bad.seq);
    assert.equal(s.inboxCursor().last_seq, ok1.seq, '커서는 실패 사건 앞');
    assert.equal(s.getAttendance('c1', '0002', '2026-10-13'), null, '뒤 사건은 반영 안 됨');
    assert.equal(s.hasOperation(bad.opId), false, '실패한 작업은 기록되지 않는다(재수신 시 다시 시도)');
  } finally { s.close(); }
});

test('C1·C2: PC 미전송 변경이 바꾼 칸만 PC 우선, 다른 칸의 웹 값은 산다', () => {
  const s = seeded();
  try {
    const key = 'c1|0001|2026-10-13';
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', status: '출석', roundNo: 1, recordedBy: 'web' }, { source: 'web', serverRev: 1 });
    // PC 화면에서 status 만 결석으로 (미전송)
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', status: '결석', roundNo: 1, recordedBy: 'web' }, { source: 'pc' });
    s.enqueueOutbox({ opId: 'pc-1', kind: 'attendance.set', key, payload: { status: '결석' } });
    // 웹은 같은 행에서 status=공결(같은 칸, C1) + roundNo=2(다른 칸, C2)
    const r = applyEvent(s, ev('attendance.set', key, { status: '공결', roundNo: 2, recordedBy: 'staff', rowVersion: 2 }), ctx());
    const row = s.getAttendance('c1', '0001', '2026-10-13');
    assert.equal(row.status, '결석', 'C1: PC 값 유지'); assert.equal(row.round_no, 2, 'C2: 웹이 바꾼 다른 칸은 산다'); assert.equal(row.recorded_by, 'staff');
    assert.equal(row.server_rev, 2);
    const cf = s.listConflicts(); assert.equal(cf.length, 1); assert.equal(cf[0].field, 'status'); assert.equal(cf[0].web_value, '공결'); assert.equal(cf[0].chosen, 'pc');
    assert.deepEqual(r.result.conflicts, ['status']);
    // 같은 값이면 충돌이 아니다
    applyEvent(s, ev('attendance.set', key, { status: '결석' }), ctx()); assert.equal(s.listConflicts().length, 1);
    // 미전송이 없으면 그대로 웹 값
    s.markPushed('pc-1', { status: 'applied' });
    applyEvent(s, ev('attendance.set', key, { status: '출석' }), ctx()); assert.equal(s.getAttendance('c1', '0001', '2026-10-13').status, '출석');
    // 수업도 칸 단위
    s.upsertClass({ id: 'c1', place: 'PC장소' }, { source: 'pc' }); s.enqueueOutbox({ opId: 'pc-2', kind: 'class.upsert', key: 'c1', payload: { place: 'PC장소' } });
    applyEvent(s, ev('class.upsert', 'c1', { place: '웹장소', cap: 20, rowVersion: 5 }), ctx());
    const c = s.getClass('c1'); assert.equal(c.place, 'PC장소'); assert.equal(c.cap, 20); assert.equal(c.name, '수업A', '주지 않은 칸 유지'); assert.equal(c.server_rev, 5);
    // 명단: PC 가 바꾼 이름은 지킨다, 상태는 웹대로
    s.upsertMember({ memberNo: '0001', name: 'PC이름' }, { source: 'pc' }); s.enqueueOutbox({ opId: 'pc-3', kind: 'roster.upsert', key: 'c1|0001', payload: { name: 'PC이름' } });
    applyEvent(s, ev('roster.upsert', 'c1|0001', { name: '웹이름', status: 'waiting' }), ctx());
    assert.equal(s.getMember('0001').name, 'PC이름'); assert.equal(s.getEnrollment('c1', '0001').status, 'waiting');
    assert.ok(s.listConflicts().some(x => x.field === 'name' && x.web_value === '웹이름'));
    // 복호 실패 이름은 멀쩡한 이름을 덮지 않는다; 새 회원은 만들어진다
    applyEvent(s, ev('roster.upsert', 'c1|0002', { name: '', nameBroken: true, status: 'active' }), ctx()); assert.equal(s.getMember('0002').name, '가상둘');
    applyEvent(s, ev('roster.upsert', 'c1|0009', { name: '새회원', status: 'active' }), ctx()); assert.equal(s.getMember('0009').name, '새회원'); assert.equal(s.getEnrollment('c1', '0009').status, 'active');
  } finally { s.close(); }
});

test('C4·C5·삭제 대기: PC 삭제↔웹 수정은 사람에게, 웹 삭제↔PC 미전송 수정은 PC 우선, 지난 날짜 삭제는 대기', () => {
  const s = seeded();
  try {
    const today = 'c1|0001|2026-10-13', past = 'c1|0001|2026-10-06';
    for (const d of ['2026-10-13', '2026-10-06']) s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: d, status: '출석' }, { source: 'web' });
    // C5: PC 가 오늘 행을 고쳤는데(미전송) 웹이 지움 → 묘비 없음 + 충돌 기록(push 가 되살린다)
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-13', status: '결석' }, { source: 'pc' }); s.enqueueOutbox({ opId: 'pc-1', kind: 'attendance.set', key: today, payload: { status: '결석' } });
    const r5 = applyEvent(s, ev('attendance.clear', today, { clearedAt: NOW(), clearedBy: 'web' }), ctx());
    assert.equal(r5.result.skipped, 'C5'); assert.equal(s.getAttendance('c1', '0001', '2026-10-13').deleted_at, null);
    s.markPushed('pc-1', {});
    // 오늘 삭제(미전송 없음) → 묘비
    applyEvent(s, ev('attendance.clear', today, { clearedAt: NOW(), clearedBy: 'web' }), ctx());
    assert.equal(s.getAttendance('c1', '0001', '2026-10-13').deleted_at, NOW());
    // C4: PC 가 지운 행(미전송 clear)을 웹이 고침 → 반영 안 함, 사람에게
    s.enqueueOutbox({ opId: 'pc-2', kind: 'attendance.clear', key: today, payload: {} });
    const r4 = applyEvent(s, ev('attendance.set', today, { status: '공결' }), ctx());
    assert.equal(r4.result.skipped, 'C4'); assert.equal(s.getAttendance('c1', '0001', '2026-10-13').status, '결석');
    assert.ok(s.listConflicts().some(x => x.field === 'row' && x.chosen === null));
    // 지난 날짜 삭제 → 삭제 대기, 행은 그대로
    const e = ev('attendance.clear', past, { clearedAt: NOW(), clearedBy: 'web' });
    assert.equal(applyEvent(s, e, ctx()).result.pendingDelete, true);
    assert.equal(s.getAttendance('c1', '0001', '2026-10-06').deleted_at, null);
    assert.equal(s.listPendingDeletes()[0].from_seq, e.seq);
    // [유지] → 되살림 op 이 outbox 에
    decidePendingDelete(s, past, 'keep', { now: NOW });
    assert.equal(s.listPendingDeletes().length, 0); const keep = s.pendingOutboxFor(past); assert.equal(keep.length, 1); assert.equal(keep[0].kind, 'pending.keep'); assert.equal(keep[0].payload.status, '출석');
    // [삭제] → 묘비
    s.markPushed(keep[0].op_id, {}); s.notePendingDelete({ key: past, kind: 'attendance.clear' });
    decidePendingDelete(s, past, 'delete', { now: NOW }); assert.equal(s.getAttendance('c1', '0001', '2026-10-06').deleted_at, NOW());
    // 없는 행 삭제는 무해
    assert.equal(applyEvent(s, ev('attendance.clear', 'c1|0002|2026-10-13', {}), ctx()).result.skipped, 'absent');
    // roster.remove 대 PC 미전송 상태 변경 → PC 우선
    s.enqueueOutbox({ opId: 'pc-3', kind: 'roster.upsert', key: 'c1|0002', payload: { status: 'waiting' } });
    assert.equal(applyEvent(s, ev('roster.remove', 'c1|0002', { removedAt: NOW() }), ctx()).result.skipped, 'C5');
    s.markPushed('pc-3', {});
    applyEvent(s, ev('roster.remove', 'c1|0002', { removedAt: NOW() }), ctx()); assert.equal(s.getEnrollment('c1', '0002').status, 'inactive');
  } finally { s.close(); }
});

test('나머지 종류: 수업 종료 접수·취소, 개입 기록/삭제, 대처, 설정, member.assigned, conflict.notice, 조회 대행, 모르는 종류', () => {
  const s = seeded();
  try {
    const c = ctx();
    applyEvent(s, ev('class.end', 'c1', { requestedAt: NOW(), requestedBy: 'admin', counts: { attendance: 0, enrollments: 2, notices: 0 }, hash: 'h' }), c);
    assert.equal(s.getHandover('c1').status, 'pending'); assert.equal(s.getClass('c1').status, 'active', '종료는 이관 뒤에');
    applyEvent(s, ev('class.end.cancel', 'c1', { cancelledAt: NOW() }), c);
    assert.equal(s.getHandover('c1').status, 'acked'); assert.equal(s.getHandover('c1').counts.cancelled, true);
    applyEvent(s, ev('intervention.record', 'iv-1', { classId: 'c1', memberNo: '0001', sessionDate: TODAY, action: '유선연락', reasons: ['건강'], recordedBy: '담당', recordedAt: NOW() }), c);
    assert.equal(s.getIntervention('iv-1').action, '유선연락'); assert.equal(s.getIntervention('iv-1').source, 'web');
    assert.deepEqual(answerInterventionQuery(s, { date: TODAY }).items.map(i => [i.id, i.memberNo, i.action]), [['iv-1', '0001', '유선연락']]);
    assert.equal(Object.keys(answerInterventionQuery(s, { memberNo: '0001' }).items[0]).includes('name'), false, '답에 이름 없음');
    applyEvent(s, ev('intervention.delete', 'iv-1', { deletedAt: NOW(), deletedBy: 'web' }), c);
    assert.ok(s.getIntervention('iv-1').deleted_at); assert.equal(answerInterventionQuery(s, { date: TODAY }).items.length, 0);
    assert.equal(applyEvent(s, ev('intervention.delete', 'iv-없음', {}), c).result.skipped, 'absent');
    applyEvent(s, ev('action.record', 'ac-1', { memberNo: '0001', action: '유선연락', recordedBy: 'web', recordedAt: NOW(), resultMonth: '2026-09' }), c);
    assert.equal(s.listAnalysisActions({ memberNo: '0001' }).length, 1);
    applyEvent(s, ev('terms.put', 'terms', { terms: [{ id: 't1', name: '2학기', startDate: '2026-09-01', endDate: '2026-12-20' }], classTerms: [], breaks: [] }), c);
    assert.equal(s.termWindow({ today: TODAY }).termId, 't1');
    applyEvent(s, ev('schedule.put', '0001', { startDate: '2026-10-01', endDate: '2026-10-31' }), c); assert.equal(s.getAnalysisContext('schedule:0001').endDate, '2026-10-31');
    applyEvent(s, ev('analysis.request', '2026-09', { requestedBy: 'web', periodDays: 168 }), c); assert.equal(c.after[0].month, '2026-09');
    s.upsertMember({ memberNo: 'tmp-x', name: '임시' }, { source: 'pc' }); s.upsertEnrollment({ classId: 'c1', memberNo: 'tmp-x', status: 'active' }, { source: 'pc' });
    applyEvent(s, ev('member.assigned', 'tmp-x', { memberNo: '0003' }), c); assert.equal(s.getEnrollment('c1', '0003').status, 'active');
    assert.equal(applyEvent(s, ev('member.assigned', 'tmp-x', { memberNo: '0003' }), c).result.skipped, 'already');
    applyEvent(s, ev('conflict.notice', 'c1|0001|2026-10-13', { field: 'status', webValue: '출석', pcValue: '결석', at: NOW() }), c); assert.ok(s.listConflicts().some(x => x.field === 'status'));
    applyEvent(s, ev('query.interventions', 'q-1', { queryId: 'q-1', params: { date: TODAY } }), c); assert.equal(c.queries[0].id, 'q-1');
    const unknown = ev('future.kind', 'k', { x: 1 });
    applyEvent(s, unknown, c); assert.equal(s.inboxCursor().last_seq, unknown.seq); assert.ok(s.recentAudit().some(a => a.op === 'inbox.unknown' && a.detail.payload.x === 1), '모르는 종류는 원문을 보존');
    // 해시: 서버 식(JSON 줄 이어붙임) — 행 순서가 다르면 다르다(정렬은 재구성 함수가 맡는다)
    assert.notEqual(hashRows([{ a: 1 }, { a: 2 }]), hashRows([{ a: 2 }, { a: 1 }]));
    assert.equal(hashParts([{ a: 1 }], []), hashRows([{ a: 1 }]) === hashParts([{ a: 1 }], []) ? hashParts([{ a: 1 }], []) : hashParts([{ a: 1 }], []));
    assert.notEqual(hashParts([{ a: 1 }], []), hashRows([{ a: 1 }]), '빈 부분도 "\\n" 하나를 더한다');
  } finally { s.close(); }
});

test('resolveConflictWithWeb: 출결·이름·등록 상태·수업 칸 — 웹 값을 PC 변경(dirty)으로 원본에 적용 + outbox + chosen=web, 행 단위는 거절', () => {
  const s = seeded();
  try {
    // 출결(C1): PC 미전송 결석 vs 웹 출석 → PC 유지 + 충돌
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-12', status: '결석', roundNo: 3 }, { source: 'pc' });
    s.enqueueOutbox({ opId: 'pc-1', kind: 'attendance.set', key: 'c1|0001|2026-10-12', payload: { status: '결석' } });
    applyEvent(s, ev('attendance.set', 'c1|0001|2026-10-12', { status: '출석' }), ctx());
    const ca = s.listConflicts().find(c => c.key === 'c1|0001|2026-10-12' && c.field === 'status');
    assert.equal(s.getAttendance('c1', '0001', '2026-10-12').status, '결석');
    s.markPushed('pc-1', { status: 'applied' });
    const ra = resolveConflictWithWeb(s, ca.id, { now: NOW });
    assert.equal(ra.applied, 'attendance'); assert.equal(ra.outbox, 1);
    const att = s.getAttendance('c1', '0001', '2026-10-12');
    assert.equal(att.status, '출석'); assert.equal(att.dirty, 1, 'PC 변경으로(source pc)');
    const oa = s.pendingOutboxFor('c1|0001|2026-10-12');
    assert.equal(oa.length, 1); assert.equal(oa[0].kind, 'attendance.set'); assert.deepEqual([oa[0].payload.status, oa[0].payload.roundNo], ['출석', 3], '서버 push 는 roundNo 가 필요하다');
    assert.equal(s.getConflict(ca.id).chosen, 'web');
    assert.equal(resolveConflictWithWeb(s, ca.id).already, true, '두 번 눌러도 한 번만'); assert.equal(s.pendingOutboxFor('c1|0001|2026-10-12').length, 1);
    // 이름: PC 미전송 이름 변경 vs 웹 이름
    s.upsertMember({ memberNo: '0002', name: 'PC이름' }, { source: 'pc' });
    s.enqueueOutbox({ opId: 'pc-2', kind: 'roster.upsert', key: 'c1|0002', payload: { name: 'PC이름', status: 'active' } });
    applyEvent(s, ev('roster.upsert', 'c1|0002', { name: '웹이름', status: 'active' }), ctx());
    const cn = s.listConflicts().find(c => c.key === '0002' && c.field === 'name');
    s.markPushed('pc-2', { status: 'applied' });
    assert.equal(resolveConflictWithWeb(s, cn.id).applied, 'member');
    assert.equal(s.getMember('0002').name, '웹이름');
    assert.deepEqual(s.pendingOutboxFor('c1|0002').map(o => [o.kind, o.payload.name, o.payload.status]), [['roster.upsert', '웹이름', 'active']]);
    // 등록 상태: PC 미전송 inactive vs 웹 active
    s.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'inactive' }, { source: 'pc' });
    s.enqueueOutbox({ opId: 'pc-3', kind: 'roster.upsert', key: 'c1|0001', payload: { status: 'inactive' } });
    applyEvent(s, ev('roster.upsert', 'c1|0001', { name: '가상회원', status: 'active' }), ctx());
    const ce = s.listConflicts().find(c => c.key === 'c1|0001' && c.field === 'status');
    s.markPushed('pc-3', { status: 'applied' });
    assert.equal(resolveConflictWithWeb(s, ce.id).applied, 'enrollment');
    assert.equal(s.getEnrollment('c1', '0001').status, 'active');
    assert.deepEqual(s.pendingOutboxFor('c1|0001').map(o => [o.kind, o.payload.status, o.payload.name]), [['roster.upsert', 'active', '가상회원']]);
    // 수업 칸: PC 미전송 장소 vs 웹 장소
    s.upsertClass({ id: 'c1', place: 'PC장소' }, { source: 'pc' });
    s.enqueueOutbox({ opId: 'pc-4', kind: 'class.upsert', key: 'c1', payload: { place: 'PC장소' } });
    applyEvent(s, ev('class.upsert', 'c1', { place: '웹장소' }), ctx());
    const cc = s.listConflicts().find(c => c.key === 'c1' && c.field === 'place');
    s.markPushed('pc-4', { status: 'applied' });
    assert.equal(resolveConflictWithWeb(s, cc.id).applied, 'class');
    assert.equal(s.getClass('c1').place, '웹장소'); assert.equal(s.getClass('c1').dirty, 1);
    const oc = s.pendingOutboxFor('c1'); assert.equal(oc.length, 1); assert.equal(oc[0].kind, 'class.upsert'); assert.equal(oc[0].payload.place, '웹장소'); assert.equal(oc[0].payload.name, '수업A', '수업 전체 칸을 싣는다');
    // 행 단위·없는 항목은 거절(아무것도 바꾸지 않는다)
    const rowId = s.recordConflict({ key: 'c1|0002|2026-10-11', field: 'row', pcValue: 'deleted', webValue: { status: '출석' } });
    const before = s.pendingOutbox(500).length;
    const rid = s.listConflicts().find(c => c.field === 'row').id;
    assert.throws(() => resolveConflictWithWeb(s, rid), e => e.code === 'unsupported'); assert.equal(s.getConflict(rid).chosen, null); assert.equal(s.pendingOutbox(500).length, before);
    assert.throws(() => resolveConflictWithWeb(s, 99999), e => e.code === 'missing');
    void rowId;
  } finally { s.close(); }
});

test('resolveConflictWithWeb: 충돌 뒤 PC 가 그 칸을 다시 고쳤으면 409 CONFLICT_STALE(덮지 않음) · 수업 이름 충돌은 수업으로 처리', () => {
  const s = seeded();
  try {
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-12', status: '결석', roundNo: 3 }, { source: 'pc' });
    s.recordConflict({ key: 'c1|0001|2026-10-12', field: 'status', pcValue: '결석', webValue: '공결', chosen: 'pc' });
    const id = s.listConflicts()[0].id;
    s.setAttendance({ classId: 'c1', memberNo: '0001', sessionDate: '2026-10-12', status: '출석' }, { source: 'excel' });   // 충돌 뒤 PC 새 수정
    const before = s.pendingOutbox(500).length;
    assert.throws(() => resolveConflictWithWeb(s, id), e => e.code === 'CONFLICT_STALE' && /다시 바뀌었습니다/.test(e.message));
    assert.equal(s.getAttendance('c1', '0001', '2026-10-12').status, '출석', 'PC 새 수정 유지'); assert.equal(s.getConflict(id).chosen, 'pc'); assert.equal(s.pendingOutbox(500).length, before);
    // 수업 이름 충돌(키 = 수업 ID, 칸 name)
    s.upsertClass({ id: 'c1', name: 'PC수업명' }, { source: 'pc' });
    s.recordConflict({ key: 'c1', field: 'name', pcValue: 'PC수업명', webValue: '웹수업명', chosen: 'pc' });
    const cid = s.listConflicts().find(c => c.key === 'c1' && c.field === 'name').id;
    const r = resolveConflictWithWeb(s, cid);
    assert.equal(r.applied, 'class'); assert.equal(s.getClass('c1').name, '웹수업명');
    assert.deepEqual(s.pendingOutboxFor('c1').map(o => [o.kind, o.payload.name]), [['class.upsert', '웹수업명']]);
  } finally { s.close(); }
});
