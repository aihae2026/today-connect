// 서버 ↔ 에이전트 공통 순수 계산 벡터 생성기 (rust/spec/pc.md §15).
//   node rust/golden/gen/shared-vectors.mjs   (w15-rust 에서)
// 에이전트(JS) 함수와 서버(worker) 함수를 **둘 다** 불러 같은 값인지 단언한 뒤 JSON [{name,input,output}] 으로 쓴다.
// 데이터는 전부 가짜(회원번호 9xxxx, 이름 없음).
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(ROOT, 'rust/golden/data/shared');
const imp = p => import(path.join(ROOT, p));

const agentContract = await imp('agent/src/pc/migration/contract.mjs');
const agentApply = await imp('agent/src/pc/sync/apply.mjs');
const agentRounds = await imp('agent/src/pc/rounds.mjs');
const agentSubmit = await imp('agent/src/pc/analysis/submit.mjs');
const agentSched = await imp('agent/src/pc/app/analysis-schedule.mjs');
const srvQ = await imp('backend-base/worker/src/pc-queries.js');
/* attendance.js 는 auth.js(jose) 를 끌어온다 — 회차 공식 부분만 원문에서 잘라 평가한다(서버 원문 그대로). */
const attSrc = fs.readFileSync(path.join(ROOT, 'backend-base/worker/src/attendance.js'), 'utf8');
const attFn = attSrc.match(/const ROUND_EPOCH_UTC[\s\S]*?\nexport function roundNoOfDate[\s\S]*?\n}\n/)[0];
const srvAtt = await import('data:text/javascript,' + encodeURIComponent(attFn));
const srvSched = await imp('backend-base/worker/src/schedule.js');
const srvProj = await imp('backend-base/worker/src/analysis-projection.js');
const X = createRequire(import.meta.url)(path.join(ROOT, 'deploy/tc-xlsx.js'));

const write = (name, arr) => { fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, name), JSON.stringify(arr, null, 1) + '\n'); console.log(`${name}: ${arr.length}`); };

// ── contract-hash ───────────────────────────────────────────────────
const hashCases = [
  ['empty', []],
  ['one-class', [{ id: 'c1', name: '가짜 노래교실', term: null, day: '월', recurrence: 'weekly', anchorDate: null, time: '10:00', startTime: null, endTime: null, place: '1층', tch: '강사A', mgr: null, cap: 12, enr: 2, wait: 0, rowVersion: '2026-09-01 00:00:00' }]],
  ['members-unicode', [{ memberNo: '90001', name: '홍길동' }, { memberNo: '90002', name: '(이름 확인 필요)', nameBroken: true }]],
  ['attendance-nulls', [{ classId: 'c1', memberNo: '90001', roundNo: 36, sessionDate: '2026-09-07', status: '출석', recordedAt: '2026-09-07T01:00:00.000Z', recordedBy: 'tch@example.invalid' }, { classId: 'c1', memberNo: '90002', roundNo: 36, sessionDate: '2026-09-07', status: null, recordedAt: null, recordedBy: null }]],
  ['escapes', [{ s: 'a"b\\c\nd e', n: 1.5, z: 0, neg: -3, big: 12345678901, t: true, f: false }]],
  ['terms-row', [{ terms: [{ id: 't1', name: '2026 가을', start: '2026-09-01', end: '2026-12-31', sort: 0 }], classTerms: [], breaks: [{ id: 7, scope: 'term', ownerId: 't1', name: '추석', start: '2026-09-24', end: '2026-09-27', sort: 0 }] }]],
];
const contract = [];
for (const [name, rows] of hashCases) {
  const a = agentContract.hashRows(rows), b = agentApply.hashRows(rows), s = await srvQ.hashRows(rows);
  assert.equal(a, s, name); assert.equal(b, s, name);
  contract.push({ name, input: { rows }, output: { text: agentContract.rowsText(rows), hash: s } });
}
write('contract-hash.json', contract);

