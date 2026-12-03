import { MAX_ROWS, MAX_MEMBERS, VERSION, date, email, validateInput } from '../../analysis-worker/src/contract.js';
import {combineDays,emptyDays} from './analysis-days.js';

// ═══════════════════════════════════════════════════════════════════════════
// 연결 분석 입력(contract connection-review-v2 의 input) 만들기.
//
//   · projectAnalysis(db, …)  — **server 모드 전용**. 기관 D1 에서 SQL 4개를 읽어 buildInput 에 넘긴다.
//   · buildInput({...})       — 순수 집계. D1 이든 PC SQLite 든 **같은 모양의 네 묶음**(rows·history·scheduled·windows)을
//                               주면 같은 input 이 나온다. PC 쪽(agent/src/pc/analysis/projection.mjs)이 이 함수를 그대로
//                               가져다 쓴다 — 집계 규칙이 두 벌이 되지 않게 하려는 것이다(설계안 §6-4 · §8-1 analysis-adapt ①).
//   · sourceHashOf(input, undated) — 입력 해시. attendanceSnapshot 을 더는 보관하지 않으므로(Q19) "원본이 바뀌었나" 는
//                               이 해시로만 본다.
//
// 이름·전화·메모·사유 원문·수업명은 여기 들어오지 않는다(회원번호·수업ID·출결 상태·개입 종류·담당자 이메일만).
// ═══════════════════════════════════════════════════════════════════════════

export const shift = (d,n) => new Date(Date.parse(d) + n*86400000).toISOString().slice(0,10);
const contacts = new Set(['문자회신','유선연락','대면','이상없음']);
export class AnalysisError extends Error {
  constructor(code,status=422) { super(code); this.status=status; }
}
export const ATTENDANCE_SQL = `SELECT e.member_no, e.class_id, a.round_no, a.session_date, a.status
    FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id
    WHERE ((a.session_date >= ?1 AND a.session_date <= ?2) OR a.session_date IS NULL)
      AND EXISTS (SELECT 1 FROM enrollments active WHERE active.member_no=e.member_no AND active.status='active')
    ORDER BY e.member_no,e.class_id,a.round_no LIMIT ?3`;
export const HISTORY_SQL = `SELECT member_no, action, recorded_at, recorded_by FROM absence_interventions
    WHERE deleted_at IS NULL AND substr(recorded_at,1,10) >= ?1
      AND date(recorded_at,'+9 hours') <= ?2
    UNION ALL SELECT member_no,action,recorded_at,recorded_by FROM analysis_actions
    WHERE substr(recorded_at,1,10)>=?1 AND date(recorded_at,'+9 hours')<=?2
    ORDER BY member_no,recorded_at LIMIT ?3`;
export const SCHEDULED_SQL = `SELECT s.member_no,s.class_id,s.session_date,s.cancelled FROM connection_expected_sessions s
    WHERE s.session_date>=?1 AND s.session_date<=?2
      AND EXISTS(SELECT 1 FROM enrollments e WHERE e.member_no=s.member_no AND e.status='active')
    ORDER BY s.member_no,s.session_date,s.class_id LIMIT ?3`;
export const WINDOWS_SQL = 'SELECT member_no,start_date,end_date FROM connection_schedule_windows LIMIT ?1';

/** server 모드: 기관 D1 에서 네 묶음을 읽는다. No members/classes join, names, reasons or existing DTO reuse. Staff email is permitted. */
export async function projectAnalysis(db, institutionName, asOf, periodDays) {
  const start = shift(asOf, 1-periodDays);
  const rows = await db.all(ATTENDANCE_SQL, start,asOf,MAX_ROWS+1);
  const history = await db.all(HISTORY_SQL, shift(start,-1),asOf,MAX_ROWS+1);
  const scheduled=await db.all(SCHEDULED_SQL, start,asOf,MAX_ROWS+1);
  const windows=await db.all(WINDOWS_SQL, MAX_MEMBERS+1);
  const {input,undated}=buildInput({institutionName,asOf,periodDays,rows,history,scheduled,windows});
  return {input,sourceHash:await sourceHashOf(input,undated),undated};
}

/** 출결만의 해시 — lastContact/lastContactBy 를 뺀 input. "원본(출결·예정일)이 바뀌었나" 판정용(개입·대처 기록은 결과를 오래된 것으로 만들지 않는다). */
export async function attendanceHashOf(input) {
  const items=input.items.map(i=>{ const {lastContact,lastContactBy,...m}=i.metrics; return {memberNo:i.memberNo,metrics:m}; });
  return sourceHashOf({...input,items},0);
}
export async function sourceHashOf(input,undated=0) {
  const bytes = new TextEncoder().encode(JSON.stringify({version:VERSION,input,undated}));
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
}

