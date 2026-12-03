// 서버 D1 → PC 원본 부트스트랩(설계 §4-1). 순서: 받기(페이지) → 멱등 적용 → 표별 건수·해시 대조 → DB 재확인 → 백업 → done.
//  - 재실행 가능: 페이지마다 operation(id = 'bootstrap|part|page|해시') 로 적용하므로 중단 뒤 다시 돌리면 이미 적용된 페이지는
//    건너뛴다(값을 덮지 않음). 받기는 처음부터 다시 한다(해시는 전체 행이 있어야 계산되므로) — 읽기만 반복될 뿐 쓰기는 멱등.
//  - done 은 (대조 통과) AND (DB 재확인 통과) AND (백업 기록) 뒤에만. 하나라도 어긋나면 'mismatch' 로 던지고 done 을 보내지 않는다.
//  - done 재개: done 을 보내기 직전 meta 'bootstrap_done_pending' 에 본문(승인 코드 제외)을 남긴다. 확정(200) 전에 끊기면
//    (네트워크·503 재시도 소진) 다음 실행은 받기(GET — 서버가 이미 pc 면 403 PC_MODE_OFF)를 건너뛰고 **같은 본문으로 done 만** 다시 보낸다.
//    서버 done 은 멱등(이미 pc + 같은 code → replayed, 마무리가 덜 됐으면 이어서)이라 안전하다. 서버가 "안 바꿨다"고 확정한
//    409 BOOTSTRAP_MISMATCH·403 APPROVAL_CODE 면 표식을 지워 다음 실행이 처음부터 받게 한다.
//  - 로그에는 건수만 — 실명·승인 코드·키는 절대 찍지 않는다.
import { StoreError, writeBackup } from '../store/index.mjs';
import { PARTS, normalizeRow, hashRows, keyOf, countOf, NAME_BROKEN } from './contract.mjs';

export class BootstrapError extends Error {
  constructor(code, message, detail) { super(message); this.code = code; if (detail !== undefined) this.detail = detail; }
}
const noop = () => {};
export const DONE_PENDING_META = 'bootstrap_done_pending';
/** 서버가 "모드를 바꾸지 않았다" 고 확정해 준 done 실패 — 재전송해 봐야 소용없으니 표식을 지운다. */
const DONE_DEFINITELY_NOT_APPLIED = new Set(['BOOTSTRAP_MISMATCH', 'APPROVAL_CODE', 'MIGRATION_CANCELLED']);
/** 관리자가 웹에서 [전환 취소] 를 눌러 기관이 server 로 돌아간 경우(done 409 MIGRATION_CANCELLED 또는 관문 403 PC_MODE_OFF data_mode=server). */
const cancelledByAdmin = e => e?.code === 'MIGRATION_CANCELLED' || (e?.code === 'PC_MODE_OFF' && /data_mode=server/.test(String(e.message || '')));

/** 남아 있는 미확정 done 본문(없으면 null). */
export function pendingDone(store) {
  const raw = store.getMeta(DONE_PENDING_META);
  if (!raw) return null;
  try { const v = JSON.parse(raw); return v && typeof v === 'object' && v.body ? v : null; } catch { return null; }
}

