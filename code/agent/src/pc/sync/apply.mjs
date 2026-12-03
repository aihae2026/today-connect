// 받은편지함 사건 → PC 원본 반영 (설계안 §2-3·§2-5 C1~C9·§2-6·§2-8·§6-3, 부록 C-1).
//  - 저장소(pc/store)는 원시 연산만 준다. 어떤 칸을 누가 이기는지(C1~C9)는 여기서 정한다.
//  - 멱등: 사건마다 store.operation(opId, {request:{opId,kind,key,payload}}) — 같은 사건을 다시 받으면 replay 로 잡혀 값을 덮지 않는다.
//    seq 가 이미 반영된 것(inboxSeen)이면 아예 손대지 않는다.
//  - 한 사건 = 한 트랜잭션(반영 + 커서 전진). 실패하면 커서가 그 앞에 멈춘다 — 부분 실패에 커서 전진 없음.
//  - 모르는 종류는 버리지 않고 audit 에 원문을 남기고 넘어간다(서버가 새 종류를 먼저 배포한 경우).
import { createHash } from 'node:crypto';
import { kstToday, canonicalizeEvent } from '../store/index.mjs';

const nowIso = () => new Date().toISOString();
const splitKey = key => String(key).split('|');

// ── 해시 — 서버(pc-queries.js·retention.js)와 **같은 식**: sha256( rows.map(JSON.stringify).join("\n") [+ "\n" + 다음 부분] ).
//    행 모양(키 순서)·정렬은 서버 함수가 돌려주는 그대로를 PC SQLite 에서 다시 만든다. 서버 해시를 echo 하지 않는다 — 대조가 목적.
export const rowsText = rows => rows.map(r => JSON.stringify(r)).join('\n');
export const sha256Text = text => createHash('sha256').update(text, 'utf8').digest('hex');
/** 부분 여러 개를 "\n" 으로 이어 한 해시. 빈 부분은 빈 문자열. */
export const hashParts = (...parts) => sha256Text(parts.map(rowsText).join('\n'));
export const hashRows = rows => hashParts(rows);
const cmp = (...keys) => (a, b) => { for (const k of keys) { const x = a[k] ?? '', y = b[k] ?? ''; if (x < y) return -1; if (x > y) return 1; } return 0; };

/** 이관 행(classSnapshot 모양). enrollments {memberNo,name,status[,nameBroken]} memberNo 순 · attendance {memberNo,roundNo,sessionDate,status,recordedAt,recordedBy} memberNo,roundNo,(id≈sessionDate) 순 · notices {memberNo,sessionDate,submittedAt,method}. */
export const HANDOVER_ENROLLMENT_ROW = r => { const row = { memberNo: r.memberNo, name: r.name ?? null, status: r.status ?? null }; if (r.nameBroken) row.nameBroken = true; return row; };
export const ATTENDANCE_ROW = r => ({ memberNo: r.memberNo, roundNo: r.roundNo ?? null, sessionDate: r.sessionDate, status: r.status ?? null, recordedAt: r.recordedAt ?? null, recordedBy: r.recordedBy ?? null });
export const NOTICE_ROW = r => ({ memberNo: r.memberNo, sessionDate: r.sessionDate, submittedAt: r.submittedAt ?? null, method: r.method ?? null });
export const sortHandoverAttendance = rows => [...rows].sort(cmp('memberNo', 'roundNo', 'sessionDate'));
export const sortRetentionAttendance = rows => [...rows].sort(cmp('sessionDate', 'memberNo', 'roundNo'));
export const handoverHashOf = ({ enrollments, attendance, notices }) => hashParts(enrollments, attendance, notices);
export const retentionDatedHashOf = ({ attendance, notices }) => hashParts(attendance, notices);