/**
 * 순수 집계. 네 묶음의 행 모양(D1 과 PC 가 같아야 한다):
 *   rows      [{member_no, class_id, round_no, session_date|null, status|null}]  — 기간 안 출결(활성 등록이 하나라도 있는 회원만)
 *   history   [{member_no, action, recorded_at, recorded_by}]                     — 개입(취소 제외) ∪ 대처, 기간 시작 전날부터
 *   scheduled [{member_no, class_id, session_date, cancelled}]                    — 확정 예정일(활성 등록 회원만)
 *   windows   [{member_no, start_date, end_date}]
 * 정렬은 SQL 이 맡는다(rows: member_no,class_id,round_no · history: member_no,recorded_at · scheduled: member_no,session_date,class_id).
 */
/* ★ 2026-11-11 같은 주 보강 — 출결 키에 날짜가 들어가 한 회차(회원·수업·회차 번호)에 기록이 둘(정규+보강) 있을 수 있다.
   집계는 **회차 단위**로 한다: 그 회차의 대표 행 하나만 센다. 대표 = 출석 > 공결 > 결석 > 미기록, 같으면 늦은 날짜.
   즉 정규 결석 + 보강 출석 = 그 회차 출석(보강으로 메웠다) · 둘 다 결석 = 결석 1회(연속 결석도 회차로 센다).
   날짜 없음·형식 오류·모르는 상태·정수 아닌 회차 행은 합치지 않고 그대로 둔다(아래 검사가 예전처럼 거절·계수한다).
   겹치는 회차가 없으면 rows 를 그대로 돌려준다 — 예전 입력·해시와 같다. */
const ROUND_RANK = {'출석':3,'공결':2,'결석':1};
export function mergeRounds(rows) {
  const out = [], at = new Map();
  for (const r of rows) {
    const ok = r.session_date && date(r.session_date) && (r.status === null || ROUND_RANK[r.status]) && Number.isInteger(r.round_no) && r.round_no >= 1;
    if (!ok) { out.push(r); continue; }
    const k = JSON.stringify([r.member_no, r.class_id, r.round_no]);
    const i = at.get(k);
    if (i === undefined) { at.set(k, out.length); out.push(r); continue; }
    const p = out[i], a = ROUND_RANK[r.status] || 0, b = ROUND_RANK[p.status] || 0;
    if (a > b || (a === b && r.session_date > p.session_date)) out[i] = r;
  }
  return out;
}