/** 한 part 의 행 한 묶음을 원본에 적용(멱등 upsert). 반환: 적용 건수·깨진 이름 건수. */
export function applyRows(store, part, rows) {
  let broken = 0;
  for (const row of rows) {
    if (part === 'classes') { // 서버 rowVersion 은 updated_at 문자열 — 정수일 때만 server_rev 로
      const { rowVersion, ...cls } = row; const rev = Number.isInteger(Number(rowVersion)) && rowVersion !== null ? Number(rowVersion) : undefined;
      store.upsertClass(cls, { source: 'bootstrap', serverRev: rev });
    }
    else if (part === 'terms') store.putTerms(row); // 서버 terms 행 그대로(D1 모양)
    else if (part === 'members') {
      const brokenRow = !!row.nameBroken || !row.name;
      if (brokenRow) broken++;
      store.upsertMember({ memberNo: row.memberNo, name: brokenRow ? NAME_BROKEN : row.name, nameBroken: brokenRow }, { source: 'bootstrap' });
    } else if (part === 'enrollments') {
      store.upsertEnrollment({ classId: row.classId, memberNo: row.memberNo, status: row.status || 'active' }, { source: 'bootstrap', effective: row.effective || '1970-01-01T00:00:00.000Z', actor: 'bootstrap' });
    } else if (part === 'attendance') {
      store.setAttendance({ classId: row.classId, memberNo: row.memberNo, sessionDate: row.sessionDate, roundNo: row.roundNo, status: row.status, recordedAt: row.recordedAt, recordedBy: row.recordedBy }, { source: 'bootstrap', serverRev: row.rowVersion ?? undefined });
    } else if (part === 'notices') store.upsertAbsenceNotice({ classId: row.classId, memberNo: row.memberNo, sessionDate: row.sessionDate, submittedAt: row.submittedAt, method: row.method });
    else if (part === 'interventions') {
      store.recordIntervention({ id: row.id, classId: row.classId, memberNo: row.memberNo, sessionDate: row.sessionDate, action: row.action, reasons: row.reasons, recordedBy: row.recordedBy || 'web', recordedAt: row.recordedAt }, { source: 'bootstrap' });
      if (row.deletedAt) store.deleteIntervention(row.id, { deletedAt: row.deletedAt, deletedBy: row.deletedBy });
    } else if (part === 'analysisContext') for (const [k, v] of row.entries) store.putAnalysisContext(k, v);
  }
  return { applied: rows.length, broken };
}

/** 받은 키가 원본 DB 에 전부 있는가(적용 뒤 재확인). 없는 건수를 돌려준다. */
export function missingInStore(store, part, rows) {
  let missing = 0;
  for (const r of rows) {
    let ok = true;
    if (part === 'classes') ok = !!store.getClass(r.id);
    else if (part === 'members') ok = !!store.getMember(r.memberNo);
    else if (part === 'enrollments') ok = !!store.getEnrollment(r.classId, r.memberNo);
    else if (part === 'attendance') ok = !!store.getAttendance(r.classId, r.memberNo, r.sessionDate);
    else if (part === 'interventions') ok = !!store.getIntervention(r.id);
    else if (part === 'notices') ok = !!store._one('SELECT 1 FROM absence_notices WHERE class_id=? AND member_no=? AND session_date=?', r.classId, r.memberNo, r.sessionDate);
    else if (part === 'analysisContext') ok = r.entries.every(([k]) => store._one('SELECT 1 FROM analysis_context WHERE key=?', k) != null);
    if (!ok) missing++;
  }
  return missing;
}

/**
 * @param {object} o
 * @param o.store   열린 PcStore
 * @param o.client  createBootstrapClient() 결과
 * @param o.backup  { backupDirectory, backupKey } — dryRun 이 아니면 필수
 * @param o.dryRun  true 면 적용·대조까지만(백업·done 없음)
 * @returns 보고 객체(건수만)
 */
