// 동기화 루프 (설계안 §2-3 PC 쪽 순서, §2-9 주기, §8-1 sync-client).
//   1. inbox?wait=20 (운영 07~22 KST) / wait=0 5분(야간) → 2. 사건마다 트랜잭션 반영 → 3. 이관·조회 대행 →
//   4. 백업 스냅숏 → 5. markAcked → ack → 6. 미전송 push(응답 동봉 inbox 도 처리) → 1.
//  - 사건을 받았으면 쉬지 않고 바로 다음 poll. 429 는 Retry-After 만큼, 네트워크 오류는 1→2→4→…→300초 후퇴.
//  - 403 IP_NOT_ALLOWED(기관 접속 IP 고정 · 2026-10-14)는 "등록된 기관 WiFi 가 아님" 상태(state.ipBlocked)로 보이고
//    60초→120→…→300초 후퇴한다(재시도 폭주 없음). 미전송(outbox)·받은편지함 커서는 그대로 — push 가 실패하면 표식이 안 내려가므로
//    WiFi 가 돌아오거나 관리자가 새 IP 를 등록하면 다음 사이클에 그대로 올라간다(데이터 유실 0).
//  - 저장소를 만지는 일은 전부 withLock 안(단독실행). 롱폴 대기 자체는 잠금 밖 — PC 화면·폴더 동기화가 20초를 기다리지 않게.
//  - ack 순서 강제: markAcked 가 백업 없이는 던지므로(backup_required) 백업 실패 = ack 없음.
import { AsyncLocalStorage } from 'node:async_hooks';
import { kstToday } from '../store/index.mjs';
import { applyEvents, answerInterventionQuery, decidePendingDelete as decideDeleteRaw } from './apply.mjs';
import { processHandover, resolveUnsynced } from './handover.mjs';
import { resolveConflictWithWeb as resolveWebRaw } from './resolve.mjs';
import { checkRetention, commitRetention, retentionBlockers } from './retention.mjs';
import { createApi, SyncHttpError, SyncNetworkError } from './http.mjs';

const KIND_TO_SYNC = { 'attendance.set': 'attendance', 'attendance.clear': 'attendance', 'attendance.restore': 'attendance', 'pending.keep': 'attendance', 'roster.upsert': 'enrollment', 'roster.remove': 'enrollment', 'class.upsert': 'class', 'class.end': 'class', 'member.new': 'member' };

/** 기관 접속 IP 고정에 막혔는가(서버 403 {code:'IP_NOT_ALLOWED'}). */
export const isIpBlocked = e => e instanceof SyncHttpError && e.status === 403 && e.code === 'IP_NOT_ALLOWED';
export const IP_BLOCKED_TEXT = '등록된 기관 WiFi 가 아닙니다 — 이 PC 를 기관 WiFi 에 연결하거나, 기관 관리자에게 웹 관리 › 보안 › [접속 IP 고정]에 지금 주소를 추가해 달라고 하세요. 미전송 내용은 이 PC 에 그대로 보관됩니다.';

export function kstHour(date) { return Number(new Date(date.getTime() + 9 * 3600e3).toISOString().slice(11, 13)); }

/**
 * @param {object} o
 * @param {import('../store/database.mjs').PcStore} o.store
 * @param {{backupNow:()=>Promise<{at,dbHash,ackSeq}>, state?:object}} o.backup  createBackupManager 결과
 * @param {object} [o.api]  createApi 결과(없으면 server/syncKey/pcInstallId/fetch 로 만든다)
 */
