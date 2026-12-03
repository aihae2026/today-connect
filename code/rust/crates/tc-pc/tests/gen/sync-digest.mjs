// tests/data/sync/digest.json 생성기 — JS PC 저장소(openStore)에 같은 행을 넣고 handoverDigest·retentionDatedDigest 를 기록한다.
// 실행(w15-rust 루트에서): node rust/crates/tc-pc/tests/gen/sync-digest.mjs > rust/crates/tc-pc/tests/data/sync/digest.json
// Rust 쪽(tests/sync_loop.rs digest_matches_js)은 같은 연산을 PcStore 에 하고 결과를 비교한다.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const { openStore } = await import(path.join(ROOT, 'agent/src/pc/store/index.mjs'));
const { handoverDigest, retentionDatedDigest } = await import(path.join(ROOT, 'agent/src/pc/sync/apply.mjs'));
const store = openStore(':memory:', 'yh');
store.upsertClass({ id: 'c1', name: '수업A' }, { source: 'bootstrap' });
for (const [no, name, broken] of [['0003', '셋', 0], ['0001', '가상회원', 0], ['0002', '(이름 확인 필요)', 1]]) store.upsertMember({ memberNo: no, name, nameBroken: broken }, { source: 'bootstrap' });
store.upsertEnrollment({ classId: 'c1', memberNo: '0003', status: 'waiting' }, { source: 'bootstrap' });
store.upsertEnrollment({ classId: 'c1', memberNo: '0001', status: 'active' }, { source: 'bootstrap' });
store.upsertEnrollment({ classId: 'c1', memberNo: '0002', status: 'inactive' }, { source: 'bootstrap' });
const att = [
  { memberNo: '0001', roundNo: 2, sessionDate: '2026-05-17', status: '결석', recordedAt: 't2', recordedBy: 'web' },
  { memberNo: '0001', roundNo: 1, sessionDate: '2026-05-10', status: '출석', recordedAt: 't1', recordedBy: null },
  { memberNo: '0003', roundNo: null, sessionDate: '2026-05-10', status: null, recordedAt: 't0', recordedBy: 'web' },
  { memberNo: '0002', roundNo: 1, sessionDate: '2026-06-01', status: '공결', recordedAt: 't9', recordedBy: 'web' },
];
for (const r of att) store.setAttendance({ classId: 'c1', ...r }, { source: 'web' });
store.setAttendance({ classId: 'c1', memberNo: '0003', sessionDate: '2026-05-11', status: '출석', recordedAt: 'tz' }, { source: 'web' });
store.clearAttendance({ classId: 'c1', memberNo: '0003', sessionDate: '2026-05-11' });
for (const n of [{ memberNo: '0003', sessionDate: '2026-05-10', submittedAt: 'n1', method: 'web' }, { memberNo: '0001', sessionDate: '2026-05-17', submittedAt: null, method: null }]) store.upsertAbsenceNotice({ classId: 'c1', ...n });
const h = handoverDigest(store, 'c1'), may = retentionDatedDigest(store, 'c1', '2026-05'), jul = retentionDatedDigest(store, 'c1', '2026-07');
process.stdout.write(JSON.stringify({ handover: h, may, jul }, null, 1) + '\n');