export async function runBootstrap({ store, client, backup = null, dryRun = false, log = noop, parts = PARTS, resumeDone = false, allowExisting = false }) {
  if (store.getMeta('bootstrap_at')) return { skipped: true, bootstrapAt: store.getMeta('bootstrap_at'), message: '이미 부트스트랩을 마친 원본입니다(done 전송 완료). 다시 받지 않습니다.' };
  /* ★ 2026-10-14 최종 검수 M2 — 원본 DB 재사용 막기. 부트스트랩은 받은 행을 덮어쓸 뿐 **서버에 없는 행을 지우지 않는다**.
     그래서 (a) 관리자가 취소한 전환에서 만든 DB, (b) 다른 승인 코드(=다른 전환 시도)로 받다 만 DB, (c) 이 실행이 넣지 않은 행이
     이미 있는 DB 에 이행하면, 그사이 서버에서 지운 출결·등록·개입이 PC 원본에 되살아난 채 대조를 통과한다 → 새 파일을 요구한다.
     같은 승인 코드로 중단·재개하는 경우와, 같은 실행에서 v1 을 먼저 들여온 경우(allowExisting)만 허용. */
  const NEW_FILE = '새 원본 DB 파일 경로(--db)로 다시 실행해 주세요. 이 파일은 지우지 말고 따로 보관하십시오.';
  if (store.getMeta('migration_cancelled')) throw new BootstrapError('db_from_cancelled', `이 원본 DB 는 관리 화면에서 취소된 전환에서 만든 것입니다(${store.getMeta('migration_cancelled')}). ${NEW_FILE}`);
  const tag = client?.codeTag || null, prevTag = store.getMeta('bootstrap_code');
  if (store.getMeta('bootstrap_progress') && prevTag && tag && prevTag !== tag) throw new BootstrapError('db_from_other_attempt', `이 원본 DB 는 다른 승인 코드(이전 전환 시도)로 받다 만 것입니다. ${NEW_FILE}`);
  if (!store.getMeta('bootstrap_progress') && !allowExisting) {
    const c = store.counts();
    const rows = (c.classes || 0) + (c.members || 0) + (c.enrollments || 0) + (c.attendance || 0) + (c.interventions || 0);
    if (rows > 0) throw new BootstrapError('db_not_empty', `이 원본 DB 에 이미 자료가 ${rows}건 있습니다(부트스트랩 전). 서버에서 받는 이행은 빈 DB 에만 합니다. ${NEW_FILE}`);
  }
  if (tag && !prevTag) store.setMeta('bootstrap_code', tag);
  const pending = pendingDone(store);
  if (resumeDone && !pending) throw new BootstrapError('no_pending_done', '다시 보낼 done 이 없습니다(이 원본은 done 을 보낸 적이 없습니다). --resume-done 없이 다시 실행하십시오.');
  if (pending) {
    if (dryRun) return { dryRun: true, done: false, donePending: true, pendingSince: pending.at, message: '앞서 보낸 done 이 확정되지 않았습니다. --commit 으로 다시 실행하면 받기 없이 done 만 다시 보냅니다(드라이런은 보내지 않음).' };
    log('[이행] 앞서 보낸 done 이 확정되지 않았습니다 — 받기를 건너뛰고 같은 본문으로 done 을 다시 보냅니다.');
    const report = { resumed: true, received: pending.body.counts, hashes: pending.body.hashes, inboxSeq: pending.body.seq, backupAt: pending.body.backupAt, mismatches: [], dryRun: false };
    try { return await sendDone(store, client, pending.body, report, { resumed: true, log }); }
    catch (e) {
      if (resumeDone || !DONE_DEFINITELY_NOT_APPLIED.has(e.code)) throw e;
      log(`[이행] 서버가 앞선 done 을 반영하지 않았다고 답했습니다(${e.code}) — 처음부터 다시 받습니다.`);
    }
  }
  if (!dryRun && (!backup?.backupDirectory || !backup?.backupKey)) throw new BootstrapError('backup_required', '백업 폴더와 백업 키가 있어야 부트스트랩을 마칠 수 있습니다(--backup-dir, 설정 파일).');
  const report = { parts: {}, received: {}, serverCounts: {}, hashes: {}, serverHashes: {}, mismatches: [], brokenNames: 0, replayedPages: 0, appliedPages: 0, inboxSeq: null, dryRun };
  let inboxSeq = null;
  for (const part of parts) {
    const all = [], raw = []; // raw: 서버가 준 그대로(해시 입력), all: 저장소 입력
    let page = 0, serverHash = null, serverCount = null, pages = 0;
    for (;;) {
      let res;
      try { res = await client.getPart(part, page); }
      catch (e) { if (cancelledByAdmin(e) && store.getMeta('bootstrap_progress')) { store.setMeta('migration_cancelled', new Date().toISOString()); throw new BootstrapError('migration_cancelled', '웹 관리 화면에서 원본 PC 전환이 취소되었습니다(기관은 서버 모드). 이 PC 원본은 쓰지 마십시오.', { serverCode: e.code }); } throw e; }
      if (res.part !== part) throw new BootstrapError('bad_response', `서버가 다른 part 를 돌려주었습니다(${part} → ${res.part}).`);
      const rawRows = Array.isArray(res.rows) ? res.rows : [];
      const rows = rawRows.map(r => normalizeRow(part, r));
      if (res.hash) serverHash = res.hash;
      const c = countOf(res.counts, part); if (c != null) serverCount = c;
      if (res.inboxSeq != null) inboxSeq = Math.max(inboxSeq ?? 0, Number(res.inboxSeq));
      const pageHash = hashRows(rawRows);
      const r = store.operation(`bootstrap|${part}|${page}|${pageHash.slice(0, 16)}`, { device: 'server', actor: 'bootstrap', op: 'bootstrap.page', key: part, request: { part, page, hash: pageHash, n: rows.length } }, st => applyRows(st, part, rows));
      if (r.replayed) report.replayedPages++; else report.appliedPages++;
      report.brokenNames += r.result?.broken || 0;
      all.push(...rows); raw.push(...rawRows); pages++;
      store.setMeta('bootstrap_progress', JSON.stringify({ part, page, at: new Date().toISOString() }));
      log(`[이행] ${part} 페이지 ${page + 1}: ${rows.length}건 ${r.replayed ? '(이미 적용됨, 건너뜀)' : '적용'}`);
      if (!res.more) break;
      page++;
    }
    const hash = hashRows(raw); // 서버 규칙: SHA-256(rows.map(JSON.stringify).join('\n')) — 받은 순서·칸 순서 그대로
    report.parts[part] = { received: all.length, pages, serverCount, hash, serverHash };
    report.received[part] = all.length; report.serverCounts[part] = serverCount; report.hashes[part] = hash; report.serverHashes[part] = serverHash;
    if (serverCount == null || serverCount !== all.length) report.mismatches.push({ part, kind: 'count', received: all.length, server: serverCount });
    if (!serverHash || serverHash !== hash) report.mismatches.push({ part, kind: 'hash' });
    const missing = missingInStore(store, part, all);
    if (missing) report.mismatches.push({ part, kind: 'missing_in_db', missing });
    log(`[이행] ${part} 합계 ${all.length}건 (서버 ${serverCount ?? '?'}건) 해시 ${serverHash === hash ? '일치' : '불일치'}${missing ? ` DB 누락 ${missing}건` : ''}`);
  }
  report.inboxSeq = inboxSeq;
  if (report.mismatches.length) throw new BootstrapError('mismatch', `표별 대조 불일치 ${report.mismatches.length}건 — done 을 보내지 않았습니다. 다시 실행하면 이어서 받습니다.`, report);
  if (dryRun) { report.done = false; report.message = '드라이런: 대조까지만 하고 백업·done 은 하지 않았습니다.'; return report; }
  // 대조 통과 → inbox 커서를 서버 seq 에 맞추고 → 백업 → done. 순서가 바뀌면 안 된다(§2-7).
  if (inboxSeq != null) store.advanceInbox(inboxSeq);
  const snapshot = await writeBackup(store, { backupDirectory: backup.backupDirectory, backupKey: backup.backupKey });
  report.backupAt = snapshot.at; report.backupPath = snapshot.path;
  if (store.latestBackup()?.ack_seq < (inboxSeq ?? 0)) throw new BootstrapError('backup_required', '백업이 inbox seq 를 담지 못했습니다.');
  const body = { counts: report.received, hashes: report.hashes, seq: inboxSeq ?? 0, backupAt: snapshot.at };
  return sendDone(store, client, body, report, { resumed: false, log });
}

