// 충돌에서 사람이 '웹 값' 을 고른 경우(pc-ui [웹 값으로]). C1 은 PC 값이 이겨 서버에도 PC 값이 올라가 있다 — 그래서 웹 값을
// PC 원본에 **PC 변경으로**(source:'pc', dirty) 적고 outbox 에 실어 서버까지 되돌린다. 값은 conflicts.web_value 그대로.
//   · 출결 칸(status·roundNo·recordedBy) — key classId|memberNo|sessionDate → setAttendance + attendance.set
//   · 이름(name) — key memberNo → upsertMember + 그 회원의 등록마다 roster.upsert {name,status}(폴더 동기화 renameMember 와 같은 꼴)
//   · 등록 상태(status) — key classId|memberNo → upsertEnrollment + roster.upsert(inactive 면 roster.remove)
//   · 수업 칸(name·day·time…) — key classId → upsertClass + class.upsert(현재 수업 전체 칸)
//   · 행 단위(row: 지운 행을 웹이 고침 등)·push 거절은 자동으로 웹 값을 넣을 수 없다 → 'unsupported'.
// 전부 한 트랜잭션: 원본 반영 + outbox + resolveConflict(id,'web'). 반영된 outbox 는 다음 push(pushNow) 가 올린다.
import { randomUUID } from 'node:crypto';
import { StoreError } from '../store/index.mjs';
import { roundNoFor } from '../rounds.mjs';

const ATT_FIELDS = { status: 'status', roundNo: 'roundNo', recordedBy: 'recordedBy' };
const CLASS_FIELDS = ['name', 'term', 'day', 'recurrence', 'anchorDate', 'time', 'startTime', 'endTime', 'place', 'tch', 'mgr', 'cap'];
const CLASS_COL = { name: 'name', term: 'term', day: 'day', recurrence: 'recurrence', anchorDate: 'anchor_date', time: 'time', startTime: 'start_time', endTime: 'end_time', place: 'place', tch: 'tch', mgr: 'mgr', cap: 'cap' };
const unsupported = (c, why) => { throw new StoreError('unsupported', `이 충돌(${c.field})은 웹 값을 자동으로 넣을 수 없습니다 — ${why}. 웹 화면에서 직접 확인해 주세요.`, { id: c.id, field: c.field }); };

/**
 * @returns {{ id, applied:'attendance'|'member'|'enrollment'|'class', key, outbox:number, already?:true }}
 */
