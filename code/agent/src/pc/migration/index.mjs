// 초기 이행 공개 API (설계 §4·§8-1 migration). CLI 는 scripts/migrate-to-pc-original.mjs.
export { PARTS, KEY, keyOf, normalizeRow, hashRows, rowsText, partHash, countOf, NAME_BROKEN } from './contract.mjs';
export { createBootstrapClient, ServerError, DONE_RETRYABLE } from './client.mjs';
export { runBootstrap, applyRows, missingInStore, BootstrapError, pendingDone, DONE_PENDING_META } from './bootstrap.mjs';
export { importLegacyCsv, writeReviewFiles, applyReview, fingerprintFolder, createResolver, CSV_FILES, REVIEW_FILES } from './csv.mjs';
export { importV1, fileHash } from './v1.mjs';
export { createFakeServer } from './fake-server.mjs';
