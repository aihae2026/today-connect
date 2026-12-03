// 수업 종료 이관 (설계안 §2-8, 부록 C-5 — 서버 pcsync.js GET/ack handover · pc-queries.js classSnapshot 과 맞춤).
//   class.end 수신 → (C9) 미전송 push 먼저 → part 별 page=0.. 전부 받기 → 저장 → 종료 → PC SQLite 에서 counts·hash 재구성 →
//   서버 값과 대조 → 백업 → ack {counts, hash, backupAt}. 불일치면 handover_log 'mismatch' 로 남기고 ack 하지 않는다.
//   서버 해시 = sha256( text(enrollments) + "\n" + text(attendance) + "\n" + text(notices) ) — apply.mjs handoverDigest 가 PC 쪽을 만든다.
//   건수 정의: 서버는 지운 행이 없으므로 PC 는 묘비(deleted_at) 제외 출결 · 전체 등록(상태 무관) · 결석계 — classCounts 와 같다.
import { applyAttendanceSet, applyRosterUpsert, handoverDigest, handoverHashOf, HANDOVER_ENROLLMENT_ROW, ATTENDANCE_ROW, NOTICE_ROW } from './apply.mjs';
import { SyncHttpError } from './http.mjs';
import { randomUUID } from 'node:crypto';
import { roundNoFor } from '../rounds.mjs';

const PARTS = ['enrollments', 'attendance', 'notices'];
const nowIso = () => new Date().toISOString();

/** 한 표를 page=0 부터 more 가 false 일 때까지. 응답의 counts·hash 는 스냅숏 전체 값(모든 page 같다). */
async function fetchPart(api, classId, part, signal) {
  const rows = []; let page = 0, counts = null, hash = null;
  for (let guard = 0; guard < 1000; guard++) {
    const r = await api.handover(classId, part, page, { signal });
    rows.push(...(r.rows || []));
    counts = r.counts ?? counts; hash = r.hash ?? hash;
    if (!r.more) break;
    page++;
  }
  return { rows, counts, hash };
}

/** 이 수업에서 서버 값과 다른 PC dirty 행(출결·등록). 같은 값이면(표식만 남은 경우) 문제 아님.
 *  반환 [{ key, kind:'attendance'|'enrollment', memberNo, sessionDate?, pc:{…}, server:{…}|null }] — 화면이 PC 값·서버 값을 나란히 보이고
 *  사람이 [PC 값을 다시 올리기]·[서버 값 받기] 를 고른다(resolveUnsynced). */
export function unsyncedRows(store, classId, parts) {
  const out = [];
  const srvAtt = new Map(parts.attendance.rows.map(r => [`${r.memberNo}|${r.sessionDate}`, r]));
  for (const a of store._all('SELECT member_no, session_date, status, round_no, deleted_at FROM attendance WHERE class_id=? AND dirty=1', classId)) {
    const sv = srvAtt.get(`${a.member_no}|${a.session_date}`);
    const pcStatus = a.deleted_at ? null : (a.status ?? null);
    if (!sv ? pcStatus != null : (sv.status ?? null) !== pcStatus) out.push({ key: `${classId}|${a.member_no}|${a.session_date}`, kind: 'attendance', memberNo: a.member_no, sessionDate: a.session_date,
      pc: { status: pcStatus, roundNo: a.round_no ?? null }, server: sv ? { status: sv.status ?? null, roundNo: sv.roundNo ?? null, recordedAt: sv.recordedAt ?? null, recordedBy: sv.recordedBy ?? null } : null });
  }
  const srvEnr = new Map(parts.enrollments.rows.map(r => [r.memberNo, r]));
  for (const e of store._all('SELECT member_no, status FROM enrollments WHERE class_id=? AND dirty=1', classId)) {
    const sv = srvEnr.get(e.member_no);
    if (!sv ? e.status === 'active' : (sv.status ?? 'active') !== e.status) out.push({ key: `${classId}|${e.member_no}`, kind: 'enrollment', memberNo: e.member_no,
      pc: { status: e.status }, server: sv ? { status: sv.status ?? 'active' } : null });
  }
  return out;
}

/**
 * 이관 한 건. 반환 {status:'acked'|'mismatch'|'pending-push', counts, hash}.
 * pushFirst() 는 호출측(루프)이 주는 "미전송 전부 올리기"(C9). backup.backupNow() 는 ack 직전에 반드시.
 */
