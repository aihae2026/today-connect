/*
 * PC 원본 연결 분석 (analysis-adapt) — 동치·실명 경계·제출 흐름.
 *
 *   A. 동치 — 같은 가짜 데이터를 D1 스텁(worker projectAnalysis)과 PC SQLite(projectAnalysisPc)에 넣으면 input 이 같다(56·112·168 · 변형 6종)
 *   B. 실명 경계 — input 에 이름·전화·메모·사유 원문이 없다 / 금지 키가 섞이면 보내기 전에 거절
 *   C. 제출 흐름 — context 저장 → input 보관 → submit 본문 → 결과 보관 · 달/기준일 규칙 · analysis.request 사건 처리 · 서버 오류 전파
 *
 * 저장소 모듈은 ../src/pc/store/index.mjs(병합 후) → 형제 사본(pc-pc-store) → 내장 최소 스텁 순으로 찾는다.
 * 실행: cd agent && node --test test/pc-analysis.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeD1 } from '../../backend-base/worker/test/d1-shim.mjs';
import { projectAnalysis } from '../../backend-base/worker/src/analysis-projection.js';
import { projectAnalysisPc, submitAnalysis, onAnalysisRequest, previousMonth, monthEnd, asOfFor, forbiddenKeyIn, AnalysisError } from '../src/pc/analysis/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sql = (p) => fs.readFileSync(path.join(here, '../../backend-base/sql', p), 'utf8');
const D1_SCHEMA = sql('schema-d1.sql') + sql('migrate-d1-analysis.sql') + sql('migrate-d1-analysis-v2.sql');

/* ── 저장소 찾기 — 병합 후 로컬 → 형제 사본. 둘 다 없으면 이 파일의 시험은 전부 건너뛴다(저장소 없이 증명할 수 없다). */
async function loadStore() {
  for (const p of ['../src/pc/store/index.mjs', '../../../pc-pc-store/agent/src/pc/store/index.mjs']) {
    try { const m = await import(new URL(p, import.meta.url)); if (m.openStore) return { openStore: m.openStore, which: p }; } catch { /* 다음 */ }
  }
  return { openStore: null, which: null };
}
const { openStore, which } = await loadStore();
console.log(`  저장소 모듈: ${which || '없음 — 건너뜀'}`);
const T = (name, fn) => test(name, { skip: openStore ? false : 'PC 저장소 모듈 없음' }, fn);

/* ── 같은 가짜 데이터 ──────────────────────────────────────────────────────── */
const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const shift = (n) => new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
const NAME = '비밀이름', PHONE = '01012345678', MEMO = '비밀메모내용', REASON = '건강,입원', STAFF = 'staff@test-yh.or.kr';