/** done 전송 → 성공이면 bootstrap_at 기록·표식 삭제. 보내기 전에 표식을 남겨 확정 전 끊김을 다음 실행이 이어 가게 한다. */
async function sendDone(store, client, body, report, { resumed, log }) {
  store.setMeta(DONE_PENDING_META, JSON.stringify({ body, at: new Date().toISOString() }));
  let doneRes;
  try { doneRes = await client.done(body); }
  catch (e) {
    if (cancelledByAdmin(e)) {
      store.setMeta(DONE_PENDING_META, null);
      store.setMeta('migration_cancelled', new Date().toISOString());   // 이 DB 로는 다시 이행하지 않는다(M2)
      throw new BootstrapError('migration_cancelled', '웹 관리 화면에서 원본 PC 전환이 취소되었습니다(기관은 서버 모드). 이 PC 원본은 쓰지 마십시오 — 다시 전환하려면 관리 화면에서 [원본 PC로 전환 시작] 부터 다시 하고, 새 원본 DB 파일로 이행하십시오.', { serverCode: e.code });
    }
    if (DONE_DEFINITELY_NOT_APPLIED.has(e.code)) store.setMeta(DONE_PENDING_META, null); // 서버가 안 바꿨다고 확정 — 처음부터
    // 같은 code 재전송은 승인 코드 만료 전이면 200 {replayed:true}. 만료 뒤 403 PC_MODE_OFF 는 "닿았는지 모름" — 앞서 한 번 보냈거나
    // (재개) 일시 오류 뒤 재시도였다면 추정하지 않고 멈춘다(원본 DB 그대로, done 미표시). 웹에서 모드를 확인하고 --mark-bootstrapped.
    if (e.code === 'PC_MODE_OFF' && (resumed || e.retriedAfterTransient || e.retriedAfterNetworkError)) throw new BootstrapError('done_unconfirmed', 'done 응답을 받지 못한 채 서버가 이미 PC 모드라고 답했습니다(승인 코드 만료). 웹 관리 화면에서 기관 모드가 pc 인지 확인하고, 맞으면 새 승인 코드 없이 이 PC 원본을 그대로 쓰면 됩니다(--mark-bootstrapped).', { serverCode: e.code });
    if (e.code === 'CONTROL_DOWN' || e.code === 'BOOTSTRAP_INCOMPLETE' || e.code === 'NETWORK') throw new BootstrapError('done_retry', `서버가 done 을 아직 확정하지 못했습니다(${e.code}). 잠시 뒤 같은 명령으로 다시 실행하면 받기 없이 done 만 다시 보냅니다.`, { serverCode: e.code });
    throw e;
  }
  if (doneRes.replayed) log('[이행] done 재전송 → 서버가 replayed 로 답함(앞선 요청이 이미 반영됨).');
  report.done = true; report.serverMode = doneRes.mode; report.purgedInterventions = doneRes.purgedInterventions ?? null; report.doneReplayed = !!doneRes.replayed;
  store.transaction(st => {
    st.setMeta('bootstrap_at', new Date().toISOString());
    st.setMeta('bootstrap_counts', JSON.stringify(body.counts));
    st.setMeta(DONE_PENDING_META, null);
    st.audit('bootstrap', 'bootstrap.done', null, { counts: body.counts, seq: body.seq, backupAt: body.backupAt, ...(resumed ? { resumed: true } : {}) });
  });
  log(`[이행] done 전송 완료 — 서버 모드 ${doneRes.mode}, 서버 개입 삭제 ${doneRes.purgedInterventions ?? '?'}건`);
  return report;
}

export { PARTS, keyOf };
export const isStoreError = e => e instanceof StoreError;