/** 결석계 행(PC). pc-store 에 공개 조회가 없다 — `listAbsenceNotices({classId, from, to})` 가 생기면 그것을 쓰고, 그 전까지 내부 _all() 로 읽는다(읽기만). [pc-store 에 요청] */
function noticeRows(store, classId, { from = null, to = null } = {}) {
  let rows;
  if (typeof store.listAbsenceNotices === 'function') rows = store.listAbsenceNotices({ classId, from, to });
  else {
    const where = ['class_id=?'], args = [classId];
    if (from) { where.push('session_date>=?'); args.push(from); }
    if (to) { where.push('session_date<=?'); args.push(to); }
    rows = store._all(`SELECT member_no memberNo, session_date sessionDate, submitted_at submittedAt, method FROM absence_notices WHERE ${where.join(' AND ')}`, ...args);
  }
  return rows.map(NOTICE_ROW);
}
/** 이관 대조용 PC 원본 재구성: 서버 classSnapshot 과 같은 행·정렬. 출결은 묘비 제외(서버는 지운 행이 없다). @returns {{rows, counts, hash}} */
export function handoverDigest(store, classId) {
  const enrollments = store.rosterRows({ classId, statuses: ['active', 'inactive', 'waiting'], includeEnded: true })
    .map(r => HANDOVER_ENROLLMENT_ROW({ memberNo: r.memberNo, name: r.name, status: r.status, nameBroken: r.nameBroken })).sort(cmp('memberNo'));
  const attendance = sortHandoverAttendance(store.attendanceRows({ scope: 'all', classId, includeEnded: true }).map(r => ATTENDANCE_ROW({ ...r, status: r.status || null })));
  const notices = noticeRows(store, classId).sort(cmp('memberNo', 'sessionDate'));
  const rows = { enrollments, attendance, notices };
  return { rows, counts: { attendance: attendance.length, enrollments: enrollments.length, notices: notices.length }, hash: handoverHashOf(rows) };
}
/** 정리 날짜 묶음(classId|YYYY-MM) 의 PC 재구성(retention.js computeBuckets 'dated' 와 같은 행·정렬). */
export function retentionDatedDigest(store, classId, month) {
  const from = `${month}-01`, to = `${month}-31`;
  const attendance = sortRetentionAttendance(store.attendanceRows({ scope: { from, to }, classId, includeEnded: true }).map(r => ATTENDANCE_ROW({ ...r, status: r.status || null })));
  const notices = noticeRows(store, classId, { from, to }).sort(cmp('sessionDate', 'memberNo'));
  return { rows: { attendance, notices }, counts: { attendance: attendance.length, notices: notices.length }, hash: retentionDatedHashOf({ attendance, notices }) };
}

const ATT_COL = { status: 'status', roundNo: 'round_no', recordedBy: 'recorded_by' };
const CLASS_COL = { name: 'name', term: 'term', day: 'day', recurrence: 'recurrence', anchorDate: 'anchor_date', time: 'time', startTime: 'start_time', endTime: 'end_time', place: 'place', tch: 'tch', mgr: 'mgr', cap: 'cap' };
const BROKEN_NAME = '(이름 확인 필요)';

/** 미전송 PC 변경이 실제로 바꾼 칸 집합(C2 의 "PC 가 실제로 바꾼 칸만"). */
const changedByPc = (pending, fields) => new Set(pending.flatMap(p => Object.keys(p.payload || {}).filter(f => fields.includes(f))));

// ── 출결 ─────────────────────────────────────────────────────────────────
/** attendance.set — C1(같은 칸: PC 값 유지 + conflicts), C2(다른 칸: 둘 다), C4(PC 가 지운 행을 웹이 고침: 사람에게). */
export function applyAttendanceSet(store, key, payload, ctx = {}) {
  const at = ctx.now?.() || nowIso();
  const [classId, memberNo, sessionDate] = splitKey(key);
  const pending = store.pendingOutboxFor(key);
  if (pending.some(p => p.kind === 'attendance.clear')) {
    store.recordConflict({ key, field: 'row', pcValue: 'deleted', webValue: payload, chosen: null, at });
    return { skipped: 'C4' };
  }
  const prior = store.getAttendance(classId, memberNo, sessionDate);
  const pcChanged = changedByPc(pending, Object.keys(ATT_COL));
  const input = { classId, memberNo, sessionDate, status: prior?.status ?? null, roundNo: prior?.round_no ?? null, recordedBy: prior?.recorded_by ?? null };
  const conflicts = [];
  for (const f of Object.keys(ATT_COL)) {
    if (payload[f] === undefined) continue;
    if (pcChanged.has(f) && (prior?.[ATT_COL[f]] ?? null) !== (payload[f] ?? null)) conflicts.push(f);
    else input[f] = payload[f];
  }
  if (payload.recordedAt !== undefined && !conflicts.includes('status')) input.recordedAt = payload.recordedAt;
  for (const f of conflicts) store.recordConflict({ key, field: f, pcValue: prior?.[ATT_COL[f]] ?? null, webValue: payload[f], chosen: 'pc', at });
  const r = store.setAttendance(input, { source: 'web', serverRev: payload.rowVersion ?? undefined });
  return { changed: r.changed, conflicts };
}