export function resolveConflictWithWeb(store, id, { now = () => new Date().toISOString(), actor = 'pc' } = {}) {
  return store.transaction(st => {
    const c = st.getConflict(id);
    if (!c) throw new StoreError('missing', '그 충돌 항목이 없습니다.', { id });
    if (c.chosen === 'web') return { id, already: true, key: c.key, outbox: 0 };
    const web = c.web_value, at = now(), parts = String(c.key).split('|');
    let outbox = 0;
    const enqueue = (kind, key, payload, baseRev = null) => { st.enqueueOutbox({ opId: randomUUID(), kind, key, payload, baseRev, createdAt: at }); outbox++; };
    let applied;
    if (c.field === 'row' || c.field === 'push.rejected') unsupported(c, c.field === 'row' ? '행을 지우거나 되살리는 충돌입니다' : '서버가 거절한 변경입니다');
    if (web !== null && typeof web === 'object') unsupported(c, '웹 값이 한 칸 값이 아닙니다');
    /* ★ 충돌 뒤 PC 에서 그 칸을 다시 고쳤으면(현재 PC 값 ≠ 충돌 때 PC 값) 옛 충돌로 새 수정을 덮지 않는다 — 409 CONFLICT_STALE. */
    const same = (cur, was) => String(cur ?? '') === String(was ?? '');
    const stale = cur => { if (!same(cur, c.pc_value)) throw new StoreError('CONFLICT_STALE', `그 뒤 PC 에서 이 칸이 다시 바뀌었습니다(충돌 때 PC 값 "${c.pc_value ?? ''}" → 지금 "${cur ?? ''}"). 지금 값을 확인한 뒤 필요하면 직접 고쳐 주세요.`, { id: c.id, current: cur ?? null }); };
    /* 수업 칸(이름 포함)은 키가 수업 ID — 회원 이름 충돌(키 = 회원번호)보다 먼저 판별한다. */
    const isClass = parts.length === 1 && !!CLASS_COL[c.field] && !!st.getClass(parts[0]) && !(c.field === 'name' && st.getMember(parts[0]) && !st.getClass(parts[0]));
    if (parts.length === 3 && ATT_FIELDS[c.field]) {
      const [classId, memberNo, sessionDate] = parts;
      const prior = st.getAttendance(classId, memberNo, sessionDate);
      if (!prior) unsupported(c, '이 PC 에 그 출결 행이 없습니다');
      stale(prior.deleted_at ? null : prior[{ status: 'status', roundNo: 'round_no', recordedBy: 'recorded_by' }[c.field]]);
      const roundNo = c.field === 'roundNo' ? web : roundNoFor(st, classId, memberNo, sessionDate);
      const r = st.setAttendance({ classId, memberNo, sessionDate, roundNo, [c.field]: web, ...(c.field === 'status' ? { recordedAt: at } : {}) }, { source: 'pc' });
      const row = r.row;
      enqueue('attendance.set', c.key, { roundNo: row.round_no, status: row.status, recordedAt: row.recorded_at, recordedBy: row.recorded_by ?? actor, prevStatus: prior.deleted_at ? null : (prior.status ?? null) }, row.local_rev);
      applied = 'attendance';
    } else if (isClass) {
      const classId = parts[0], prior = st.getClass(classId);
      if (prior.status === 'ended') unsupported(c, '종료된 수업입니다');
      stale(prior[CLASS_COL[c.field]]);
      const r = st.upsertClass({ id: classId, [c.field]: web }, { source: 'pc' });
      const rec = Object.fromEntries(CLASS_FIELDS.map(f => [f, r.row[CLASS_COL[f]] ?? null]));
      enqueue('class.upsert', classId, { id: classId, ...rec }, r.row.version);
      applied = 'class';
    } else if (parts.length === 1 && c.field === 'name') {
      const memberNo = parts[0];
      if (!st.getMember(memberNo)) unsupported(c, '이 PC 에 그 회원이 없습니다');
      stale(st.getMember(memberNo).name);
      if (typeof web !== 'string' || !web.trim()) unsupported(c, '웹 이름이 비어 있습니다');
      const r = st.upsertMember({ memberNo, name: web }, { source: 'pc' });
      for (const e of st.rosterRows({ statuses: ['active', 'inactive', 'waiting'], includeEnded: true }).filter(x => x.memberNo === memberNo)) {
        enqueue('roster.upsert', `${e.classId}|${memberNo}`, { name: web, status: e.status }, r.row.version);
      }
      applied = 'member';
    } else if (parts.length === 2 && c.field === 'status') {
      const [classId, memberNo] = parts;
      if (!st.getEnrollment(classId, memberNo)) unsupported(c, '이 PC 에 그 등록이 없습니다');
      stale(st.getEnrollment(classId, memberNo).status);
      const r = st.upsertEnrollment({ classId, memberNo, status: web }, { source: 'pc', effective: at, actor, reason: 'conflict-web' });
      if (web === 'inactive') enqueue('roster.remove', c.key, { removedAt: at }, r.row.local_rev);
      else enqueue('roster.upsert', c.key, { name: st.getMember(memberNo)?.name ?? null, status: web }, r.row.local_rev);
      applied = 'enrollment';
    } else if (parts.length === 1 && CLASS_COL[c.field]) {
      unsupported(c, '이 PC 에 그 수업이 없습니다');
    } else unsupported(c, '알 수 없는 항목입니다');
    st.resolveConflict(id, 'web');
    st.audit(actor, 'conflict.web', c.key, { id, field: c.field, outbox });
    return { id, applied, key: c.key, outbox };
  });
}