export function buildInput({institutionName,asOf,periodDays,rows,history,scheduled,windows}) {
  const start = shift(asOf, 1-periodDays), recent = shift(asOf,1-periodDays/2);
  if ([rows,history,scheduled].some(a=>a.length>MAX_ROWS)||windows.length>MAX_MEMBERS) throw new AnalysisError('ANALYSIS_TOO_LARGE');
  const grouped = new Map(); let undated = 0;
  for (const r of mergeRounds(rows)) {
    if (!r.session_date) { undated++; continue; }
    if (!date(r.session_date)) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    let g = grouped.get(r.member_no);
    if (!g) {
      g = {memberNo:r.member_no, metrics:{present:0,absent:0,excused:0,unknown:0,
        previousPresent:0,previousAbsent:0,consecutive:0,absentClasses:0,lastAbsence:null,lastContact:null,lastContactBy:null,
        days:{confirmed:false,all:emptyDays(),recent:emptyDays(),previous:emptyDays()}}, classes:new Map()};
      grouped.set(r.member_no,g);
    }
    const m = g.metrics;
    if (r.status !== null && !['출석','결석','공결'].includes(r.status)) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    if (r.session_date < recent) {
      if (r.status === '출석') m.previousPresent++;
      if (r.status === '결석') m.previousAbsent++;
      continue;
    }
    const key = {'출석':'present','결석':'absent','공결':'excused'}[r.status];
    if (!key && r.status !== null) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    m[key || 'unknown']++;
    let c = g.classes.get(r.class_id) || {last:0,streak:0,absent:0};
    if (!Number.isInteger(r.round_no) || r.round_no < 1) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    c.streak = r.status === '결석' ? (c.last === r.round_no-1 ? c.streak+1 : 1) : 0;
    c.last = r.round_no;
    if (r.status === '결석') { c.absent++; m.lastAbsence = !m.lastAbsence || r.session_date > m.lastAbsence ? r.session_date : m.lastAbsence; }
    g.classes.set(r.class_id,c);
  }
  // Dates are joined within the trusted business server; class IDs are not sent to AI.
  const actual=new Map(),planned=new Map();
  for(const r of rows) if(r.session_date) {
    const key=JSON.stringify([r.member_no,r.class_id,r.session_date]);
    if(actual.has(key)) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    actual.set(key,r.status);
  }
  for(const s of scheduled) {
    if(!date(s.session_date)) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    let g=grouped.get(s.member_no);
    if(!g){g={memberNo:s.member_no,metrics:{present:0,absent:0,excused:0,unknown:0,previousPresent:0,previousAbsent:0,
      consecutive:0,absentClasses:0,lastAbsence:null,lastContact:null,lastContactBy:null},classes:new Map()};grouped.set(s.member_no,g);}
    const key=JSON.stringify([s.member_no,s.class_id,s.session_date]);
    const a=planned.get(s.member_no)||[];
    a.push({date:s.session_date,cancelled:!!s.cancelled,status:actual.get(key)??null,key});planned.set(s.member_no,a);
  }
  for(const g of grouped.values()) {
    const w=windows.find(w=>w.member_no===g.memberNo);
    const plans=planned.get(g.memberNo)||[];
    const planKeys=new Set(plans.filter(p=>!p.cancelled).map(p=>p.key));
    const memberRows=rows.filter(r=>r.member_no===g.memberNo && r.session_date);
    const conflict=memberRows.some(r=>r.status!==null && !planKeys.has(JSON.stringify([r.member_no,r.class_id,r.session_date])));
    const confirmed=!!w && w.start_date<=start && w.end_date>=asOf && !conflict;
    const data=w?plans:memberRows.map(r=>({date:r.session_date,status:r.status,cancelled:false}));
    g.metrics.days={confirmed,all:combineDays(data),recent:combineDays(data.filter(s=>s.date>=recent)),previous:combineDays(data.filter(s=>s.date<recent))};
    // Missing planned entries must break class streaks, even when no attendance row exists.
    if(confirmed){
      const classes=new Map();
      for(const s of scheduled.filter(s=>s.member_no===g.memberNo && s.session_date>=recent && !s.cancelled)) {
        const key=JSON.stringify([s.member_no,s.class_id,s.session_date]);
        const c=classes.get(s.class_id)||{streak:0,absent:0};
        c.streak=actual.get(key)==='결석'?c.streak+1:0;
        if(actual.get(key)==='결석')c.absent++;
        classes.set(s.class_id,c);
      }
      g.classes=classes;
    }
  }
  for (const r of history) {
    const g = grouped.get(r.member_no);
    if (!g || !contacts.has(r.action)) continue;
    const parsed = Date.parse(r.recorded_at);
    if (!Number.isFinite(parsed)) throw new AnalysisError('ANALYSIS_INVALID_SOURCE');
    const day = new Date(parsed+9*3600000).toISOString().slice(0,10);
    if (day <= asOf && (!g.metrics.lastContact || day >= g.metrics.lastContact)) {
      g.metrics.lastContact=day;
      // Legacy display names or malformed values are never passed through as email.
      g.metrics.lastContactBy=email(r.recorded_by) ? r.recorded_by : null;
    }
  }
  if (grouped.size > MAX_MEMBERS) throw new AnalysisError('ANALYSIS_TOO_LARGE');
  const items = [...grouped.values()].map(g => {
    g.metrics.consecutive = Math.max(0,...[...g.classes.values()].map(c=>c.streak));
    g.metrics.absentClasses = [...g.classes.values()].filter(c=>c.absent>=2).length;
    return {memberNo:g.memberNo,metrics:g.metrics};
  }).sort((a,b)=>a.memberNo.localeCompare(b.memberNo));
  const input = {institutionName,asOf,periodDays,items};
  try { validateInput(input); } catch { throw new AnalysisError('ANALYSIS_INVALID_SOURCE'); }
  return {input,undated};
}

/* PC 가 올리는 input(서버 submit 검증 · PC submit 전 자가 검사 — 양쪽이 **이 한 정의**를 쓴다) 에서 **어느 깊이에서든** 보이면 거절하는 키. contract.exact 가 어차피 추가 키를 전부 거절하지만,
   "이름·전화·메모는 절대 안 간다" 를 이 목록이 따로 못 박는다(변이 검사 대상). 대소문자 무시·부분 일치. */
export const FORBIDDEN_INPUT_KEYS = ['name','phone','memo','reason','email','note','tel','address','birth'];
export function forbiddenKeyIn(value, path='') {
  if (Array.isArray(value)) { for (let i=0;i<value.length;i++) { const f=forbiddenKeyIn(value[i],`${path}[${i}]`); if (f) return f; } return null; }
  if (!value || typeof value !== 'object') return null;
  for (const k of Object.keys(value)) {
    const low=k.toLowerCase();
    if (low!=='institutionname' && FORBIDDEN_INPUT_KEYS.some(f=>low.includes(f))) return `${path}.${k}`;
    const f=forbiddenKeyIn(value[k],`${path}.${k}`); if (f) return f;
  }
  return null;
}