export async function processHandover({ api, store, backup, classId, pushFirst = null, now = nowIso, signal, log = null }) {
  const entry = store.getHandover(classId);
  if (!entry || entry.status === 'acked') return { status: entry?.status ?? 'absent' };
  if (pushFirst && store.pendingOutbox(1).length) await pushFirst();
  if (store.pendingOutbox(1).length) return { status: 'pending-push' };

  const parts = {};
  for (const part of PARTS) parts[part] = await fetchPart(api, classId, part, signal);
  const serverHash = parts.notices.hash ?? parts.attendance.hash ?? parts.enrollments.hash ?? entry.hash;
  const serverCounts = parts.notices.counts ?? parts.attendance.counts ?? parts.enrollments.counts ?? entry.counts ?? {};
  const receivedAt = now();

  // 전송 무결성: 받은 행 그대로 서버 식으로 해시 → 응답 해시와 다르면 전송이 깨진 것(저장하지 않는다).
  const receivedHash = handoverHashOf({ enrollments: parts.enrollments.rows.map(HANDOVER_ENROLLMENT_ROW), attendance: parts.attendance.rows.map(ATTENDANCE_ROW), notices: parts.notices.rows.map(NOTICE_ROW) });
  if (serverHash && receivedHash !== serverHash) {
    store.upsertHandover({ classId, status: 'mismatch', receivedAt, counts: { server: serverCounts, transfer: true } });
    log?.warn?.(`[이관] ${classId} 전송 해시 불일치(받은 행 ≠ 서버 해시)`);
    return { status: 'mismatch', reason: 'transfer' };
  }

  // ★ PC 가 아직 서버에 확정시키지 못한 행(dirty — 서버 거절·표식 누락)을 서버 값으로 덮으면, 서버는 ack 뒤 그 수업을 지우므로
  //   PC 의 수정이 어디에도 남지 않는다(종단 검수 5b). 받은 행과 다른 dirty 행·서버에 없는 dirty 행이 있으면 저장·ack 하지 않고
  //   'mismatch'(pc-unsynced)로 사람에게 넘긴다. 담당자가 그 칸을 고쳐 다시 올리거나(push 성공 → dirty 해제) 확인한 뒤 [다시 시도].
  const unsynced = unsyncedRows(store, classId, parts);
  if (unsynced.length) {
    store.upsertHandover({ classId, status: 'mismatch', receivedAt, counts: { server: serverCounts, pcUnsynced: unsynced.length, keys: unsynced.slice(0, 20).map(u => u.key), items: unsynced.slice(0, 200) } });
    log?.warn?.(`[이관] ${classId} PC 미확정 수정 ${unsynced.length}건 — 덮지 않고 멈춤`);
    return { status: 'mismatch', reason: 'pc-unsynced', keys: unsynced.map(u => u.key) };
  }

  const ctx = { now };
  store.transaction(st => {
    if (!st.getClass(classId)) { st.upsertClass({ id: classId, name: `(종료된 수업 ${classId})` }, { source: 'web' }); st.audit('server', 'handover.class-stub', classId, {}); }
    for (const r of parts.enrollments.rows) applyRosterUpsert(st, `${classId}|${r.memberNo}`, { name: r.name, status: r.status ?? 'active', nameBroken: r.nameBroken }, ctx);
    for (const r of parts.attendance.rows) {
      if (!st.getMember(r.memberNo)) st.upsertMember({ memberNo: r.memberNo, name: '(이름 확인 필요)', nameBroken: true }, { source: 'web' });
      applyAttendanceSet(st, `${classId}|${r.memberNo}|${r.sessionDate}`, { roundNo: r.roundNo, status: r.status, recordedAt: r.recordedAt, recordedBy: r.recordedBy }, ctx);
    }
    for (const r of parts.notices.rows) st.upsertAbsenceNotice({ classId, memberNo: r.memberNo, sessionDate: r.sessionDate, submittedAt: r.submittedAt, method: r.method });
    st.endClass(classId, { endedAt: entry.requested_at || receivedAt, endedBy: 'web', source: 'web' });
  });

  // PC 원본에서 다시 만든 값으로 대조 — 서버 해시를 그대로 돌려보내지 않는다.
  const pc = handoverDigest(store, classId);
  const countsMatch = PARTS.every(k => pc.counts[k] === Number(serverCounts[k]));
  const hashMatch = !serverHash || pc.hash === serverHash;
  if (!countsMatch || !hashMatch) {
    store.upsertHandover({ classId, status: 'mismatch', receivedAt, counts: { pc: pc.counts, server: serverCounts }, hash: pc.hash });
    log?.warn?.(`[이관] ${classId} 대조 불일치(${countsMatch ? 'hash' : 'counts'}) pc=${JSON.stringify(pc.counts)} server=${JSON.stringify(serverCounts)}`);
    return { status: 'mismatch', reason: countsMatch ? 'hash' : 'counts', pcCounts: pc.counts, serverCounts, hash: pc.hash };
  }
  store.upsertHandover({ classId, status: 'received', receivedAt, counts: pc.counts, hash: pc.hash });

  const b = await backup.backupNow(); // 실패하면 던진다 → ack 없음, 다음 루프에서 다시
  try {
    await api.handoverAck(classId, { counts: pc.counts, hash: pc.hash, backupAt: b.at }, { signal });
  } catch (e) {
    if (e instanceof SyncHttpError && e.code === 'HANDOVER_MISMATCH') { store.upsertHandover({ classId, status: 'mismatch', counts: { pc: pc.counts, server: e.body?.server?.counts ?? serverCounts }, hash: pc.hash }); return { status: 'mismatch', reason: 'server', server: e.body?.server }; }
    if (e instanceof SyncHttpError && e.code === 'HANDOVER_PENDING_PUSH') { store.upsertHandover({ classId, status: 'pending' }); return { status: 'pending-push' }; }
    if (e instanceof SyncHttpError && e.code === 'HANDOVER_NONE') { store.upsertHandover({ classId, status: 'acked', ackedAt: now(), counts: { ...pc.counts, serverGone: true } }); return { status: 'acked', reason: 'server-none' }; }
    throw e;
  }
  store.upsertHandover({ classId, status: 'acked', ackedAt: now() });
  return { status: 'acked', counts: pc.counts, hash: pc.hash };
}

