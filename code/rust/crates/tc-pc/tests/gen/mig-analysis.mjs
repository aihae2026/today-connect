// 골든 생성기 — PC projectAnalysisPc(JS 저장소) 와 서버 projectAnalysis(D1 스텁) 가 같은 input 을 내는지 단언하고 기록한다.
// agent/test/pc-analysis.test.mjs 의 데이터 한 벌(변형 6종 · 56/112/168)을 고정 날짜로 돌린다.
//   node rust/crates/tc-pc/tests/gen/mig-analysis.mjs   (w15-rust 루트에서) → tests/data/mig/analysis-pc.json
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../../../..');
const { makeD1 } = await import(path.join(ROOT, 'backend-base/worker/test/d1-shim.mjs'));
const { projectAnalysis } = await import(path.join(ROOT, 'backend-base/worker/src/analysis-projection.js'));
const { projectAnalysisPc } = await import(path.join(ROOT, 'agent/src/pc/analysis/index.mjs'));
const { openStore } = await import(path.join(ROOT, 'agent/src/pc/store/index.mjs'));
const sql = (p) => fs.readFileSync(path.join(ROOT, 'backend-base/sql', p), 'utf8');
const D1_SCHEMA = sql('schema-d1.sql') + sql('migrate-d1-analysis.sql') + sql('migrate-d1-analysis-v2.sql');