/** attendance.clear — 오늘이면 묘비, 지난 날짜면 삭제 대기(사람), PC 미전송 수정이 있으면 C5(PC 우선, push 가 되살린다). */
export function applyAttendanceClear(store, key, payload, ctx = {}, seq = null) {
  const at = ctx.now?.() || nowIso();
  const [classId, memberNo, sessionDate] = splitKey(key);
  const prior = store.getAttendance(classId, memberNo, sessionDate);
  if (!prior) return { skipped: 'absent' };
  const pending = store.pendingOutboxFor(key);
  if (pending.some(p => p.kind !== 'attendance.clear')) {
    store.recordConflict({ key, field: 'row', pcValue: { status: prior.status, roundNo: prior.round_no }, webValue: 'deleted', chosen: 'pc', at });
    return { skipped: 'C5' };
  }
  const today = ctx.today?.() || kstToday();
  if (sessionDate === today) {
    const r = store.clearAttendance({ classId, memberNo, sessionDate }, { source: 'web', clearedAt: payload.clearedAt || at, clearedBy: payload.clearedBy ?? null });
    return { changed: r.changed };
  }
  store.notePendingDelete({ key, kind: 'attendance.clear', fromSeq: seq, seenAt: at });
  return { pendingDelete: true };
}

/** attendance.restore(C5 되살림 — 웹에 "PC 에서 되살린 기록" 표시가 서버에서 온 경우) */
export function applyAttendanceRestore(store, key) {
  const [classId, memberNo, sessionDate] = splitKey(key);
  if (!store.getAttendance(classId, memberNo, sessionDate)) return { skipped: 'absent' };
  return { changed: store.restoreAttendance({ classId, memberNo, sessionDate }, { source: 'web' }).changed };
}

// ── 명단 ─────────────────────────────────────────────────────────────────
/** roster.upsert — 이름은 PC 가 원본(§1): PC 미전송 이름 변경이 있으면 PC 유지. 복호 실패 이름은 멀쩡한 PC 이름을 덮지 않는다. */
export function applyRosterUpsert(store, key, payload, ctx = {}) {
  const at = ctx.now?.() || nowIso();
  const [classId, memberNo] = splitKey(key);
  const pendingRoster = store.pendingOutboxFor(key), pendingMember = store.pendingOutboxFor(memberNo);
  if (pendingRoster.some(p => p.kind === 'roster.remove')) {
    store.recordConflict({ key, field: 'row', pcValue: 'removed', webValue: payload, chosen: null, at });
    return { skipped: 'C4' };
  }
  const pcName = [...pendingMember, ...pendingRoster].some(p => p.payload?.name !== undefined);
  const pcStatus = pendingRoster.some(p => p.payload?.status !== undefined);
  const member = store.getMember(memberNo), conflicts = [];
  const webName = payload.name == null || payload.name === '' ? null : String(payload.name);
  if (member && pcName && webName != null && webName !== member.name) {
    conflicts.push('name');
    store.recordConflict({ key: memberNo, field: 'name', pcValue: member.name, webValue: webName, chosen: 'pc', at });
  } else if (member && payload.nameBroken) {
    /* 깨진 이름은 PC 의 멀쩡한 이름을 덮지 않는다 */
  } else if (webName != null || !member) {
    store.upsertMember({ memberNo, name: webName ?? BROKEN_NAME, nameBroken: !!payload.nameBroken || webName == null }, { source: 'web' });
  }
  const enrollment = store.getEnrollment(classId, memberNo);
  const status = payload.status ?? (enrollment ? enrollment.status : 'active');
  if (enrollment && pcStatus && enrollment.status !== status) {
    conflicts.push('status');
    store.recordConflict({ key, field: 'status', pcValue: enrollment.status, webValue: status, chosen: 'pc', at });
    return { conflicts };
  }
  const r = store.upsertEnrollment({ classId, memberNo, status }, { source: 'web', effective: payload.effective || at, actor: payload.by ?? null });
  return { changed: r.changed, conflicts };
}