/**
 * 이관을 막은 PC 미확정 칸 하나를 사람이 푼다(pc-ui 이관 카드).
 *   choice 'pc'     — PC 값을 다시 올린다: 현재 PC 행으로 outbox 작업을 새로 쌓는다(거절 사유가 풀렸으면 서버가 받는다).
 *   choice 'server' — 서버 값 받기: PC 원본을 이관 때 받은 서버 값으로 맞추고 미확정 표식(dirty)을 내린다.
 *                     PC 가 스스로 고른 것이므로 audit('handover.accept-server')·관련 거절 충돌을 chosen 'web' 으로 남긴다.
 * 한 트랜잭션. 반환 { key, choice, outbox, remaining } — remaining 은 그 수업에 남은 미확정 칸 수(handover 기록 기준).
 */
export function resolveUnsynced(store, classId, key, choice, { now = nowIso, actor = 'pc' } = {}) {
  if (!['pc', 'server'].includes(choice)) throw Object.assign(new Error('선택은 pc 또는 server 여야 합니다.'), { code: 'invalid', status: 400 });
  return store.transaction(st => {
    const h = st.getHandover(classId);
    const items = h?.counts?.items || [];
    const it = items.find(x => x.key === key);
    if (!h || h.status !== 'mismatch' || !it) throw Object.assign(new Error('이관을 막은 칸 목록에 없는 항목입니다. 화면을 새로 고쳐 주세요.'), { code: 'stale', status: 409 });
    let outbox = 0;
    const at = now();
    if (it.kind === 'attendance') {
      const att = st.getAttendance(classId, it.memberNo, it.sessionDate);
      if (choice === 'pc') {
        if (att && !att.deleted_at) {
          st.enqueueOutbox({ opId: randomUUID(), kind: 'attendance.set', key, payload: { roundNo: att.round_no ?? roundNoFor(st, classId, it.memberNo, it.sessionDate), status: att.status, recordedAt: att.recorded_at, recordedBy: att.recorded_by ?? actor, prevStatus: it.server?.status ?? null }, baseRev: att.local_rev, createdAt: at });
        } else st.enqueueOutbox({ opId: randomUUID(), kind: 'attendance.clear', key, payload: { roundNo: it.server?.roundNo ?? att?.round_no ?? roundNoFor(st, classId, it.memberNo, it.sessionDate) }, baseRev: att?.local_rev ?? null, createdAt: at });
        outbox++;
      } else {
        if (it.server) st.setAttendance({ classId, memberNo: it.memberNo, sessionDate: it.sessionDate, roundNo: it.server.roundNo, status: it.server.status, recordedAt: it.server.recordedAt, recordedBy: it.server.recordedBy }, { source: 'web' });
        else if (att) st.clearAttendance({ classId, memberNo: it.memberNo, sessionDate: it.sessionDate }, { source: 'web', clearedAt: at, clearedBy: 'pc-accept-server' });
        st.markSynced('attendance', key);
      }
    } else {
      const enr = st.getEnrollment(classId, it.memberNo);
      if (choice === 'pc') {
        if (enr?.status === 'inactive') st.enqueueOutbox({ opId: randomUUID(), kind: 'roster.remove', key, payload: { removedAt: at }, baseRev: enr.local_rev, createdAt: at });
        else st.enqueueOutbox({ opId: randomUUID(), kind: 'roster.upsert', key, payload: { name: st.getMember(it.memberNo)?.name ?? null, status: enr?.status ?? 'active' }, baseRev: enr?.local_rev ?? null, createdAt: at });
        outbox++;
      } else {
        st.upsertEnrollment({ classId, memberNo: it.memberNo, status: it.server?.status ?? 'inactive' }, { source: 'web', effective: at, actor, reason: 'pc-accept-server' });
        st.markSynced('enrollment', key);
      }
    }
    for (const c of st.listConflicts({ limit: 500 }).filter(c => c.key === key && c.field === 'push.rejected' && c.chosen == null)) st.resolveConflict(c.id, choice === 'pc' ? 'pc' : 'web');
    st.audit(actor, choice === 'pc' ? 'handover.repush' : 'handover.accept-server', key, { classId, pc: it.pc, server: it.server });
    const rest = items.filter(x => x.key !== key);
    st.upsertHandover({ classId, status: 'mismatch', counts: { ...h.counts, pcUnsynced: rest.length, keys: rest.slice(0, 20).map(u => u.key), items: rest } });
    return { key, choice, outbox, remaining: rest.length };
  });
}
