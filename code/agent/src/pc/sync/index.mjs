// sync-client 공개 API (설계안 §8-1). pc-ui·excel-pc·analysis-adapt 는 이 파일만 import 한다.
//   const sync = createSyncClient({ store, backup, server, syncKey, pcInstallId });
//   sync.start(); sync.status(); await sync.syncNow(); await sync.pushNow(); await sync.stop();
//   sync.withLock(fn)              — 폴더 동기화 등 저장소를 만지는 일을 동기화와 겹치지 않게
//   sync.resolveConflictWithWeb(conflictId) — 충돌에서 웹 값을 골랐을 때 PC 원본에 적용 + outbox(+ 바로 push 시도)
//   sync.decideDelete(key, 'delete'|'keep'), sync.checkRetention(), sync.confirmRetention(proposalId), sync.retryHandover(classId)
export { createSyncClient, kstHour, isIpBlocked, IP_BLOCKED_TEXT } from './client.mjs';
export { createApi, SyncHttpError, SyncNetworkError } from './http.mjs';
export { applyEvent, applyEvents, decidePendingDelete, answerInterventionQuery, HANDLERS, rowsText, sha256Text, hashParts, hashRows, handoverDigest, handoverHashOf, retentionDatedDigest, retentionDatedHashOf, ATTENDANCE_ROW, NOTICE_ROW, HANDOVER_ENROLLMENT_ROW } from './apply.mjs';
export { processHandover, resolveUnsynced, unsyncedRows } from './handover.mjs';
export { resolveConflictWithWeb } from './resolve.mjs';
export { checkRetention, commitRetention, retentionBlockers } from './retention.mjs';
export { 개입집합from저장소 } from './interventions.mjs';