export function applyRosterRemove(store, key, payload, ctx = {}) {
  const at = ctx.now?.() || nowIso();
  const [classId, memberNo] = splitKey(key);
  const pending = store.pendingOutboxFor(key);
  if (pending.some(p => p.kind !== 'roster.remove')) {
    store.recordConflict({ key, field: 'row', pcValue: store.getEnrollment(classId, memberNo)?.status ?? null, webValue: 'removed', chosen: 'pc', at });
    return { skipped: 'C5' };
  }
  return { changed: store.removeEnrollment(classId, memberNo, { source: 'web', effective: payload.removedAt || at }).changed };
}

/** member.assigned — 정식 번호 행이 이미 있으면(웹이 먼저 그 번호로 출결을 적은 경우) 'merge': 대상 행은 덮지 않고 겹치는 tmp 출결은 묘비. */
export function applyMemberAssigned(store, key, payload) {
  if (!store.getMember(key)) return store.getMember(payload.memberNo) ? { skipped: 'already' } : { skipped: 'absent' };
  return store.assignMemberNo(key, payload.memberNo, { onExisting: 'merge', actor: 'server' });
}

// ── 수업 ─────────────────────────────────────────────────────────────────
export function applyClassUpsert(store, key, payload, ctx = {}) {
  const at = ctx.now?.() || nowIso();
  const pending = store.pendingOutboxFor(key);
  if (pending.some(p => p.kind === 'class.end')) {
    store.recordConflict({ key, field: 'row', pcValue: 'ended', webValue: payload, chosen: null, at });
    return { skipped: 'C4' };
  }
  const prior = store.getClass(key), pcChanged = changedByPc(pending, Object.keys(CLASS_COL));
  const input = { id: key }, conflicts = [];
  for (const f of Object.keys(CLASS_COL)) {
    if (payload[f] === undefined) continue;
    if (prior && pcChanged.has(f) && (prior[CLASS_COL[f]] ?? null) !== (payload[f] ?? null)) {
      conflicts.push(f);
      store.recordConflict({ key, field: f, pcValue: prior[CLASS_COL[f]], webValue: payload[f], chosen: 'pc', at });
    } else input[f] = payload[f];
  }
  if (!prior && input.name == null) input.name = `(수업 ${key})`;
  const r = store.upsertClass(input, { source: 'web', serverRev: payload.rowVersion ?? undefined });
  return { changed: r.changed, conflicts };
}

/** class.end — 여기서는 "종료 요청 접수"만. 이관(받기·대조·종료·ack)은 handover.mjs 가 트랜잭션 밖에서 한다. */
export function applyClassEnd(store, key, payload, ctx = {}) {
  const prior = store.getHandover(key);
  if (prior && ['received', 'acked'].includes(prior.status)) return { skipped: prior.status };
  store.upsertHandover({ classId: key, status: 'pending', requestedAt: payload.requestedAt || ctx.now?.() || nowIso(), counts: payload.counts ?? null, hash: payload.hash ?? null });
  return { handover: 'pending' };
}

export function applyClassEndCancel(store, key, payload, ctx = {}) {
  const at = ctx.now?.() || nowIso();
  const cls = store.getClass(key);
  if (cls?.status === 'ended') store.reopenClass(key, { source: 'web' });
  const log = store.getHandover(key);
  // handover_log 에 'cancelled' 상태가 없다(부록 D) → acked 로 닫고 counts 에 cancelled 표식을 남긴다. [pc-store 에 보고]
  if (log && log.status !== 'acked') store.upsertHandover({ classId: key, status: 'acked', ackedAt: payload.cancelledAt || at, counts: { ...(log.counts || {}), cancelled: true } });
  store.audit('web', 'class.end.cancel', key, { cancelledAt: payload.cancelledAt || at });
  return { reopened: cls?.status === 'ended' };
}

