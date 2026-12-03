// 학기 정리 — PC 쪽 (설계안 §3-2, 부록 C-6 — 서버 retention.js 와 맞춤).
//   propose → 묶음마다 PC SQLite 에서 같은 행·정렬로 해시 재구성 → 다르면 slice(?proposalId=&key=) 로 원문을 받아 PC 에 **없는** 행만
//   합치고 재대조 → 사람 확인 대기 → 확정 commit {proposalId, hashes:{key:hash}(모든 묶음), backupAt} → retention_log.
//   묶음: 'classId|YYYY-MM'(kind 'dated', 출결+결석계 한 해시) · 'classId|enrollments'(kind 'enrollments', 퇴록 {memberNo,status,createdAt}).
//   ★ 퇴록 묶음의 createdAt 은 서버 enrollments.created_at — PC 원본에는 그 값이 없다(roster.upsert 사건이 싣지 않는다).
//     그래서 퇴록 묶음은 slice 원문을 받아 "PC 에 그 회원의 등록이 inactive 로 있는가" 를 전부 확인한 뒤 slice 행으로 해시를 만든다.
//   PC 원본에서는 아무것도 지우지 않는다. 확정 조건(③): 24시간 내 백업, 받은편지함 미처리 0, 미전송 0, 이관 대기 0.
import { applyAttendanceSet, retentionDatedDigest, hashRows } from './apply.mjs';
import { SyncHttpError } from './http.mjs';

const nowIso = () => new Date().toISOString();
const ENR = 'enrollments';

/** 퇴록 묶음: slice 행마다 PC 등록이 inactive 인지 확인. 전부 맞으면 slice 행(createdAt 포함)으로 해시. */
function enrollmentBucketDigest(store, classId, sliceRows) {
  const rows = (sliceRows || []).map(r => ({ memberNo: r.memberNo, status: r.status ?? null, createdAt: r.createdAt ?? null })).sort((a, b) => (a.memberNo < b.memberNo ? -1 : a.memberNo > b.memberNo ? 1 : 0));
  const missing = rows.filter(r => store.getEnrollment(classId, r.memberNo)?.status !== 'inactive').map(r => r.memberNo);
  return { counts: { enrollmentsInactive: rows.length }, hash: missing.length ? null : hashRows(rows), missing };
}

/** 날짜 묶음: slice 원문에서 PC 에 없는 행만 합친다(있는 행은 C1 — PC 값 유지). */
function mergeDatedSlice(store, classId, slice, now) {
  store.transaction(st => {
    if (!st.getClass(classId)) st.upsertClass({ id: classId, name: `(수업 ${classId})` }, { source: 'web' });
    for (const r of slice.attendance || []) {
      if (!st.getMember(r.memberNo)) st.upsertMember({ memberNo: r.memberNo, name: '(이름 확인 필요)', nameBroken: true }, { source: 'web' });
      if (!st.getAttendance(classId, r.memberNo, r.sessionDate)) applyAttendanceSet(st, `${classId}|${r.memberNo}|${r.sessionDate}`, { roundNo: r.roundNo, status: r.status, recordedAt: r.recordedAt, recordedBy: r.recordedBy }, { now });
    }
    for (const r of slice.notices || []) st.upsertAbsenceNotice({ classId, memberNo: r.memberNo, sessionDate: r.sessionDate, submittedAt: r.submittedAt, method: r.method });
  });
}

/**
 * 제안을 받아 대조한다. 반환 null(대상 없음) 또는
 * {proposalId, termsHash, window, expiresAt, skipped, buckets:[{key, classId, month, kind, server:{counts,hash}, pc:{counts,hash}, match}], ok, checkedAt}.
 */