export function createSyncClient({ store, backup, api = null, server, syncKey, pcInstallId, fetch, now = () => new Date(), hooks = {},
  longPollSeconds = 20, nightIntervalMs = 5 * 60e3, minBackoffMs = 1000, maxBackoffMs = 5 * 60e3, minPollGapMs = 1000, operatingHours = [7, 22],
  limit = 500, autoRetentionCheck = true, ipBlockedBackoffMs = 60e3, log = console } = {}) {
  if (!store) throw new Error('store 가 필요합니다.');
  if (!backup?.backupNow) throw new Error('backup(createBackupManager) 이 필요합니다.');
  api = api || createApi({ server, syncKey, pcInstallId, fetch });

  // ── 단독실행 (operations.mjs 의 단독실행과 같은 꼴, 이 클라이언트 전용 큐) ─────
  const als = new AsyncLocalStorage(); let queue = Promise.resolve(); const token = Symbol('sync-lock');
  const withLock = fn => {
    if (als.getStore() === token) return Promise.resolve().then(fn);
    const task = queue.then(() => als.run(token, fn));
    queue = task.catch(() => {});
    return task;
  };

  const state = { running: false, mode: null, lastPollAt: null, lastAckAt: null, lastPushAt: null, lastError: null, backoffMs: 0, rateLimitedUntil: null,
    ipBlocked: null,
    events: { applied: 0, replayed: 0, skipped: 0 }, queriesAnswered: 0, pushed: { applied: 0, duplicate: 0, rejected: 0 }, retention: null, handovers: {}, analysisRequests: [] };
  let abort = null, loopTask = null, sleeper = null, retentionCheckedDay = null;
  const answered = new Set();
  const iso = () => now().toISOString();
  const isDay = () => { const h = kstHour(now()); return h >= operatingHours[0] && h < operatingHours[1]; };
  const sleep = ms => new Promise(r => { const t = setTimeout(() => { sleeper = null; r(); }, ms); t.unref?.(); sleeper = () => { clearTimeout(t); sleeper = null; r(); }; });
  const wake = () => sleeper?.();
  const signal = () => abort?.signal;

  // ── ack: 반영 → 백업 → markAcked → POST /api/pc/ack ───────────────────────
  //  markAcked(로컬) 뒤 서버 ack 가 실패(409 ACK_AHEAD·네트워크)하면 로컬 커서는 이미 acked 라 "새 사건이 없으면 다시 안 보내는"
  //  구멍이 있었다 → 서버가 확인하지 못한 ack 를 ackRetry 에 들고 있다가 다음 사이클에 **같은 upTo** 로 다시 보낸다(새 사건이
  //  생기면 더 큰 upTo 가 대신한다). 서버 ack 는 MAX(last_ack_seq, upTo) 라 재전송해도 안전하다.
  let ackRetry = null;
  async function ackPending() {
    const cur = store.inboxCursor();
    let acked;
    if (cur.last_seq > cur.acked_seq) {
      try { await backup.backupNow(); acked = store.markAcked(cur.last_seq); }
      catch (e) {
        if (e?.code === 'backup_required') { await backup.backupNow(); acked = store.markAcked(cur.last_seq); } // 겹친 스냅숏이 이전 seq 였던 경우 한 번 더
        else throw e;
      }
    } else if (ackRetry) acked = ackRetry;
    else return null;
    ackRetry = acked;
    const r = await api.ack({ upTo: acked.ackedSeq, backupAt: acked.backupAt, dbHash: acked.dbHash }, { signal: signal() });
    if (ackRetry === acked) ackRetry = null;
    state.lastAckAt = iso(); state.ackRetry = null;
    hooks.onAck?.({ upTo: acked.ackedSeq, response: r });
    return r;
  }
  /** 사이클 첫머리의 ack: 서버가 거절(409 등)해도 push·inbox 는 계속 돈다 — inbox 를 받아야 서버 delivered_seq 가 따라와
      ACK_AHEAD 가 풀린다. 재전송은 다음 사이클. 네트워크 오류·백업 실패는 그대로 던진다(후퇴·ack 순서 강제). */
  async function ackLeading() {
    try { await ackPending(); }
    catch (e) {
      if (!(e instanceof SyncHttpError) || e.status === 429) throw e;
      state.ackRetry = { upTo: ackRetry?.ackedSeq ?? null, code: e.code || e.status, at: iso() };
      log.warn?.(`[ack] 서버가 받지 않음(${e.code || e.status}) — 다음 사이클에 같은 upTo 로 다시 보냅니다.`);
    }
  }

  // ── 조회 대행 답 ────────────────────────────────────────────────────────
  async function answerQueries(list) {
    for (const q of list || []) {
      if (!q?.id || answered.has(q.id)) continue;
      if ((q.kind || 'interventions') !== 'interventions') { log.warn?.(`[대행] 모르는 조회 종류 ${q.kind}`); continue; }
      try {
        await api.reply({ queryId: q.id, payload: answerInterventionQuery(store, q.params || {}) }, { signal: signal() });
        answered.add(q.id); if (answered.size > 2000) answered.delete(answered.values().next().value);
        state.queriesAnswered++;
      } catch (e) { log.warn?.(`[대행] 답 전송 실패 ${q.id}: ${e.message}`); }
    }
  }

  // ── push: 미전송 전부(200 씩) ─────────────────────────────────────────
  //  ★ C1 순서(2026-10-14 종단 검수 4b·4d): 서버는 push 를 받은 시점에 PC 값을 적용한다 → 그보다 **앞선** 웹 사건(seq ≤ 응답 headSeq)은
  //    PC 값에 진 것이다. 그 사건들을 markPushed **전에**(미전송 표식이 살아 있어 apply.mjs 의 C1 가드가 PC 값을 지키고 충돌을 남길 때)
  //    반영한다. 예전엔 markPushed 뒤 동봉 inbox 를 반영해 가드가 비어 있었고, PC 원본이 자기 수정을 잃었다(서버엔 PC 값).
  //  ★ 임시 번호(tmp-) 키 작업은 member.new 로 번호가 확정되고 키가 바뀐 뒤에 보낸다(같은 묶음이면 서버가 tmp 를 거절).
  //  ★ 서버가 거절(rejected)한 작업은 표식만 내리고 묻지 않는다 — conflicts 에 'push.rejected'(chosen null)로 남겨 PC 화면 [충돌]과
  //    상태(pushRejectedOpen)에 보이고, 행의 dirty 는 그대로라 수업 이관이 그 행을 덮지 못한다(handover.mjs).
  const hasTmpKey = key => String(key ?? '').split('|').some(k => k.startsWith('tmp-'));
  async function pushPending() {
    let total = 0;
    for (let round = 0; round < 50; round++) {
      const ops = store.pendingOutbox(1000).filter(o => o.kind === 'member.new' || !hasTmpKey(o.key)).slice(0, 200);
      if (!ops.length) break;
      const body = { ops: ops.map(o => ({ opId: o.op_id, kind: o.kind, key: o.key, baseRev: o.base_rev, payload: o.payload })), after: store.inboxCursor().last_seq };
      const res = await api.push(body, { signal: signal() });
      state.lastPushAt = iso();
      const okStatus = r => r.status === 'applied' || r.status === 'duplicate';
      // ① 번호 확정 먼저 — 동봉 inbox 에 서버가 만든 정식 번호의 roster 사건이 섞여 오므로, 그보다 먼저 tmp → 정식 번호로 옮긴다
      //   (거꾸로면 정식 번호 행이 먼저 생겨 assignMemberNo 가 'merge' 로 갈라지고 tmp 행이 남는다).
      store.transaction(st => {
        for (const r of res.results || []) {
          if (!okStatus(r) || !r.assigned?.tmpKey || !r.assigned?.memberNo || !st.getMember(r.assigned.tmpKey)) continue;
          st.assignMemberNo(r.assigned.tmpKey, r.assigned.memberNo, { onExisting: 'merge', actor: 'server' });
          st.remapOutboxKey(r.assigned.tmpKey, r.assigned.memberNo); // 미뤄 둔 tmp 키 작업(이름·출결·등록)을 정식 번호로
        }
      });
      // ② 동봉 inbox(push 시점까지의 웹 사건) — 미전송 표식이 살아 있을 때.
      //    ★ 서버가 op 마다 appliedAtSeq(그 op 를 반영한 batch 안의 사건 머리)를 주면: 같은 키의 웹 사건 중 seq > appliedAtSeq 는
      //      PC 값이 적용된 **뒤에** 생긴 것(웹이 최신)이다 → 그 키의 표식을 먼저 내리고(release) 정상 반영한다(2026-10-14 재검수 4e).
      //      appliedAtSeq 가 없으면(옛 서버) 현행대로 전부 C1 가드.
      const released = new Set();
      const appliedAt = new Map();
      for (const r of res.results || []) {
        const op = ops.find(o => o.op_id === r.opId);
        if (op && okStatus(r) && Number.isInteger(r.appliedAtSeq)) appliedAt.set(op.key, Math.max(appliedAt.get(op.key) ?? -Infinity, r.appliedAtSeq)); // 그 키의 **마지막** 작업 경계 — 작업들 사이에 낀 웹 사건은 PC 후속 작업이 이긴 것(C1 충돌로 기록)
      }
      const release = key => {
        if (released.has(key)) return; released.add(key);
        store.transaction(st => { for (const o of ops) if (o.key === key) { const r = (res.results || []).find(x => x.opId === o.op_id); if (r && okStatus(r)) { st.markPushed(o.op_id, r); const kind = KIND_TO_SYNC[o.kind]; if (kind) { try { st.markSynced(kind, key, r.serverRev ?? null); } catch { /* */ } } } } });
      };
      const pre = await applyInboxBeforeMark(res.inbox, { appliedAt, release });
      // ③ 표식 내리기
      store.transaction(st => {
        for (const r of res.results || []) {
          const op = ops.find(o => o.op_id === r.opId); if (!op) continue;
          if (released.has(op.key) && okStatus(r)) { state.pushed[r.status]++; continue; } // 웹 최신 값이 이미 들어옴 — 서버 시각으로 덮지 않는다
          st.markPushed(op.op_id, r);
          if (okStatus(r)) {
            state.pushed[r.status]++;
            let key = op.key;
            if (r.assigned?.tmpKey && key === r.assigned.tmpKey && r.assigned.memberNo) key = r.assigned.memberNo;
            const kind = KIND_TO_SYNC[op.kind];
            // 출결은 서버가 적은 기록 시각·기록자로 PC 행을 맞춘다 — 이관·정리 해시가 recordedAt·recordedBy 를 포함한다.
            const stamp = kind === 'attendance' && r.recordedAt ? { recordedAt: r.recordedAt, recordedBy: r.recordedBy ?? null } : null;
            if (kind) { try { st.markSynced(kind, key, r.serverRev ?? null, stamp); } catch { /* 키 모양이 다른 종류 — 표식만 생략 */ } }
          } else {
            state.pushed.rejected++;
            st.recordConflict({ key: op.key, field: 'push.rejected', pcValue: { kind: op.kind, ...(op.payload || {}) }, webValue: r.code || r.status, chosen: null, at: iso() });
            st.audit('server', 'push.rejected', op.key, { opId: op.op_id, kind: op.kind, code: r.code || r.status, error: r.error || null });
            log.warn?.(`[push] 거절 ${op.kind} ${op.key}: ${r.code || r.status}`);
          }
        }
        // 응답에 없는 op 는 그대로 남는다(다음 push).
      });
      total += ops.length;
      if (pre) await finishInbox(pre.ctx, pre.queries, pre.error, { ackNow: false });
      if ((res.results || []).length === 0) break; // 서버가 아무것도 처리하지 않았다 — 무한 반복 방지
    }
    return total;
  }

  /** push 응답 동봉 inbox(+ 잘렸으면 headSeq 까지 이어 받기)를 markPushed 전에 반영. 이관·대행·ack 는 finishInbox 가 나중에. */
  async function applyInboxBeforeMark(inbox, { appliedAt = new Map(), release = () => {} } = {}) {
    if (!inbox) return null;
    const ctx = newCtx(), queries = [...(inbox.queries || [])];
    const firstHead = Number(inbox.headSeq ?? 0); // 이어 받기는 첫 응답의 머리까지만 — 그 뒤 사건은 다음 사이클(표식 내린 뒤)에
    let cur = inbox, error = null;
    for (let guard = 0; guard < 20; guard++) {
      const events = (cur.events || []).filter(e => e.seq <= firstHead || !firstHead);
      for (const e of events) if (e.origin !== 'pc' && appliedAt.has(e.key) && e.seq > appliedAt.get(e.key)) release(e.key);
      const r = applyInboxEvents({ ...cur, events }, ctx);
      if (r.error) { error = r.error; break; }
      const got = events.length;
      if (!got || firstHead <= store.inboxCursor().last_seq) break;
      cur = await api.inbox({ after: store.inboxCursor().last_seq, wait: 0, limit }, { signal: signal() });
      state.lastPollAt = iso();
      queries.push(...(cur.queries || []));
    }
    return { ctx, queries, error };
  }

  // ── inbox 처리: 반영 → 이관 → 대행 → ack ───────────────────────────────
  const newCtx = () => ({ now: iso, today: () => kstToday(now().getTime()), queries: [], after: [] });
  function applyInboxEvents(res, ctx) {
    const r = applyEvents(store, res.events || [], ctx);
    state.events.applied += r.applied; state.events.replayed += r.replayed; state.events.skipped += r.skipped;
    if (r.applied || r.replayed) hooks.onEvents?.(r.results);
    return r;
  }
  async function finishInbox(ctx, queries, error, { ackNow }) {
    for (const a of ctx.after.splice(0)) { state.analysisRequests.push(a); hooks.onAnalysisRequest?.(a); }
    await processHandovers();
    await answerQueries([...(queries || []), ...ctx.queries]);
    if (error) throw error; // 커서는 실패한 사건 앞에 멈춰 있다. 반영된 것까지는 아래 ack 가 다음 사이클에 처리한다.
    if (ackNow) await ackPending();
  }
  async function handleInbox(res, { ackNow = true } = {}) {
    const ctx = newCtx();
    const r = applyInboxEvents(res, ctx);
    await finishInbox(ctx, res.queries || [], r.error, { ackNow });
    return (res.events || []).length;
  }

  async function processHandovers() {
    for (const h of store.listHandovers({ pendingOnly: true })) {
      if (h.status === 'mismatch') continue; // 사람이 본 뒤 retryHandover 로
      try {
        const r = await processHandover({ api, store, backup, classId: h.class_id, pushFirst: pushPending, now: iso, signal: signal(), log });
        state.handovers[h.class_id] = { status: r.status, at: iso(), reason: r.reason ?? null };
        hooks.onHandover?.({ classId: h.class_id, ...r });
      } catch (e) { state.handovers[h.class_id] = { status: 'error', at: iso(), error: e.message }; if (!(e instanceof SyncHttpError) && !(e instanceof SyncNetworkError)) throw e; log.warn?.(`[이관] ${h.class_id}: ${e.message}`); }
    }
  }

  async function maybeRetention() {
    if (!autoRetentionCheck || !isDay()) return;
    const day = kstToday(now().getTime());
    if (retentionCheckedDay === day) return;
    retentionCheckedDay = day;
    try { await checkRetentionNow(); } catch (e) { state.retention = { ...(state.retention || {}), error: e.message, checkedAt: iso() }; }
  }

  /** 한 사이클: (ack 잔여) → push → inbox → 처리. 반환 받은 사건 수. */
  async function cycle({ wait }) {
    await withLock(async () => { await ackLeading(); await pushPending(); });
    const after = store.inboxCursor().last_seq;
    const res = await api.inbox({ after, wait, limit }, { signal: signal() });
    state.lastPollAt = iso();
    const n = await withLock(() => handleInbox(res));
    await withLock(maybeRetention);
    return n;
  }

  async function loop() {
    let backoff = 0, ipBackoff = 0;
    while (state.running) {
      const day = isDay(); state.mode = day ? 'day' : 'night';
      const started = Date.now();
      try {
        const n = await cycle({ wait: day ? longPollSeconds : 0 });
        backoff = 0; ipBackoff = 0; state.backoffMs = 0; state.lastError = null; state.ipBlocked = null;
        if (!state.running) break;
        if (n > 0) continue;                                    // 저장·제출 사건을 받았으면 즉시 다음 poll
        if (!day) await sleep(nightIntervalMs);
        else if (Date.now() - started < minPollGapMs) await sleep(minPollGapMs); // 서버가 즉시 돌려주면 과속 방지
      } catch (e) {
        if (!state.running) break;
        if (e instanceof SyncHttpError && e.status === 429) {
          const ms = (e.retryAfter || 60) * 1000;
          state.rateLimitedUntil = new Date(now().getTime() + ms).toISOString(); state.lastError = `서버가 잠시 늦추라고 합니다(${e.retryAfter || 60}초)`;
          await sleep(ms); state.rateLimitedUntil = null; continue;
        }
        if (isIpBlocked(e)) {
          // 기관 접속 IP 고정 — 이 PC 의 인터넷 주소가 기관 허용 목록에 없다. 빨리 다시 두드려도 풀리지 않으므로 길게 쉰다.
          ipBackoff = Math.min(Math.max(ipBackoff * 2, ipBlockedBackoffMs), Math.max(maxBackoffMs, ipBlockedBackoffMs));
          state.backoffMs = ipBackoff;
          if (!state.ipBlocked) log.warn?.('[동기화] 등록된 기관 WiFi 가 아닙니다(403 IP_NOT_ALLOWED) — 미전송은 PC 에 보관하고 잠시 뒤 다시 확인합니다.');
          state.ipBlocked = { since: state.ipBlocked?.since || iso(), retryAt: new Date(now().getTime() + ipBackoff).toISOString(), message: e.message };
          state.lastError = IP_BLOCKED_TEXT;
          await sleep(ipBackoff); continue;
        }
        backoff = Math.min(Math.max(backoff * 2, minBackoffMs), maxBackoffMs); state.backoffMs = backoff;
        state.lastError = e instanceof SyncNetworkError ? `서버에 연결하지 못했습니다: ${e.message}` : e.message;
        if (!(e instanceof SyncNetworkError)) log.error?.(`[동기화] ${e.message}`);
        await sleep(backoff);
      }
    }
    state.mode = null;
  }

  // ── 공개 API (pc-ui 용) ────────────────────────────────────────────────
  function start() { if (state.running) return loopTask; state.running = true; abort = new AbortController(); loopTask = loop().catch(e => { state.lastError = e.message; }); return loopTask; }
  async function stop() { state.running = false; abort?.abort(new Error('stop')); wake(); await loopTask; loopTask = null; }
  /** 지금 한 번(롱폴 대기 없이): ack 잔여 → push → inbox(wait=0) → 처리. 루프가 돌고 있어도 안전(중복 seq 는 건너뛴다). */
  const syncNow = () => cycle({ wait: 0 }).then(n => { wake(); return n; });
  /** 받기만(롱폴 없이): 받은편지함 반영. ack 실패는 경고로만(다음 사이클에 같은 upTo 재전송). [폴더 동기화] ① 용. */
  const pullNow = () => withLock(async () => {
    const res = await api.inbox({ after: store.inboxCursor().last_seq, wait: 0, limit }, { signal: signal() });
    state.lastPollAt = iso();
    const n = await handleInbox(res, { ackNow: false });
    await ackPending().catch(e => log.warn?.(`[ack] 실패(다음 사이클에서 다시): ${e.message}`));
    return n;
  });
  /** PC 화면 [저장]·[폴더 동기화] 직후 — 미전송을 즉시 올린다. */
  const pushNow = () => withLock(pushPending);
  const ackNow = () => withLock(ackPending);
  const checkRetentionNow = () => withLock(async () => { const r = await checkRetention({ api, store, now: iso, signal: signal() }); state.retention = r ? { ...r, blockers: retentionBlockers(store, { now: iso }) } : { ok: false, buckets: [], checkedAt: iso(), empty: true }; return state.retention; });
  /** 사람이 [서버에서 정리] 를 눌렀을 때. proposalId 는 status().retention.proposalId 와 같아야 한다. */
  const confirmRetention = proposalId => withLock(async () => {
    const checked = state.retention;
    if (!checked?.proposalId || checked.proposalId !== proposalId) throw Object.assign(new Error('대조한 제안이 아닙니다. 다시 대조해 주세요.'), { code: 'RETENTION_STALE' });
    try {
      const r = await commitRetention({ api, store, backup, checked, now: iso, signal: signal() });
      state.retention = null; return r;
    } catch (e) {
      // 서버가 거절한 제안은 더 쓸 수 없다 — 상태에 사유를 남기고 다시 대조하게 한다(window-moved 는 같은 날 다시 제안받으면 된다).
      if (e.code && e.code !== 'RETENTION_BLOCKED') state.retention = { ...(state.retention || {}), ok: false, rejected: { code: e.code, reason: e.reason ?? null, at: iso() } };
      throw e;
    }
  });
  const decideDelete = (key, decision) => withLock(async () => { const r = decideDeleteRaw(store, key, decision, { now: iso }); if (decision === 'keep') await pushPending().catch(e => log.warn?.(`[삭제대기] 되살림 push 실패(다음 push 에서): ${e.message}`)); return r; });
  /** 충돌에서 [웹 값으로] — 원본에 PC 변경으로 적용 + outbox, 그리고 바로 올려 본다(실패해도 outbox 에 남아 다음 push). */
  const resolveConflictWithWeb = id => withLock(async () => { const r = resolveWebRaw(store, id, { now: iso }); if (r.outbox) await pushPending().catch(e => log.warn?.(`[충돌] 웹 값 push 실패(다음 push 에서): ${e.message}`)); return r; });
  /** 이관을 막은 PC 미확정 칸 하나를 사람이 푼다: 'pc'(다시 올리기 → 바로 push) | 'server'(서버 값 받기). 남은 칸이 없으면 이관을 자동으로 다시 돈다. */
  const resolveHandoverUnsynced = (classId, key, choice) => withLock(async () => {
    const r = resolveUnsynced(store, classId, key, choice, { now: iso });
    if (r.outbox) await pushPending().catch(e => log.warn?.(`[이관] 다시 올리기 push 실패(다음 push 에서): ${e.message}`));
    if (r.remaining === 0) { store.upsertHandover({ classId, status: 'pending' }); await processHandovers(); }
    return { ...r, handover: store.getHandover(classId)?.status ?? null, result: state.handovers[classId] ?? null };
  });
  const retryHandover = classId => withLock(async () => { const h = store.getHandover(classId); if (!h) throw new Error('이관 기록이 없습니다.'); store.upsertHandover({ classId, status: 'pending' }); await processHandovers(); return state.handovers[classId]; });
  const answerQuery = q => withLock(() => answerQueries([q]));
  function status() {
    if (!store.isOpen) return { ...state, closed: true }; // 종료 중(저장소 close 뒤) 화면 폴링이 와도 예외 대신
    const cur = store.inboxCursor();
    const conflicts = store.listConflicts({ limit: 500 });
    return { ...state, cursor: cur, inboxUnacked: cur.last_seq - cur.acked_seq, outboxPending: store.pendingOutbox(500).length, conflicts: conflicts.length, conflictsOpen: conflicts.filter(c => c.chosen == null).length,
      pushRejectedOpen: conflicts.filter(c => c.field === 'push.rejected' && c.chosen == null).length,
      pendingDeletes: store.listPendingDeletes().length, handoversPending: store.listHandovers({ pendingOnly: true }).length, backup: backup.state ? { ...backup.state } : null, day: isDay() };
  }
  return { start, stop, status, syncNow, pullNow, pushNow, ackNow, withLock, checkRetention: checkRetentionNow, confirmRetention, decideDelete, resolveConflictWithWeb, resolveHandoverUnsynced, retryHandover, answerQuery, api, _internal: { handleInbox, pushPending, ackPending, isDay } };
}