// ── 개입·대처·설정 ────────────────────────────────────────────────────────
export function applyInterventionRecord(store, key, payload) {
  const r = store.recordIntervention({ id: key, classId: payload.classId, memberNo: payload.memberNo, sessionDate: payload.sessionDate, action: payload.action, reasons: payload.reasons || [], recordedBy: payload.recordedBy || 'web', recordedAt: payload.recordedAt }, { source: 'web' });
  return { changed: r.changed };
}
export function applyInterventionDelete(store, key, payload, ctx = {}) {
  if (!store.getIntervention(key)) { store.audit('web', 'intervention.delete.missing', key, payload); return { skipped: 'absent' }; }
  return { changed: store.deleteIntervention(key, { deletedAt: payload.deletedAt || ctx.now?.() || nowIso(), deletedBy: payload.deletedBy ?? null }).changed };
}
export function applyActionRecord(store, key, payload) {
  return { changed: store.recordAnalysisAction({ id: key, memberNo: payload.memberNo, action: payload.action, recordedBy: payload.recordedBy ?? null, recordedAt: payload.recordedAt || nowIso(), resultMonth: payload.resultMonth ?? null }).changed };
}

/** 사건 종류별 처리기. (store, key, payload, ctx, event) → 작은 결과(operations.result 에 JSON 으로 남는다 — 행을 통째 넣지 않는다). */
export const HANDLERS = {
  'attendance.set': (s, k, p, c) => applyAttendanceSet(s, k, p, c),
  'attendance.clear': (s, k, p, c, e) => applyAttendanceClear(s, k, p, c, e?.seq ?? null),
  'attendance.restore': (s, k) => applyAttendanceRestore(s, k),
  'roster.upsert': (s, k, p, c) => applyRosterUpsert(s, k, p, c),
  'roster.remove': (s, k, p, c) => applyRosterRemove(s, k, p, c),
  'member.assigned': (s, k, p) => applyMemberAssigned(s, k, p),
  'class.upsert': (s, k, p, c) => applyClassUpsert(s, k, p, c),
  'class.end': (s, k, p, c) => applyClassEnd(s, k, p, c),
  'class.end.cancel': (s, k, p, c) => applyClassEndCancel(s, k, p, c),
  'intervention.record': (s, k, p) => applyInterventionRecord(s, k, p),
  'intervention.delete': (s, k, p, c) => applyInterventionDelete(s, k, p, c),
  'action.record': (s, k, p) => applyActionRecord(s, k, p),
  'schedule.put': (s, k, p) => { s.putAnalysisContext(`schedule:${k}`, p); return { put: true }; },
  'terms.put': (s, k, p) => s.putTerms(p), // 서버 응답 모양 그대로 넘긴다(pc-store putTerms 가 그 모양을 받는다)
  'analysis.request': (s, k, p, c, e) => { s.putAnalysisContext('analysis.request', { month: k, ...p, seq: e?.seq ?? null }); c.after?.push({ type: 'analysis.request', month: k, ...p }); return { requested: k }; },
  /* 서버 C1 통지. push 직전 웹 사건을 PC 가 이미 C1 로 기록했으면(같은 키·칸·값) 두 번 적지 않는다. */
  'conflict.notice': (s, k, p, c) => {
    const field = p.field || 'row', pcValue = p.pcValue ?? null, webValue = p.webValue ?? null;
    if (s._one('SELECT 1 FROM conflicts WHERE key=? AND field=? AND pc_value IS ? AND web_value IS ?', k, field, pcValue == null ? null : JSON.stringify(pcValue), webValue == null ? null : JSON.stringify(webValue))) return { noted: false, duplicate: true };
    s.recordConflict({ key: k, field, pcValue, webValue, chosen: 'pc', at: p.at || c.now?.() || nowIso() }); return { noted: true };
  },
  'query.interventions': (s, k, p, c) => { c.queries?.push({ id: p.queryId || p.id || k, kind: 'interventions', params: p.params || p }); return { queued: true }; },
};