// ── handover / retention hash (hashParts) ───────────────────────────
const enr = [{ memberNo: '90001', name: '홍길동', status: 'active' }, { memberNo: '90002', name: '김가짜', status: 'inactive', nameBroken: true }].map(agentApply.HANDOVER_ENROLLMENT_ROW);
const att = agentApply.sortHandoverAttendance([
  { memberNo: '90002', roundNo: 36, sessionDate: '2026-09-07', status: '결석', recordedAt: '2026-09-07T01:00:00.000Z', recordedBy: 'a@example.invalid' },
  { memberNo: '90001', roundNo: 37, sessionDate: '2026-09-14', status: '출석' },
  { memberNo: '90001', roundNo: 36, sessionDate: '2026-09-07', status: null },
].map(agentApply.ATTENDANCE_ROW));
const not = [{ memberNo: '90002', sessionDate: '2026-09-07', submittedAt: '2026-09-06T23:00:00.000Z', method: 'phone' }].map(agentApply.NOTICE_ROW);
const handover = [];
for (const [name, parts] of [['all-empty', { enrollments: [], attendance: [], notices: [] }], ['typical', { enrollments: enr, attendance: att, notices: not }], ['only-attendance', { enrollments: [], attendance: att, notices: [] }]]) {
  const h = agentApply.handoverHashOf(parts);
  const s = await srvQ.sha256Hex([srvQ.rowsText(parts.enrollments), srvQ.rowsText(parts.attendance), srvQ.rowsText(parts.notices)].join('\n'));
  assert.equal(h, s, name);
  handover.push({ name, input: parts, output: { hash: h } });
}
// 정렬 규칙 벡터
handover.push({ name: 'sort-handover-attendance', input: { fn: 'sortHandoverAttendance', rows: [...att].reverse() }, output: agentApply.sortHandoverAttendance([...att].reverse()) });
handover.push({ name: 'sort-retention-attendance', input: { fn: 'sortRetentionAttendance', rows: att }, output: agentApply.sortRetentionAttendance(att) });
handover.push({ name: 'retention-dated-hash', input: { attendance: agentApply.sortRetentionAttendance(att), notices: not }, output: { hash: agentApply.retentionDatedHashOf({ attendance: agentApply.sortRetentionAttendance(att), notices: not }) } });
write('handover-hash.json', handover);

// ── rounds ──────────────────────────────────────────────────────────
const rounds = [];
for (const [d, rec] of [['2026-01-01', 'weekly'], ['2026-01-07', 'weekly'], ['2026-01-08', 'weekly'], ['2026-09-07', 'weekly'], ['2026-09-07', 'biweekly'], ['2026-09-21', 'biweekly'], ['2025-12-31', 'weekly'], ['2025-12-25', 'weekly'], ['2027-03-01', 'weekly'], ['2028-02-29', 'weekly'], ['2026-09-07', 'daily'], ['', 'weekly'], ['2026-9-7', 'weekly'], ['abc', 'weekly'], ['2026-00-10', 'weekly']]) {
  const a = agentRounds.roundNoOfDate(d, rec);
  const s = rec === 'daily' ? Number(d.replaceAll('-', '')) : srvAtt.roundNoOfDate(d);
  assert.equal(a, s, `${d} ${rec}`);
  rounds.push({ name: `${rec}:${d || '(empty)'}`, input: { sessionDate: d, recurrence: rec }, output: a });
}
write('rounds.json', rounds);