/** 논리 데이터 한 벌 — D1 과 PC 양쪽에 같은 뜻으로 넣는다. 변형(opts)으로 경계 조건을 바꾼다. */
function dataset(opts = {}) {
  const att = [];
  for (let n = 1; n <= 8; n++) att.push({ classId: 'c1', memberNo: 'M001', round: n, date: shift(n <= 4 ? -50 + n : -9 + n), status: n <= 4 ? '출석' : '결석' });
  att.push({ classId: 'c1', memberNo: 'M001', round: 9, date: day, status: opts.round9 === undefined ? null : opts.round9 });
  att.push({ classId: 'c2', memberNo: 'M001', round: 3, date: day, status: '출석' });
  att.push({ classId: 'c1', memberNo: 'M002', round: 1, date: day, status: '출석' });
  att.push({ classId: 'c1', memberNo: 'M003', round: 1, date: shift(-3), status: '결석' });          /* 비활성 등록뿐 → 제외 */
  att.push({ classId: 'c1', memberNo: 'M001', round: 0, date: shift(-200), status: '결석', outOfRange: true });
  if (opts.endedClass) att.push({ classId: 'c3', memberNo: 'M001', round: 1, date: shift(-4), status: '결석', ended: true });
  const iv = [
    { id: 'iv-1', classId: 'c1', memberNo: 'M001', date: shift(-2), action: '유선연락', reasons: REASON, by: STAFF, at: shift(-2) + 'T03:00:00Z' },
    { id: 'iv-2', classId: 'c1', memberNo: 'M001', date: day, action: '대면', reasons: null, by: STAFF, at: day + 'T04:00:00Z', deleted: day + 'T05:00:00Z' },
    { id: 'iv-3', classId: 'c1', memberNo: 'M001', date: day, action: '대면', reasons: null, by: STAFF, at: shift(1) + 'T00:00:00Z' },   /* 미래 → 제외 */
    { id: 'iv-4', classId: 'c1', memberNo: 'M001', date: day, action: '메모', reasons: null, by: '숨긴담당자', at: day + 'T00:30:00Z' },  /* 연락 아님 */
  ];
  if (opts.lateContactByName) iv.push({ id: 'iv-5', classId: 'c1', memberNo: 'M001', date: day, action: '문자회신', reasons: null, by: '이름으로기록', at: day + 'T06:00:00Z' });
  const actions = opts.noActions ? [] : [{ id: 'a0000000-0000-4000-8000-000000000001', memberNo: 'M001', action: '문자회신', by: 'adm@test-yh.or.kr', at: shift(-1) + 'T01:00:00Z' }];
  const windows = opts.noWindow ? [] : [{ memberNo: 'M001', start: shift(-167), end: day }, { memberNo: 'M002', start: shift(-167), end: day }];
  const expected = att.filter((a) => !a.outOfRange && !a.ended && a.memberNo !== 'M003').map((a) => ({ memberNo: a.memberNo, classId: a.classId, date: a.date, cancelled: 0 }));
  expected.push({ memberNo: 'M004', classId: 'c2', date: day, cancelled: 0 });                 /* 출결 없는 예정일 */
  expected.push({ memberNo: 'M001', classId: 'c1', date: shift(-12), cancelled: 1 });            /* 휴강 */
  if (opts.extraPlanned) expected.push({ memberNo: 'M001', classId: 'c1', date: shift(-10), cancelled: 0 });   /* 기록 없는 예정일 → 분모 */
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
/** PC 는 저장소 **공개 API** 로 같은 뜻의 행을 만든다. */
function seedPc(s, ds) {
  const B = { source: 'bootstrap' };
  s.upsertClass({ id: 'c1', name: '비밀수업', day: '월', cap: 20 }, B); s.upsertClass({ id: 'c2', name: '숨긴수업', day: '화', cap: 20 }, B); s.upsertClass({ id: 'c3', name: '끝난수업', day: '수', cap: 20 }, B);
  for (const [no, name, phone] of [['M001', NAME, PHONE], ['M002', '다른이름', '01087654321'], ['M003', '셋째', '0'], ['M004', '넷째', '0']]) s.upsertMember({ memberNo: no, name, phone }, B);
  for (const [classId, memberNo, status] of [['c1', 'M001', 'active'], ['c2', 'M001', 'active'], ['c1', 'M002', 'active'], ['c1', 'M003', 'inactive'], ['c2', 'M004', 'active'], ['c3', 'M001', 'active']]) s.upsertEnrollment({ classId, memberNo, status }, B);
  for (const a of ds.att) s.setAttendance({ classId: a.classId, memberNo: a.memberNo, sessionDate: a.date, roundNo: a.round, status: a.status, recordedBy: STAFF, recordedAt: a.date + 'T01:00:00Z' }, B);
  s.setAttendance({ classId: 'c1', memberNo: 'M002', sessionDate: shift(-2), roundNo: 2, status: '결석', recordedBy: STAFF }, B);
  s.clearAttendance({ classId: 'c1', memberNo: 'M002', sessionDate: shift(-2) }, { source: 'web', clearedBy: STAFF });   /* 묘비 — D1 에는 없는 행 */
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
function both(opts) {
  const ds = dataset(opts);
  const d1 = makeD1(D1_SCHEMA); seedD1(d1, ds);
  const pc = openStore(':memory:', 'yh'); seedPc(pc, ds);
  return { ds, d1, pc };
}

/* ════════════════════════════════════════════════════════════════════════ */
T('A. 동치 — 기본 데이터: 56·112·168 모두 D1 projection 과 PC projection 의 input 이 같다', async () => {
  const { ds, d1, pc } = both();
  for (const periodDays of [56, 112, 168]) {
    const server = await projectAnalysis(wrap(d1), '시험기관', day, periodDays);
    const local = projectAnalysisPc(pc, { institutionName: '시험기관', asOf: day, periodDays, context: contextOf(ds) });
    assert.deepEqual(local.input, server.input, `periodDays=${periodDays}`);
    assert.equal(local.undated, 0);
    const m = local.input.items.find((i) => i.memberNo === 'M001').metrics;
    assert.equal(m.lastContact, shift(-1), '대처(문자회신 · 전날) 가 개입(유선연락 · 이틀 전)보다 최근');
    assert.equal(m.lastContactBy, 'adm@test-yh.or.kr');
    assert.equal(m.consecutive, 0, '회차 9 미입력이 연속 결석을 끊는다');
    assert(!local.input.items.some((i) => i.memberNo === 'M003'), '비활성 등록뿐인 회원 제외');
    assert(local.input.items.some((i) => i.memberNo === 'M004'), '출결 없는 예정일 회원 포함');
  }
  pc.close();
});
T('A. 동치 — 변형: 대처 없음 / 예정일 미확정 / 기록 없는 예정일 / 회차9 결석 / 이름으로 적힌 연락 / 종료 수업', async () => {
  for (const opts of [{ noActions: true }, { noWindow: true }, { extraPlanned: true }, { round9: '결석' }, { lateContactByName: true }, { endedClass: true }]) {
    const { ds, d1, pc } = both(opts);
    const server = await projectAnalysis(wrap(d1), '시험기관', day, 56);
    const local = projectAnalysisPc(pc, { institutionName: '시험기관', asOf: day, periodDays: 56, context: contextOf(ds) });
    assert.deepEqual(local.input, server.input, JSON.stringify(opts));
    const m = local.input.items.find((i) => i.memberNo === 'M001').metrics;
    if (opts.noActions) assert.equal(m.lastContact, shift(-2));
    if (opts.noWindow) assert.equal(m.days.confirmed, false);
    if (opts.round9 === '결석') assert.equal(m.consecutive, 5);
    if (opts.lateContactByName) { assert.equal(m.lastContact, day); assert.equal(m.lastContactBy, null, '이메일이 아닌 기록자는 null'); }
    pc.close();
  }
});
T('A. 동치 — 집계 규칙 변이: PC 가 묘비·종료 수업·비활성 회원을 세면 D1 과 달라진다(시험이 잡는지)', async () => {
  const { ds, d1, pc } = both({ endedClass: true });
  const server = await projectAnalysis(wrap(d1), '시험기관', day, 56);
  pc.restoreAttendance({ classId: 'c1', memberNo: 'M002', sessionDate: shift(-2) });   /* 묘비 되살림 → D1 에 없는 결석 */
  const local = projectAnalysisPc(pc, { institutionName: '시험기관', asOf: day, periodDays: 56, context: contextOf(ds) });
  assert.notDeepEqual(local.input, server.input);
  pc.close();
});

/* ════════════════════════════════════════════════════════════════════════ */
T('B. 실명 경계 — input 직렬화에 이름·전화·메모·사유·수업명·기록자 이름이 없다', () => {
  const { ds, pc } = both({ lateContactByName: true });
  const { input } = projectAnalysisPc(pc, { institutionName: '시험기관', asOf: day, periodDays: 168, context: contextOf(ds) });
  const text = JSON.stringify(input);
  for (const forbidden of [NAME, PHONE, MEMO, '건강', '입원', '비밀수업', '숨긴수업', '끝난수업', '숨긴담당자', '이름으로기록', 'reasons', 'recorded_by', 'class_id', 'c1']) assert(!text.includes(forbidden), forbidden);
  assert.equal(forbiddenKeyIn(input), null);
  pc.close();
});
test('B. 실명 경계 — 금지 키(name/phone/memo/…)가 어느 깊이에 있어도 forbiddenKeyIn 이 잡는다', () => {
  const base = { institutionName: 'x', asOf: day, periodDays: 56, items: [{ memberNo: 'M001', metrics: { present: 1 } }] };
  assert.equal(forbiddenKeyIn(base), null, 'institutionName 은 허용');
  for (const [mutate, at] of [
    [(v) => { v.name = NAME; }, '.name'], [(v) => { v.items[0].Name = NAME; }, '.items[0].Name'], [(v) => { v.items[0].metrics.phone = PHONE; }, '.items[0].metrics.phone'],
    [(v) => { v.items[0].metrics.memo = MEMO; }, '.items[0].metrics.memo'], [(v) => { v.items[0].metrics.days = { reasonText: 'x' }; }, '.items[0].metrics.days.reasonText'],
    [(v) => { v.items.push({ memberNo: 'M002', memberName: NAME }); }, '.items[1].memberName'],
  ]) { const v = structuredClone(base); mutate(v); assert.equal(forbiddenKeyIn(v), at); }
});

/* ════════════════════════════════════════════════════════════════════════ */
function fakeClient(ds, { submit } = {}) {
  const calls = [];
  return {
    calls,
    async get(p) { calls.push({ method: 'GET', path: p }); return p === '/api/pc/analysis/context' ? contextOf(ds) : { ok: false, status: 404 }; },
    async post(p, body) {
      calls.push({ method: 'POST', path: p, body: structuredClone(body) });
      if (submit) return submit(body);
      return { ok: true, status: 200, result: { month: body.month, mode: 'rules', runId: '33333333-3333-4333-8333-333333333333', items: [{ memberNo: 'M001', codes: ['consecutive', 'noContact'], explanation: '…' }], createdAt: new Date().toISOString() } };
    },
  };
}
T('C. 제출 흐름 — context 사본 저장 → input 보관 → submit 본문(contract 모양·실명 없음) → 결과 보관', async () => {
  const { ds, pc } = both();
  const client = fakeClient(ds);
  const result = await submitAnalysis(pc, client, { month: day.slice(0, 7), institutionName: '시험기관', today: day });
  assert.equal(result.mode, 'rules');
  assert.deepEqual(client.calls.map((c) => c.method + ' ' + c.path), ['GET /api/pc/analysis/context', 'POST /api/pc/analysis/submit']);
  const body = client.calls[1].body;
  assert.deepEqual(Object.keys(body).sort(), ['input', 'month', 'periodDays', 'termId']);
  assert.equal(body.periodDays, 168); assert.equal(body.termId, 't1'); assert.equal(body.input.asOf, day);
  assert.equal(JSON.stringify(body).includes(NAME), false); assert.equal(JSON.stringify(body).includes(PHONE), false); assert.equal(JSON.stringify(body).includes(MEMO), false);
  assert.deepEqual(pc.getAnalysisContext('scheduleWindows'), contextOf(ds).scheduleWindows);
  assert.equal(pc.getAnalysisContext('expectedSessions').length, contextOf(ds).expectedSessions.length);
  assert.equal(pc.getAnalysisContext('term').termId, 't1');
  const saved = pc._one('SELECT month, period_days, input_json FROM analysis_inputs');
  assert.equal(saved.month, day.slice(0, 7)); assert.equal(saved.period_days, 168); assert.deepEqual(JSON.parse(saved.input_json), body.input);
  assert.equal(pc.getAnalysisResult(day.slice(0, 7)).result.runId, '33333333-3333-4333-8333-333333333333');
  pc.close();
});
T('C. 제출 흐름 — 지난달 기본·월말 기준일·미래 달 거절·기간 어휘', async () => {
  assert.equal(previousMonth('2026-10-01'), '2026-09'); assert.equal(previousMonth('2026-01-15'), '2025-12');
  assert.equal(monthEnd('2026-02'), '2026-02-28'); assert.equal(monthEnd('2028-02'), '2028-02-29');
  assert.equal(asOfFor('2026-09', '2026-10-01'), '2026-09-30', '지난달은 월말');
  assert.equal(asOfFor('2026-10', '2026-10-13'), '2026-10-13', '이번 달은 오늘');
  assert.throws(() => asOfFor('2026-11', '2026-10-13'), /ANALYSIS_FUTURE_MONTH/);
  assert.throws(() => asOfFor('2026-13', '2026-10-13'), /ANALYSIS_BAD_MONTH/);
  const { ds, pc } = both();
  await assert.rejects(() => submitAnalysis(pc, fakeClient(ds), { periodDays: 30 }), /ANALYSIS_BAD_PERIOD/);
  const client = fakeClient(ds);
  await submitAnalysis(pc, client, { institutionName: '시험기관', today: day });   /* month 생략 → 지난달 · asOf = 지난달 말 */
  assert.equal(client.calls[1].body.month, previousMonth(day)); assert.equal(client.calls[1].body.input.asOf, monthEnd(previousMonth(day)));
  pc.close();
});
T('C. 제출 흐름 — analysis.request 사건 → 그 달·그 기간으로 제출 / 서버 거절은 코드·상태 그대로 던지고 결과를 저장하지 않는다', async () => {
  const { ds, pc } = both();
  const client = fakeClient(ds);
  await onAnalysisRequest(pc, client, { kind: 'analysis.request', key: day.slice(0, 7), payload: { requestedBy: 'adm@x', periodDays: 56 } }, { institutionName: '시험기관', today: day });
  assert.equal(client.calls[1].body.month, day.slice(0, 7)); assert.equal(client.calls[1].body.periodDays, 56);
  await assert.rejects(() => onAnalysisRequest(pc, client, { kind: 'attendance.set', key: 'x' }), /ANALYSIS_NOT_REQUEST/);
  const pc2 = openStore(':memory:', 'yh'); seedPc(pc2, ds);
  const reject = fakeClient(ds, { submit: () => ({ ok: false, status: 429, code: 'ANALYSIS_DAILY_LIMIT', error: '한도', retryAfter: '60' }) });
  await assert.rejects(() => submitAnalysis(pc2, reject, { month: day.slice(0, 7), today: day }), (e) => e instanceof AnalysisError && e.message === 'ANALYSIS_DAILY_LIMIT' && e.status === 429 && e.retryAfter === '60');
  assert.equal(pc2.getAnalysisResult(day.slice(0, 7)), null);
  assert.equal(pc2._one('SELECT COUNT(*) AS n FROM analysis_inputs').n, 1, '입력은 보관(재시도용)');
  pc.close(); pc2.close();
});

T('D. 서버 관문 403(이행 중 PC_MODE_OFF·PC_INSTALL_UNBOUND)은 사람 말로 — "이행이 끝난 뒤 사용할 수 있습니다", 코드는 e.code', async () => {
  const pc = openStore(':memory:', 'yh');
  const gate = (code, error) => ({ async get() { return { ok: false, status: 403, code, error }; }, async post() { throw new Error('호출되면 안 됨'); } });
  await assert.rejects(() => submitAnalysis(pc, gate('PC_MODE_OFF', '이 기관은 PC 원본 모드가 아닙니다(data_mode=pc-migrating). 웹 관리 화면에서 [원본 PC로 전환 시작] 을 먼저 누르십시오.'), { month: day.slice(0, 7), today: day }),
    (e) => e instanceof AnalysisError && e.code === 'PC_MODE_OFF' && e.status === 403 && /이행이 끝난 뒤 사용할 수 있습니다/.test(e.message) && /이행이 끝난 뒤/.test(e.detail) && !/전환 시작/.test(e.detail));
  await assert.rejects(() => submitAnalysis(pc, gate('PC_MODE_OFF', '(data_mode=server)'), { month: day.slice(0, 7), today: day }), (e) => e.code === 'PC_MODE_OFF' && /PC 원본 모드가 아니라/.test(e.message));
  await assert.rejects(() => submitAnalysis(pc, gate('PC_INSTALL_UNBOUND', 'x'), { month: day.slice(0, 7), today: day }), (e) => e.code === 'PC_INSTALL_UNBOUND' && /이행이 끝나고/.test(e.message));
  await assert.rejects(() => submitAnalysis(pc, gate('ANALYSIS_DOWN', '시험'), { month: day.slice(0, 7), today: day }), (e) => e.message === 'ANALYSIS_DOWN' && /시험/.test(e.detail), '그 밖의 코드는 예전 그대로');
  pc.close();
});