/**
 * 받은편지함 사건 하나를 반영한다. ctx: { now?, today?, queries?:[], after?:[] }.
 * @returns {{seq, kind, key, skipped?, replayed?, result?}}
 */
export function applyEvent(store, event, ctx = {}) {
  const { seq = null, opId, kind, key, payload = {} } = event || {};
  if (!opId || !kind) throw new Error('사건에 opId·kind 가 없습니다.');
  if (seq != null && store.inboxSeen(seq)) return { seq, kind, key, skipped: 'seen' };
  const handler = HANDLERS[kind];
  return store.transaction(() => {
    let out;
    try {
      const r = store.operation(opId, { device: 'server', actor: event.origin || 'web', op: kind, key: key ?? null, request: canonicalizeEvent({ opId, kind, key, payload }) }, st => {
        if (!handler) { st.audit('server', 'inbox.unknown', key ?? null, { kind, payload, seq }); return { unknown: true }; }
        return handler(st, key, payload ?? {}, ctx, event);
      });
      out = { seq, kind, key, replayed: r.replayed, result: r.result };
    } catch (e) {
      if (e?.code !== 'conflict' || !store.hasOperation(opId)) throw e;
      // 같은 opId 다른 내용 — 이미 반영한 첫 판을 지킨다. 두 번째 원문은 audit 에 남긴다.
      store.audit('server', 'inbox.opid-conflict', key ?? null, { opId, kind, payload, seq });
      out = { seq, kind, key, replayed: true, opIdConflict: true };
    }
    if (seq != null) store.advanceInbox(seq);
    return out;
  });
}

/** 여러 사건을 seq 순으로. 하나가 실패하면 거기서 멈춘다(커서는 그 앞). @returns {{applied, skipped, error, failedAt}} */
export function applyEvents(store, events, ctx = {}) {
  const sorted = [...(events || [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const out = { applied: 0, skipped: 0, replayed: 0, error: null, failedAt: null, results: [] };
  for (const ev of sorted) {
    try {
      const r = applyEvent(store, ev, ctx);
      out.results.push(r);
      if (r.skipped) out.skipped++; else if (r.replayed) out.replayed++; else out.applied++;
    } catch (e) { out.error = e; out.failedAt = ev.seq ?? null; break; }
  }
  return out;
}

/** 삭제 대기 결정(§2-6): delete = 묘비, keep = 서버에 되살림(pending.keep 을 올림). pc-ui 가 부른다. */
export function decidePendingDelete(store, key, decision, { opId, now = nowIso } = {}) {
  const [classId, memberNo, sessionDate] = splitKey(key);
  return store.transaction(() => {
    const row = store.decidePendingDelete(key, decision);
    if (decision === 'delete') { store.clearAttendance({ classId, memberNo, sessionDate }, { source: 'web', clearedAt: now(), clearedBy: 'pc-decision' }); return row; }
    const att = store.getAttendance(classId, memberNo, sessionDate);
    if (att) {
      if (att.deleted_at) store.restoreAttendance({ classId, memberNo, sessionDate }, { source: 'pc' });
      store.enqueueOutbox({ opId: opId || `keep-${key}-${Date.now()}`, kind: 'pending.keep', key, payload: { roundNo: att.round_no, status: att.status, recordedAt: att.recorded_at, recordedBy: att.recorded_by }, baseRev: att.local_rev });
    }
    return row;
  });
}

/** §6-3 조회 대행 답 — 부록 C-4 모양. 이름은 싣지 않는다(계약에 없다). */
export function answerInterventionQuery(store, params = {}) {
  const rows = store.listInterventions({ sessionDate: params.date || params.sessionDate || undefined, memberNo: params.memberNo || undefined, classId: params.classId || undefined, from: params.from || undefined, to: params.to || undefined, limit: Math.min(Number(params.limit) || 500, 500) });
  return { items: rows.map(r => ({ id: r.id, classId: r.class_id, memberNo: r.member_no, sessionDate: r.session_date, action: r.action, reasons: r.reasons, recordedBy: r.recorded_by, recordedAt: r.recorded_at })) };
}