// ── schedule ────────────────────────────────────────────────────────
const classes = {
  weeklyMon: { id: 'c1', day: '월', recurrence: 'weekly' },
  weeklySun: { id: 'c2', day: '일', recurrence: 'weekly' },
  biweekly: { id: 'c3', day: '월', recurrence: 'biweekly', anchorDate: '2026-09-07' },
  biweeklyNoAnchor: { id: 'c4', day: '월', recurrence: 'biweekly', anchorDate: null },
  daily: { id: 'c5', day: '', recurrence: 'daily' },
  defaultWeekly: { id: 'c6', day: '수' },
};
const sched = [];
for (const [cn, cls] of Object.entries(classes)) for (const d of ['2026-09-06', '2026-09-07', '2026-09-09', '2026-09-14', '2026-09-21', '2026-08-24', '2026-02-30', 'x']) {
  const s = srvSched.scheduledOn(cls, d), x = X.scheduledOn(cls, d);
  assert.equal(x, s, `${cn} ${d}`);
  sched.push({ name: `scheduledOn:${cn}:${d}`, input: { fn: 'scheduledOn', cls, date: d }, output: s });
}
for (const [cn, cls] of Object.entries(classes)) {
  const s = srvSched.recentScheduleDates(cls, '2026-10-05', 6);
  assert.deepEqual(X.recentScheduleDates(cls, '2026-10-05', 6, null), s, cn);
  sched.push({ name: `recentScheduleDates:${cn}`, input: { fn: 'recentScheduleDates', cls, today: '2026-10-05', count: 6 }, output: s });
}
const cal = { terms: [{ id: 't1', name: '가을', start: '2026-09-01', end: '2026-12-20', breaks: [{ name: '추석', start: '2026-09-24', end: '2026-10-04' }] }], classOverrides: { c3: { start: '2026-09-07', end: '2026-11-30', breaks: [] } } };
for (const [cn, cls] of Object.entries(classes)) {
  sched.push({ name: `scheduleDatesBetween:${cn}`, input: { fn: 'scheduleDatesBetween', cls, from: '2026-09-01', to: '2026-10-20', cal }, output: X.scheduleDatesBetween(cls, '2026-09-01', '2026-10-20', cal) });
}
sched.push({ name: 'scheduleDatesBetween:no-cal', input: { fn: 'scheduleDatesBetween', cls: classes.weeklyMon, from: '2026-09-01', to: '2026-09-30', cal: null }, output: X.scheduleDatesBetween(classes.weeklyMon, '2026-09-01', '2026-09-30', null) });
write('schedule.json', sched);