export async function checkRetention({ api, store, now = nowIso, signal }) {
  const proposal = await api.retentionProposal({ signal });
  if (!proposal?.proposalId || !proposal.buckets?.length) return null;
  const buckets = [];
  for (const b of proposal.buckets) {
    const key = b.key || `${b.classId}|${b.month ?? ENR}`, kind = b.kind || (b.month ? 'dated' : ENR);
    let pc;
    if (kind === ENR) {
      const slice = await api.retentionSlice({ proposalId: proposal.proposalId, key }, { signal });
      pc = enrollmentBucketDigest(store, b.classId, slice.rows?.enrollments || []);
    } else {
      pc = retentionDatedDigest(store, b.classId, b.month);
      if (pc.hash !== b.hash) {
        const slice = await api.retentionSlice({ proposalId: proposal.proposalId, key }, { signal });
        mergeDatedSlice(store, b.classId, slice.rows || {}, now);
        pc = retentionDatedDigest(store, b.classId, b.month);
      }
    }
    buckets.push({ key, classId: b.classId, month: b.month ?? null, kind, server: { counts: b.counts, hash: b.hash }, pc: { counts: pc.counts, hash: pc.hash, missing: pc.missing || [] }, match: pc.hash === b.hash });
  }
  return { proposalId: proposal.proposalId, termsHash: proposal.termsHash ?? null, window: proposal.window ?? null, expiresAt: proposal.expiresAt ?? null, skipped: proposal.skipped ?? null, buckets, ok: buckets.every(x => x.match), checkedAt: now() };
}

/** 확정 전 조건 검사. 반환 [] 이면 통과, 아니면 사유 목록(화면 문구). */
export function retentionBlockers(store, { now = nowIso, backupMaxAgeMs = 24 * 3600e3 } = {}) {
  const out = [], cur = store.inboxCursor(), latest = store.latestBackup();
  if (!latest || Date.parse(now()) - Date.parse(latest.at) > backupMaxAgeMs) out.push('24시간 내 백업이 없습니다.');
  if (cur.last_seq > cur.acked_seq) out.push('받은편지함에 아직 확인(ack)하지 않은 사건이 있습니다.');
  if (store.pendingOutbox(1).length) out.push('서버에 올리지 않은 PC 변경이 있습니다.');
  if (store.listHandovers({ pendingOnly: true }).length) out.push('수업 종료 이관이 끝나지 않은 수업이 있습니다.');
  return out;
}

/**
 * 사람이 [서버에서 정리] 를 누른 뒤. checked 는 checkRetention 결과(ok 여야 한다). 백업 → commit → retention_log.
 * 서버 409 는 code 그대로 던진다(RETENTION_MISMATCH/TERMS_CHANGED/BACKUP_STALE/RETENTION_UNACKED/RETENTION_STALE{reason}) — 호출측이 다시 대조.
 */
export async function commitRetention({ api, store, backup, checked, now = nowIso, signal }) {
  if (!checked?.ok) throw Object.assign(new Error('대조가 일치하지 않아 정리할 수 없습니다.'), { code: 'RETENTION_MISMATCH', buckets: checked?.buckets?.filter(b => !b.match).map(b => b.key) });
  const blockers = retentionBlockers(store, { now });
  if (blockers.length) throw Object.assign(new Error(blockers.join(' ')), { code: 'RETENTION_BLOCKED', blockers });
  const b = await backup.backupNow();
  const hashes = Object.fromEntries(checked.buckets.map(x => [x.key, x.pc.hash]));
  let r;
  try { r = await api.retentionCommit({ proposalId: checked.proposalId, hashes, backupAt: b.at }, { signal }); }
  catch (e) { if (e instanceof SyncHttpError && e.code) throw Object.assign(new Error(e.message), { code: e.code, reason: e.body?.reason ?? null, body: e.body }); throw e; }
  const counts = checked.buckets.reduce((a, x) => { a.attendance += x.pc.counts.attendance || 0; a.notices += x.pc.counts.notices || 0; a.enrollmentsInactive += x.pc.counts.enrollmentsInactive || 0; return a; }, { attendance: 0, notices: 0, enrollmentsInactive: 0, buckets: checked.buckets.length });
  store.recordRetention({ runId: r.runId || `${checked.proposalId}-${Date.now()}`, proposalId: checked.proposalId, committedAt: now(), counts: { ...counts, deleted: r.deleted ?? null, replay: !!r.replay }, hashes });
  return { runId: r.runId, deleted: r.deleted ?? null, replay: !!r.replay, counts };
}
