// ═══════════════════════════════════════════════════════════════════════════
// PC 원본(SQLite · 부록 D) 에서 연결 분석 입력(contract connection-review-v2) 을 만든다.
//   설계안 §6-4: analysis-projection.js 의 SQL 4개를 SQLite 로 옮겨 **같은 input** 을 만든다.
//
// 집계 규칙은 worker 의 buildInput 을 그대로 가져다 쓴다 — 두 벌이 되지 않게. 여기서 하는 일은
// "D1 이 주던 네 묶음(rows·history·scheduled·windows)을 PC 표에서 같은 모양으로 꺼내는 것" 뿐이다.
//
//   ① rows      store.attendanceRows(기간 · 묘비 제외 · 활성 수업) 중 그 반 등록이 있고(rosterRows) 활성 등록이 하나라도 있는 회원
//               (D1: attendance JOIN enrollments ON enrollment_id — 등록이 있어야 출결이 있다. 수업 삭제 = PC 의 status='ended' 와 대응)
//   ② history   store.listInterventions(취소 제외) ∪ store.listAnalysisActions — 기간 시작 전날부터 asOf(KST) 까지 (D1: absence_interventions ∪ analysis_actions)
//   ③ scheduled 서버 context 의 expectedSessions(설정류 · 서버 정본 Q2) — 기간 안 · 활성 등록 회원만
//   ④ windows   서버 context 의 scheduleWindows
//
// 저장소 **공개 API 만** 쓴다(원시 SQL 없음). 이름·전화·메모·사유 원문·수업명은 꺼내지 않는다 — 회원번호·수업ID·출결·개입 종류·기록자만.
// ═══════════════════════════════════════════════════════════════════════════
import { buildInput, shift, AnalysisError, forbiddenKeyIn } from '../../../../backend-base/worker/src/analysis-projection.js';
import { MAX_ROWS, MAX_MEMBERS } from '../../../../backend-base/analysis-worker/src/contract.js';

export { AnalysisError, forbiddenKeyIn };

/** D1 의 date(recorded_at,'+9 hours') 와 같은 값. 파싱이 안 되면 null(buildInput 이 ANALYSIS_INVALID_SOURCE 로 거절한다). */
export function kstDay(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t + 9 * 3600e3).toISOString().slice(0, 10) : null;
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * context — 서버 GET /api/pc/analysis/context 의 응답(또는 store.getAnalysisContext 로 되살린 사본):
 *   { expectedSessions:[{memberNo,classId,sessionDate,cancelled}], scheduleWindows:[{memberNo,startDate,endDate}] }
 * 돌려주는 것: { input, undated:0 } — worker 의 projectAnalysis 와 같은 모양(sourceHash 는 서버가 계산한다).
 */
export function projectAnalysisPc(store, { institutionName, asOf, periodDays, context }) {
  if (!context || !Array.isArray(context.expectedSessions) || !Array.isArray(context.scheduleWindows)) throw new AnalysisError('ANALYSIS_NO_CONTEXT', 400);
  const start = shift(asOf, 1 - periodDays);
  /* 저장소 공개 API 만 쓴다(원시 SQL 없음). rosterRows 의 name 은 읽지 않고 번호·수업ID 만 꺼낸다. */
  const enrolled = new Set(store.rosterRows({ statuses: ['active', 'inactive', 'waiting'] }).map((r) => `${r.classId}|${r.memberNo}`));
  const active = new Set(store.rosterRows({ statuses: ['active'] }).map((r) => r.memberNo));
  const rows = store.attendanceRows({ scope: { from: start, to: asOf }, includeDeleted: false, includeEnded: false })
    .filter((r) => enrolled.has(`${r.classId}|${r.memberNo}`) && active.has(r.memberNo))
    .map((r) => ({ member_no: r.memberNo, class_id: r.classId, round_no: r.roundNo, session_date: r.sessionDate, status: r.status === '' ? null : r.status ?? null }))
    .sort((a, b) => cmp(a.member_no, b.member_no) || cmp(a.class_id, b.class_id) || (a.round_no ?? 0) - (b.round_no ?? 0)).slice(0, MAX_ROWS + 1);

  const since = shift(start, -1);
  const inRange = (r) => typeof r.recorded_at === 'string' && r.recorded_at.slice(0, 10) >= since && (kstDay(r.recorded_at) ?? '9999') <= asOf;
  const pick = (r) => ({ member_no: r.member_no, action: r.action, recorded_at: r.recorded_at, recorded_by: r.recorded_by ?? '' });
  const history = [
    ...store.listInterventions({ includeDeleted: false, limit: MAX_ROWS + 1 }).filter(inRange).map(pick),
    ...store.listAnalysisActions().filter(inRange).map(pick),
  ].sort((a, b) => cmp(a.member_no, b.member_no) || cmp(a.recorded_at, b.recorded_at)).slice(0, MAX_ROWS + 1);

  const scheduled = context.expectedSessions
    .filter((s) => s.sessionDate >= start && s.sessionDate <= asOf && active.has(s.memberNo))
    .map((s) => ({ member_no: s.memberNo, class_id: s.classId, session_date: s.sessionDate, cancelled: s.cancelled ? 1 : 0 }))
    .sort((a, b) => cmp(a.member_no, b.member_no) || cmp(a.session_date, b.session_date) || cmp(a.class_id, b.class_id)).slice(0, MAX_ROWS + 1);
  const windows = context.scheduleWindows
    .map((w) => ({ member_no: w.memberNo, start_date: w.startDate, end_date: w.endDate })).slice(0, MAX_MEMBERS + 1);

  const { input, undated } = buildInput({ institutionName, asOf, periodDays, rows, history, scheduled, windows });
  const hit = forbiddenKeyIn(input);
  if (hit) throw new AnalysisError('ANALYSIS_IDENTITY_LEAK', 500);   /* 있을 수 없다 — 있으면 보내지 않는다 */
  return { input, undated };
}