const day = '2026-10-13';
const shift = (n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
const NAME = '비밀이름', PHONE = '01012345678', MEMO = '비밀메모내용', REASON = '건강,입원', STAFF = 'staff@test-yh.or.kr';
function dataset(opts = {}) {
  const att = [];
  for (let n = 1; n <= 8; n++) att.push({ classId: 'c1', memberNo: 'M001', round: n, date: shift(n <= 4 ? -50 + n : -9 + n), status: n <= 4 ? '출석' : '결석' });
  att.push({ classId: 'c1', memberNo: 'M001', round: 9, date: day, status: opts.round9 === undefined ? null : opts.round9 });
  att.push({ classId: 'c2', memberNo: 'M001', round: 3, date: day, status: '출석' });
  att.push({ classId: 'c1', memberNo: 'M002', round: 1, date: day, status: '출석' });
  att.push({ classId: 'c1', memberNo: 'M003', round: 1, date: shift(-3), status: '결석' });
  att.push({ classId: 'c1', memberNo: 'M001', round: 0, date: shift(-200), status: '결석', outOfRange: true });
  if (opts.endedClass) att.push({ classId: 'c3', memberNo: 'M001', round: 1, date: shift(-4), status: '결석', ended: true });
  const iv = [
    { id: 'iv-1', classId: 'c1', memberNo: 'M001', date: shift(-2), action: '유선연락', reasons: REASON, by: STAFF, at: shift(-2) + 'T03:00:00Z' },
    { id: 'iv-2', classId: 'c1', memberNo: 'M001', date: day, action: '대면', reasons: null, by: STAFF, at: day + 'T04:00:00Z', deleted: day + 'T05:00:00Z' },
    { id: 'iv-3', classId: 'c1', memberNo: 'M001', date: day, action: '대면', reasons: null, by: STAFF, at: shift(1) + 'T00:00:00Z' },
    { id: 'iv-4', classId: 'c1', memberNo: 'M001', date: day, action: '메모', reasons: null, by: '숨긴담당자', at: day + 'T00:30:00Z' },
  ];
  if (opts.lateContactByName) iv.push({ id: 'iv-5', classId: 'c1', memberNo: 'M001', date: day, action: '문자회신', reasons: null, by: '이름으로기록', at: day + 'T06:00:00Z' });
  const actions = opts.noActions ? [] : [{ id: 'a0000000-0000-4000-8000-000000000001', memberNo: 'M001', action: '문자회신', by: 'adm@test-yh.or.kr', at: shift(-1) + 'T01:00:00Z' }];
  const windows = opts.noWindow ? [] : [{ memberNo: 'M001', start: shift(-167), end: day }, { memberNo: 'M002', start: shift(-167), end: day }];
  const expected = att.filter((a) => !a.outOfRange && !a.ended && a.memberNo !== 'M003').map((a) => ({ memberNo: a.memberNo, classId: a.classId, date: a.date, cancelled: 0 }));
  expected.push({ memberNo: 'M004', classId: 'c2', date: day, cancelled: 0 });
  expected.push({ memberNo: 'M001', classId: 'c1', date: shift(-12), cancelled: 1 });
  if (opts.extraPlanned) expected.push({ memberNo: 'M001', classId: 'c1', date: shift(-10), cancelled: 0 });
  return { att, iv, actions, windows, expected };
}
function seedD1(d1, ds) {
  const raw = d1._raw;
  raw.exec(`INSERT INTO classes(id,name,day,cap) VALUES ('c1','비밀수업','월',20),('c2','숨긴수업','화',20);
    INSERT INTO members(member_no,name,phone) VALUES('M001','${NAME}','${PHONE}'),('M002','다른이름','01087654321'),('M003','셋째','0'),('M004','넷째','0');
    INSERT INTO enrollments(id,class_id,member_no,status) VALUES(1,'c1','M001','active'),(2,'c2','M001','active'),(3,'c1','M002','active'),(4,'c1','M003','inactive'),(5,'c2','M004','active');`);
  const enr = { 'c1|M001': 1, 'c2|M001': 2, 'c1|M002': 3, 'c1|M003': 4 };
  for (const a of ds.att) if (!a.ended) raw.prepare('INSERT INTO attendance(enrollment_id,round_no,session_date,status,recorded_by) VALUES(?,?,?,?,?)').run(enr[`${a.classId}|${a.memberNo}`], a.round, a.date, a.status, STAFF);
  for (const i of ds.iv) raw.prepare('INSERT INTO absence_interventions(class_id,member_no,session_date,action,reasons,recorded_by,recorded_at,deleted_at) VALUES(?,?,?,?,?,?,?,?)').run(i.classId, i.memberNo, i.date, i.action, i.reasons, i.by, i.at, i.deleted ?? null);
  for (const a of ds.actions) raw.prepare('INSERT INTO analysis_actions(id,member_no,action,recorded_by,recorded_at) VALUES(?,?,?,?,?)').run(a.id, a.memberNo, a.action, a.by, a.at);
  for (const w of ds.windows) raw.prepare('INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES(?,?,?)').run(w.memberNo, w.start, w.end);
  for (const e of ds.expected) raw.prepare('INSERT INTO connection_expected_sessions(member_no,class_id,session_date,cancelled) VALUES(?,?,?,?)').run(e.memberNo, e.classId, e.date, e.cancelled);
}
function seedPc(s, ds) {
  const B = { source: 'bootstrap' };
  s.upsertClass({ id: 'c1', name: '비밀수업', day: '월', cap: 20 }, B); s.upsertClass({ id: 'c2', name: '숨긴수업', day: '화', cap: 20 }, B); s.upsertClass({ id: 'c3', name: '끝난수업', day: '수', cap: 20 }, B);
  for (const [no, name, phone] of [['M001', NAME, PHONE], ['M002', '다른이름', '01087654321'], ['M003', '셋째', '0'], ['M004', '넷째', '0']]) s.upsertMember({ memberNo: no, name, phone }, B);
  for (const [classId, memberNo, status] of [['c1', 'M001', 'active'], ['c2', 'M001', 'active'], ['c1', 'M002', 'active'], ['c1', 'M003', 'inactive'], ['c2', 'M004', 'active'], ['c3', 'M001', 'active']]) s.upsertEnrollment({ classId, memberNo, status }, B);
  for (const a of ds.att) s.setAttendance({ classId: a.classId, memberNo: a.memberNo, sessionDate: a.date, roundNo: a.round, status: a.status, recordedBy: STAFF, recordedAt: a.date + 'T01:00:00Z' }, B);
  s.setAttendance({ classId: 'c1', memberNo: 'M002', sessionDate: shift(-2), roundNo: 2, status: '결석', recordedBy: STAFF }, B);
  s.clearAttendance({ classId: 'c1', memberNo: 'M002', sessionDate: shift(-2) }, { source: 'web', clearedBy: STAFF });
  s.endClass('c3', { source: 'web' });
  for (const i of ds.iv) {
    s.recordIntervention({ id: i.id, classId: i.classId, memberNo: i.memberNo, sessionDate: i.date, action: i.action, reasons: i.reasons ? i.reasons.split(',') : [], recordedBy: i.by, recordedAt: i.at }, { source: 'web' });
    if (i.deleted) s.deleteIntervention(i.id, { deletedAt: i.deleted, deletedBy: STAFF });
  }
  s.addMemo({ memo: MEMO, sessionDate: day, classId: 'c1', memberNo: 'M001', writtenBy: STAFF });
  for (const a of ds.actions) s.recordAnalysisAction({ id: a.id, memberNo: a.memberNo, action: a.action, recordedBy: a.by, recordedAt: a.at, resultMonth: day.slice(0, 7) });
}
const contextOf = (ds) => ({
  ok: true, asOf: day, termId: 't1', termStart: shift(-100), allowedPeriods: [56, 112, 168],
  expectedSessions: ds.expected.map((e) => ({ memberNo: e.memberNo, classId: e.classId, sessionDate: e.date, cancelled: !!e.cancelled })),
  scheduleWindows: ds.windows.map((w) => ({ memberNo: w.memberNo, startDate: w.start, endDate: w.end })),
});
const wrap = (d1) => ({ all: async (q, ...b) => (await d1.prepare(q).bind(...b).all()).results });
const out = { day, dataset: {}, cases: [] };
const variants = [{}, { noActions: true }, { noWindow: true }, { extraPlanned: true }, { round9: '결석' }, { lateContactByName: true }, { endedClass: true }];
for (const opts of variants) {
  for (const periodDays of Object.keys(opts).length ? [56] : [56, 112, 168]) {
    const ds = dataset(opts);
    const d1 = makeD1(D1_SCHEMA); seedD1(d1, ds);
    const pc = openStore(':memory:', 'yh'); seedPc(pc, ds);
    const server = await projectAnalysis(wrap(d1), '시험기관', day, periodDays);
    const local = projectAnalysisPc(pc, { institutionName: '시험기관', asOf: day, periodDays, context: contextOf(ds) });
    assert.deepEqual(local.input, server.input, JSON.stringify(opts));
    out.cases.push({ opts, periodDays, context: contextOf(ds), text: JSON.stringify(local.input), undated: local.undated });
    pc.close();
  }
}
const file = path.join(here, '../data/mig/analysis-pc.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${out.cases.length} cases → ${file}`);