// ── analysis buildInput ─────────────────────────────────────────────
const base = { institutionName: '가짜복지관', asOf: '2026-09-30', periodDays: 56 };
const r = (m, c, n, d, s) => ({ member_no: m, class_id: c, round_no: n, session_date: d, status: s });
const rowsA = [
  r('90001', 'c1', 33, '2026-08-17', '출석'), r('90001', 'c1', 35, '2026-08-31', '결석'), r('90001', 'c1', 36, '2026-09-07', '결석'), r('90001', 'c1', 37, '2026-09-14', '결석'), r('90001', 'c1', 38, '2026-09-21', '공결'),
  r('90002', 'c1', 36, '2026-09-07', '출석'), r('90002', 'c1', 37, '2026-09-14', null), r('90002', 'c2', 38, null, null),
];
const histA = [
  { member_no: '90001', action: 'call', recorded_at: '2026-09-15T02:00:00.000Z', recorded_by: 'staff@example.invalid' },
  { member_no: '90001', action: 'visit', recorded_at: '2026-09-20T16:00:00.000Z', recorded_by: '홍담당' },
  { member_no: '90002', action: 'call', recorded_at: '2026-08-01T00:00:00.000Z', recorded_by: 'x@example.invalid' },
];
const schA = [
  { member_no: '90001', class_id: 'c1', session_date: '2026-09-07', cancelled: 0 }, { member_no: '90001', class_id: 'c1', session_date: '2026-09-14', cancelled: 0 },
  { member_no: '90001', class_id: 'c1', session_date: '2026-09-21', cancelled: 0 }, { member_no: '90001', class_id: 'c1', session_date: '2026-09-28', cancelled: 1 },
  { member_no: '90003', class_id: 'c2', session_date: '2026-09-10', cancelled: 0 },
];
const winA = [{ member_no: '90001', start_date: '2026-08-01', end_date: '2026-12-31' }];
const ai = [];
const bi = (name, args) => {
  let output;
  try { output = srvProj.buildInput(structuredClone(args)); }
  catch (e) { output = { error: e.code || e.message }; }
  ai.push({ name, input: args, output });
};
bi('empty', { ...base, rows: [], history: [], scheduled: [], windows: [] });
bi('rows-only', { ...base, rows: rowsA, history: [], scheduled: [], windows: [] });
bi('full', { ...base, rows: rowsA, history: histA, scheduled: schA, windows: winA });
bi('period-168', { ...base, periodDays: 168, rows: rowsA, history: histA, scheduled: schA, windows: winA });
bi('bad-status', { ...base, rows: [r('90001', 'c1', 36, '2026-09-07', '지각')], history: [], scheduled: [], windows: [] });
bi('bad-round', { ...base, rows: [r('90001', 'c1', 0, '2026-09-07', '출석')], history: [], scheduled: [], windows: [] });
bi('dup-row', { ...base, rows: [r('90001', 'c1', 36, '2026-09-07', '출석'), r('90001', 'c1', 36, '2026-09-07', '출석')], history: [], scheduled: [], windows: [] });
/* 2026-11-11 같은 주 보강 — 한 회차에 정규·보강 두 행(날짜 다름). 회차 단위 대표 행: 출석 > 공결 > 결석 > 미기록, 같으면 늦은 날짜. */
bi('makeup-present', { ...base, rows: [r('90001', 'c1', 37, '2026-09-14', '결석'), r('90001', 'c1', 37, '2026-09-17', '출석'), r('90001', 'c1', 38, '2026-09-21', '결석')], history: [], scheduled: [], windows: [] });
bi('makeup-both-absent', { ...base, rows: [r('90001', 'c1', 36, '2026-09-07', '결석'), r('90001', 'c1', 37, '2026-09-14', '결석'), r('90001', 'c1', 37, '2026-09-16', '결석'), r('90001', 'c1', 38, '2026-09-21', '결석')], history: [], scheduled: [], windows: [] });
bi('makeup-excused-null', { ...base, rows: [r('90002', 'c1', 37, '2026-09-14', null), r('90002', 'c1', 37, '2026-09-15', '공결'), r('90002', 'c2', 37, '2026-09-15', '결석')], history: [], scheduled: schA, windows: [] });
bi('makeup-bad-status', { ...base, rows: [r('90001', 'c1', 37, '2026-09-14', '출석'), r('90001', 'c1', 37, '2026-09-16', '지각')], history: [], scheduled: [], windows: [] });
write('analysis-build-input.json', ai);

// ── analysis schedule / month helpers ───────────────────────────────
const as = [];
for (const iso of ['2026-10-01T00:00:00.000Z', '2026-10-01T00:00:01.000Z', '2026-09-30T23:59:59.000Z', '2026-09-30T15:00:00.000Z', '2026-10-15T12:00:00.000Z', '2026-12-31T15:30:00.000Z', '2026-01-01T00:30:00.000Z']) {
  as.push({ name: `dueMonth:${iso}`, input: { fn: 'dueMonth', now: iso, hour: 9 }, output: agentSched.dueMonth(new Date(iso), 9) });
  as.push({ name: `kstToday:${iso}`, input: { fn: 'kstToday', nowMs: Date.parse(iso) }, output: agentSubmit.kstToday(Date.parse(iso)) });
}
for (const t of ['2026-01-15', '2026-03-01', '2026-12-31']) as.push({ name: `previousMonth:${t}`, input: { fn: 'previousMonth', today: t }, output: agentSubmit.previousMonth(t) });
for (const m of ['2026-02', '2028-02', '2026-12']) as.push({ name: `monthEnd:${m}`, input: { fn: 'monthEnd', month: m }, output: agentSubmit.monthEnd(m) });
for (const [m, a] of [['2026-09', '2026-10-05'], ['2026-10', '2026-10-05'], ['2026-11', '2026-10-05'], ['2026-13', '2026-10-05'], ['2026-9', '2026-10-05']]) {
  let output; try { output = agentSubmit.asOfFor(m, a); } catch (e) { output = { error: e.code || e.message }; }
  as.push({ name: `asOfFor:${m}@${a}`, input: { fn: 'asOfFor', month: m, serverAsOf: a }, output });
}
write('analysis-schedule.json', as);
