/* agent/src/pc/excel — [폴더 동기화] 공개 API (2026-10-13 excel-pc · 2026-10-14 반려 재작업)
 *
 *   pc-ui(bridge.mjs `POST /bridge/folder-sync`) 가 부르는 것 — store 는 PcStoreExcelAdapter(실제 PcStore 를 감싼 것):
 *     const store = new PcStoreExcelAdapter(pcStore);                      // pcStore = openStore(file, institution)
 *     folderSync({ store, dir, scope, applyInbox, institution })          → { ok:true, plan:null, regenerated } | { ok:true, plan, summary } | { ok:false, code:'SHEET_MISSING'|'FILE_LOCKED'|'FILE_UNREADABLE', message }
 *     applyPlan({ store, dir, plan, deleteIds, choices, acceptFileAsTruth }) → { ok:true, applied:true, replayed, counts, created, files }
 *                                                                           | { ok:false, applied:true, regenerateError:{code,message} }   (저장소엔 반영됨 — 같은 plan 으로 재호출하면 replay 후 재생성만)
 *                                                                           throw FolderSyncError code: NO_PLAN · SNAPSHOT_MISSING · DELETE_NOT_IN_PLAN · FILE_LOCKED   (저장소 미반영)
 *     regenerateFiles({ store, dir, scope, prevSheets })                   → { backupName, counts, scopeRange, files }   (= [내려받기] 전 재생성; FILE_LOCKED·FILE_UNREADABLE throw)
 *     planSummary(plan)                                                    → 부록 F { planId, adds, changes, deletes, rosterDrops, webChanged, bad, snapshotMissing, openInPc }
 *   단독실행(직렬화)은 pc-ui 의 몫이다 — 이 모듈은 재진입을 막지 않는다.
 */
export { folderSync, applyPlan, regenerateFiles, makePlan, remapTmpKeys, readWorkbook, workbookProblem, checkWritable, opsFromPlan, splitWebChanged, splitMemberNoSuspects, planSummary, planIsEmpty, loadXlsx, FolderSyncError, FILES, META } from "./folder-sync.mjs";
export { buildView, snapshotOf, labelOf } from "./view.mjs";
export { PcStoreExcelAdapter, loadPcStore, termCalendarFromStore, newClassId, OUTBOX_KIND, TMP_PREFIX, isTmpMemberNo, roundNoOfDate, roundNoFor } from "./store-adapter.mjs";
