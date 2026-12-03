// ═══════════════════════════════════════════════════════════════════════════
// 연결 분석 라우트 — v2 "결과 1행만" (2026-10-13 · 설계안 §6-4 · Q10 · Q19 · 부록 C-7)
//
//   웹(관리자 세션)
//     POST /api/analysis/run              server: D1 projection → ANALYSIS → analysis_results 교체(201) / 같은 입력이면 cached(200)
//                                         pc:     analysis.request 사건만 내고 저장된 최신 결과를 돌려준다(202, requested:true)
//     GET  /api/analysis/recommendations  analysis_results 한 행(+feedback·actions). ?runId= 가 그 행과 다르면 404
//     POST /api/analysis/feedback         analysis_feedback (결과와 함께 보관, 결과 교체 시 비움)
//     POST /api/analysis/schedule         설정류 — 두 모드 모두 서버 정본(Q2). pc 모드는 schedule.put 사건을 같은 batch 에
//     POST /api/analysis/action           server: analysis_actions D1 / pc: action.record 사건만(Q3 통과 · D1 무보관)
//   원본 PC(동기화 키 + X-PC-Install)
//     GET  /api/pc/analysis/context       { asOf, termId, termStart, expectedSessions, scheduleWindows, allowedPeriods }
//     POST /api/pc/analysis/submit        { month, termId, periodDays, input } → 검증(실명·전화·메모 금지) → ANALYSIS → 결과 1행 교체
//
// 보관: analysis_results 는 id=1 **한 행**. 실행 이력(analysis_runs)·입력 스냅숏(attendanceSnapshot)은 더 쓰지 않는다.
//       "원본이 바뀌었나" 는 source_hash(입력 해시)로 본다. 하루 3회 한도는 analysis_quota 한 행짜리 카운터.
// 경계: 모델에는 지표·코드만 간다(analysis-worker 불변). PC 가 올리는 input 도 contract.validateInput(추가 키 전부 거절)
//       + 금지 키 훑기(name/phone/memo/…)를 통과해야 ANALYSIS 로 간다. institutionName 은 PC 값을 버리고 서버 값으로 바꾼다.
// ═══════════════════════════════════════════════════════════════════════════
import { requireAdmin, requireInst } from './auth.js';
import { dbFor } from './db.js';
import { todayKst } from './attendance.js';
import { dataModeFor } from './tenant.js';
import { getInstitutionBySlug } from './control.js';
import { outboxStmts, NOW } from './pc-outbox.js';
import { pcGate } from './pcsync.js';
import { readTermCalendar } from './terms.js';
import { projectAnalysis, sourceHashOf, attendanceHashOf, forbiddenKeyIn, AnalysisError } from './analysis-projection.js';
import { VERSION, MAX_AI_ITEMS, MAX_BYTES, REASONS, exact, readJson, recommendations, validateOrders, validateInput, deadline, member,date,email } from '../../analysis-worker/src/contract.js';

export const ALLOWED_PERIODS = [56,112,168];
export const DAILY_RUNS = 3;
const errors = {
  ANALYSIS_TOO_LARGE:'분석 범위가 상한을 넘었습니다. 기간을 줄여 주세요. 일부만 분석하지 않았습니다.',
  ANALYSIS_INVALID_SOURCE:'분석에 사용할 날짜·회원번호·출결 형식을 확인해 주세요. AI에 전송하지 않았습니다.',
  ANALYSIS_DAILY_LIMIT:'오늘의 분석 실행 한도(기관당 3회)에 도달했습니다. 저장된 결과를 확인해 주세요.',
  ANALYSIS_BUSY:'같은 자료의 분석이 진행 중입니다. 잠시 후 저장된 결과를 확인해 주세요.',
  ANALYSIS_INVALID_INPUT:'PC 가 올린 분석 입력의 형식이 맞지 않습니다(허용되지 않은 항목 포함). AI에 전송하지 않았습니다.',
};
const idOK = v => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);
const monthOK = v => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
/* ── 관문 ─────────────────────────────────────────────────────────────────── */
async function gate(c) {
  c.header('Cache-Control','no-store');
  const u = await requireAdmin(c.env,c.req.raw);
  if (!u.ok) return {res:c.json({ok:false,error:u.error},u.status)};
  const t = requireInst(u);
  if (!t.ok) return {res:c.json({ok:false,error:t.error},t.status)};
  const d = dbFor(c.env,t);
  if (!d.ok) return {res:c.json({ok:false,error:d.error},d.status)};
  /* pcMode 는 'pc' 일 때만 — 'pc-migrating' 은 서버에 아직 자료가 있으므로 server 경로 그대로. */
  const pcMode = (await dataModeFor(c.env,d.instId)).mode === 'pc';
  return {db:d.db, instId:d.instId, institutionName:u.institution?.name,actorEmail:email(u.email)?u.email:null,pcMode};
}
/**
 * 원본 PC 관문 — pcsync.js 의 pcGate 를 그대로 쓴다(동기화 키 → 기관 D1 → 모드 → X-PC-Install → 요청 카운터).
 * 'pc' 모드에서만 열고, bind:true — PC 가 inbox 보다 분석을 먼저 불러도 설치 식별자를 묶는다(통합 2026-10-14, 재구현 삭제).
 */
async function pcAnalysisGate(c) {
  c.header('Cache-Control','no-store');
  const g = await pcGate(c,{modes:['pc'],bind:true});
  if (!g.ok) return {res:g.res};
  let institutionName=null;
  try { institutionName=(await getInstitutionBySlug(c.env,g.slug))?.name||null; } catch { institutionName=null; }
  return {db:g.db,instId:g.instId,slug:g.slug,institutionName,pcMode:true};
}
function safeRoute(handler,which=gate) {
  return async c => {
    try { const g=await which(c); return g.res || await handler(c,g); }
    catch(e) {
      const known=errors[e.message];
      return c.json({ok:false,error:known || '분석을 완료하지 못했습니다. 분석용 DB 설정과 입력 자료를 확인해 주세요.',...(known?{code:e.message}:{})},e instanceof AnalysisError ? e.status : 503);
    }
  };
}

/* ── 저장·표시 ─────────────────────────────────────────────────────────────── */
const attendanceOnly = metrics => {
  const {lastContact,lastContactBy,...attendance}=metrics;return attendance;
};
const readRow = db => db.one('SELECT id,month,term_id,period_days,mode,source,run_id,source_hash,result_json,created_at FROM analysis_results WHERE id=1');
async function renderStored(db,row) {
  const feedback=await db.all('SELECT member_no,decision FROM analysis_feedback ORDER BY member_no');
  const actions=await db.all('SELECT id,member_no,action,recorded_at,recorded_by FROM analysis_actions ORDER BY recorded_at,id LIMIT 2501');
  const result={...JSON.parse(row.result_json),runId:row.run_id,createdAt:row.created_at,month:row.month,termId:row.term_id,source:row.source,
    feedback:feedback.map(f=>({memberNo:f.member_no,decision:f.decision})),
    actions:actions.map(r=>({id:r.id,memberNo:r.member_no,action:r.action,recordedAt:r.recorded_at,recordedBy:email(r.recorded_by)?r.recorded_by:null}))};
  delete result.attendanceSnapshot;   /* 이행으로 옮긴 옛 결과에 남아 있어도 내보내지 않는다 */
  delete result.attendanceHash;
  return result;
}
/** 결과 한 행 교체 + 피드백·대처 비우기 — 한 batch. 추가 준비질의(pc 사건 등)는 뒤에 붙인다. */
function replaceStmts(db,{month,termId,periodDays,mode,source,runId,sourceHash,result}) {
  return [
    db.stmt(`INSERT INTO analysis_results(id,month,term_id,period_days,mode,source,run_id,source_hash,result_json,created_at)
      VALUES(1,?1,?2,?3,?4,?5,?6,?7,?8,${NOW})
      ON CONFLICT(id) DO UPDATE SET month=excluded.month,term_id=excluded.term_id,period_days=excluded.period_days,mode=excluded.mode,
        source=excluded.source,run_id=excluded.run_id,source_hash=excluded.source_hash,result_json=excluded.result_json,created_at=excluded.created_at`,
      month,termId,periodDays,mode,source,runId,sourceHash,JSON.stringify(result)),
    db.stmt('DELETE FROM analysis_feedback'),
    db.stmt('DELETE FROM analysis_actions'),
  ];
}
/** 하루 3회 한도·진행 중 표시를 **한 문장**으로 예약한다. 진행 중이던 것이 2분 넘게 안 끝나면 실패로 보고 자리를 넘긴다. */
async function reserve(db,day,hash) {
  const r=await db.run(`INSERT INTO analysis_quota(id,day,runs,running_hash,running_at) VALUES(1,?1,1,?2,${NOW})
    ON CONFLICT(id) DO UPDATE SET runs=CASE WHEN analysis_quota.day=excluded.day THEN analysis_quota.runs+1 ELSE 1 END,
      day=excluded.day,running_hash=excluded.running_hash,running_at=excluded.running_at
    WHERE (analysis_quota.day<>excluded.day OR analysis_quota.runs<?3)
      AND (analysis_quota.running_hash IS NULL OR analysis_quota.running_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-2 minutes'))`,day,hash,DAILY_RUNS);
  if (r.meta?.changes) return;
  const q=await db.one('SELECT day,runs,running_hash,running_at FROM analysis_quota WHERE id=1');
  const running=q?.running_hash && q.running_at>=new Date(Date.now()-120000).toISOString();
  if (running) throw new AnalysisError('ANALYSIS_BUSY',409);
  throw new AnalysisError('ANALYSIS_DAILY_LIMIT',429);
}
const release = db => db.run('UPDATE analysis_quota SET running_hash=NULL,running_at=NULL WHERE id=1');

/** ANALYSIS 서비스 바인딩 호출(12초 데드라인 · 실패는 fallback). 입력은 contract 를 통과한 input 그대로. */
export async function analyze(env,input) {
  const ranked=recommendations(input), candidates=ranked.slice(0,MAX_AI_ITEMS);
  let mode='rules', orders=candidates.map(r=>r.codes);
  if (env.ANALYSIS?.fetch && candidates.length) {
    try {
      const output=await deadline((async()=>{
        const r=await env.ANALYSIS.fetch(new Request('https://analysis.internal/analyze',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)
        }));
        if (!r.ok) throw new Error();
        return readJson(r,20000);
      })(),12000);
      exact(output,['ok','version','mode','orders']);
      if (output.ok!==true || output.version!==VERSION || !['ai','rules','fallback'].includes(output.mode)) throw new Error();
      orders=validateOrders({orders:output.orders},candidates); mode=output.mode;
    } catch { mode='fallback'; }
  }
  return {mode,
    items:ranked.map((r,i)=>{ const codes=orders[i] || r.codes; return {...r,codes,explanation:codes.map(k=>REASONS[k]).join(' ')}; }),
    aiReviewed:mode==='ai'?candidates.length:0};
}
/** 저장할 결과 — attendanceSnapshot(전체 입력 스냅숏) 없음. 추천 회원의 지표(items[].metrics)는 화면이 쓰므로 남는다. */
async function buildResult({input,undated,analysis,month,termId,source}) {
  return {asOf:input.asOf,periodDays:input.periodDays,version:VERSION,mode:analysis.mode,month,termId:termId??null,source,
    attendanceHash:await attendanceHashOf(input),   /* 스냅숏 대신 — 출결·예정일 변경 감지용 해시 한 줄 */
    analyzedMembers:input.items.length,undatedRows:undated,
    unconfirmedMembers:input.items.filter(i=>!i.metrics.days.confirmed).length,
    aiReviewed:analysis.aiReviewed,items:analysis.items};
}
/** 분석 실행 + 결과 1행 교체. 호출자가 한도 예약·해제를 맡는다. */
async function runAndStore(c,g,{input,undated,sourceHash,month,termId,source,extraStmts=[]}) {
  const analysis=await analyze(c.env,input);
  const result=await buildResult({input,undated,analysis,month,termId,source});
  const runId=crypto.randomUUID();
  await g.db.batch([...replaceStmts(g.db,{month,termId,periodDays:input.periodDays,mode:analysis.mode,source,runId,sourceHash,result}),...extraStmts]);
  return runId;
}
/** 현재 학기(오늘이 든 학기 → 없으면 가장 최근에 끝난 학기 → 없으면 첫 학기). PC 의 termWindow 와 같은 순서. */
async function currentTerm(db,today) {
  const {termCalendar}=await readTermCalendar(db);
  const terms=[...termCalendar.terms].sort((a,b)=>a.start.localeCompare(b.start));
  if (!terms.length) return {termId:null,termStart:null};
  const cur=terms.find(t=>t.start<=today && today<=t.end) || [...terms].reverse().find(t=>t.end<today) || terms[0];
  return {termId:cur.id,termStart:cur.start};
}

export function registerAnalysisRoutes(app) {
  app.post('/api/analysis/run',safeRoute(async(c,g)=>{
    let body;
    try { body=await readJson(c.req.raw,200); exact(body,['periodDays']);
      if (!ALLOWED_PERIODS.includes(body.periodDays)) throw new Error();
    } catch { return c.json({ok:false,error:'분석 기간만 지정할 수 있습니다(56·112·168일).'},400); }
    const day=todayKst();
    if (g.pcMode) {
      /* pc 모드 — 서버에는 개입·전 학기 출결이 없다. 계산은 원본 PC 가 한다: 요청 사건만 남기고 저장된 최신 결과를 돌려준다. */
      const month=day.slice(0,7);
      await g.db.batch(outboxStmts(g.db,[{kind:'analysis.request',key:month,payload:{requestedBy:g.actorEmail||'',periodDays:body.periodDays}}]));
      const row=await readRow(g.db);
      return c.json({ok:true,requested:true,source:'pc',result:row?{...await renderStored(g.db,row),stale:row.source!=='pc'}:null},202);
    }
    const {input,sourceHash,undated}=await projectAnalysis(g.db,g.institutionName,day,body.periodDays);
    const existing=await readRow(g.db);
    if (existing && existing.source_hash===sourceHash && existing.period_days===body.periodDays) {
      return c.json({ok:true,cached:true,result:{...await renderStored(g.db,existing),stale:false}});
    }
    await reserve(g.db,day,sourceHash);
    try {
      await runAndStore(c,g,{input,undated,sourceHash,month:day.slice(0,7),termId:(await currentTerm(g.db,day)).termId,source:'server'});
      const row=await readRow(g.db);
      // Detect changed source before answering; stale output is explicit, never an action trigger.
      const fresh=await projectAnalysis(g.db,g.institutionName,day,body.periodDays);
      return c.json({ok:true,cached:false,result:{...await renderStored(g.db,row),stale:(await attendanceHashOf(fresh.input))!==JSON.parse(row.result_json).attendanceHash}},201);
    } finally { await release(g.db); }
  }));
  app.get('/api/analysis/recommendations',safeRoute(async(c,g)=>{
    if ([...new URL(c.req.url).searchParams.keys()].some(k=>k!=='runId')) return c.json({ok:false,error:'허용되지 않은 조회 조건입니다.'},400);
    const id=c.req.query('runId');
    if (id && !idOK(id)) return c.json({ok:false,error:'올바른 분석 ID가 아닙니다.'},400);
    const row=await readRow(g.db);
    if (!row || (id && row.run_id!==id)) return id?c.json({ok:false,error:'분석 결과가 없습니다.'},404):c.json({ok:true,result:null});
    const result=await renderStored(g.db,row);
    if (g.pcMode) result.stale=row.source!=='pc';   /* PC 가 계산한 결과만 현행. 전환 전 서버 결과는 오래된 것으로 표시 */
    else {
      result.stale=result.asOf!==todayKst() || result.version!==VERSION;
      if (!result.stale) {
        try { result.stale=(await attendanceHashOf((await projectAnalysis(g.db,g.institutionName,result.asOf,row.period_days)).input))!==JSON.parse(row.result_json).attendanceHash; }
        catch { result.stale=true; }
      }
    }
    return c.json({ok:true,result});
  }));
  app.post('/api/analysis/feedback',safeRoute(async(c,g)=>{
    let b;
    try { b=await readJson(c.req.raw,500);exact(b,['runId','memberNo','decision']);
      if (!idOK(b.runId)||!member(b.memberNo)||!['needed','not_needed','pending'].includes(b.decision)) throw new Error();
    } catch { return c.json({ok:false,error:'확인 결과의 형식이 올바르지 않습니다.'},400); }
    const row=await readRow(g.db);
    if (!row || row.run_id!==b.runId || !JSON.parse(row.result_json).items.some(i=>i.memberNo===b.memberNo)) return c.json({ok:false,error:'해당 분석 대상이 없습니다.'},404);
    await g.db.run(`INSERT INTO analysis_feedback(member_no,decision) VALUES(?1,?2)
      ON CONFLICT(member_no) DO UPDATE SET decision=excluded.decision,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')`,b.memberNo,b.decision);
    return c.json({ok:true});
  }));
  // One confirmed calendar replaces one member's whole calendar snapshot, atomically. 설정류는 두 모드 모두 서버 정본(Q2).
  app.post('/api/analysis/schedule',safeRoute(async(c,g)=>{
    let b;
    try {
      b=await readJson(c.req.raw,120000);exact(b,['memberNo','startDate','endDate','sessions']);
      if(!member(b.memberNo)||!date(b.startDate)||!date(b.endDate)||b.startDate>b.endDate||
        Date.parse(b.endDate)-Date.parse(b.startDate)>366*86400000||!Array.isArray(b.sessions)||b.sessions.length>1000)throw new Error();
      const seen=new Set();
      for(const s of b.sessions){
        exact(s,['classId','date','cancelled']);
        if(typeof s.classId!=='string'||!s.classId||s.classId.length>100||!date(s.date)||s.date<b.startDate||s.date>b.endDate||typeof s.cancelled!=='boolean')throw new Error();
        const key=JSON.stringify([s.classId,s.date]);if(seen.has(key))throw new Error();seen.add(key);
      }
    } catch {return c.json({ok:false,error:'회원별 전체 프로그램 예정일과 적용 기간을 확인해 주세요.'},400);}
    const enrol=await g.db.all('SELECT class_id FROM enrollments WHERE member_no=?1',b.memberNo);
    if(!enrol.length||b.sessions.some(s=>!enrol.some(e=>e.class_id===s.classId)))return c.json({ok:false,error:'이 기관 회원의 등록 프로그램만 반영할 수 있습니다.'},404);
    const stmts=[
      g.db.stmt('DELETE FROM connection_expected_sessions WHERE member_no=?1',b.memberNo),
      g.db.stmt('INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES(?1,?2,?3) ON CONFLICT(member_no) DO UPDATE SET start_date=excluded.start_date,end_date=excluded.end_date',b.memberNo,b.startDate,b.endDate),
      ...b.sessions.map(s=>g.db.stmt('INSERT INTO connection_expected_sessions(member_no,class_id,session_date,cancelled) VALUES(?1,?2,?3,?4)',b.memberNo,s.classId,s.date,Number(s.cancelled))),
    ];
    /* pc 모드 — 같은 batch 에 schedule.put 사건(부록 C-1: key memberNo, payload {startDate,endDate}). PC 는 예정일 전체를 context 로 다시 받는다. */
    if (g.pcMode) stmts.push(...outboxStmts(g.db,[{kind:'schedule.put',key:b.memberNo,payload:{startDate:b.startDate,endDate:b.endDate}}]));
    await g.db.batch(stmts);
    return c.json({ok:true});
  }));
  app.post('/api/analysis/action',safeRoute(async(c,g)=>{
    let b;
    const allowed=['유선연락','문자회신','대면','보류','이상없음'];
    try{b=await readJson(c.req.raw,600);exact(b,['runId','memberNo','action','requestId']);
      if(!idOK(b.runId)||!idOK(b.requestId)||!member(b.memberNo)||!allowed.includes(b.action))throw new Error();
    }catch{return c.json({ok:false,error:'대처 종류를 선택해 주세요. 내용은 전송하지 않습니다.'},400);}
    if(!g.actorEmail)return c.json({ok:false,error:'담당자 이메일을 확인할 수 없습니다.'},403);
    const row=await readRow(g.db);
    const stored=row && row.run_id===b.runId ? JSON.parse(row.result_json) : null;
    const item=stored && stored.items.find(i=>i.memberNo===b.memberNo);
    if(!item)return c.json({ok:false,error:'해당 기관의 연결추천 대상이 아닙니다.'},404);
    if (g.pcMode) {
      /* pc 모드 — D1 에 남기지 않는다(Q3). requestId 를 opId 로 써서 같은 요청은 한 사건이다(PC 저장소도 id 멱등). */
      const dup=await g.db.one('SELECT kind FROM pc_outbox WHERE op_id=?1',b.requestId);
      if (dup) return dup.kind==='action.record'?c.json({ok:true,source:'pc'}):c.json({ok:false,error:'이미 사용된 요청입니다.'},409);
      await g.db.batch(outboxStmts(g.db,[{kind:'action.record',key:b.requestId,opId:b.requestId,
        payload:{memberNo:b.memberNo,action:b.action,recordedBy:g.actorEmail,recordedAt:new Date().toISOString(),resultMonth:row.month}}]));
      return c.json({ok:true,source:'pc'});
    }
    const prior=await g.db.one('SELECT member_no,action FROM analysis_actions WHERE id=?1',b.requestId);
    if(prior)return prior.member_no===b.memberNo&&prior.action===b.action?c.json({ok:true}):c.json({ok:false,error:'이미 사용된 요청입니다.'},409);
    const fresh=await projectAnalysis(g.db,g.institutionName,todayKst(),row.period_days);
    const current=fresh.input.items.find(i=>i.memberNo===b.memberNo);
    if(stored.asOf!==todayKst()||!current||JSON.stringify(attendanceOnly(current.metrics))!==JSON.stringify(attendanceOnly(item.metrics)))
      return c.json({ok:false,error:'해당 회원의 출결·예정일이 변경되었습니다. 다시 분석해 주세요.'},409);
    await g.db.run('INSERT INTO analysis_actions(id,member_no,action,recorded_by) VALUES(?1,?2,?3,?4) ON CONFLICT DO NOTHING',b.requestId,b.memberNo,b.action,g.actorEmail);
    const saved=await g.db.one('SELECT member_no,action FROM analysis_actions WHERE id=?1',b.requestId);
    if(saved&&(saved.member_no!==b.memberNo||saved.action!==b.action))
      return c.json({ok:false,error:'이미 사용된 요청입니다.'},409);
    return c.json({ok:true});
  }));

  /* ── 원본 PC ─────────────────────────────────────────────────────────────── */
  app.get('/api/pc/analysis/context',safeRoute(async(c,g)=>{
    const asOf=todayKst();
    const {termId,termStart}=await currentTerm(g.db,asOf);
    const windows=await g.db.all('SELECT member_no,start_date,end_date FROM connection_schedule_windows ORDER BY member_no');
    const expected=await g.db.all('SELECT member_no,class_id,session_date,cancelled FROM connection_expected_sessions ORDER BY member_no,session_date,class_id');
    return c.json({ok:true,asOf,termId,termStart,
      scheduleWindows:windows.map(w=>({memberNo:w.member_no,startDate:w.start_date,endDate:w.end_date})),
      expectedSessions:expected.map(s=>({memberNo:s.member_no,classId:s.class_id,sessionDate:s.session_date,cancelled:!!s.cancelled})),
      allowedPeriods:ALLOWED_PERIODS});
  },pcAnalysisGate));
  app.post('/api/pc/analysis/submit',safeRoute(async(c,g)=>{
    let b;
    try {
      b=await readJson(c.req.raw,MAX_BYTES);exact(b,['month','termId','periodDays','input']);
      if(!monthOK(b.month)||b.month>todayKst().slice(0,7)||!ALLOWED_PERIODS.includes(b.periodDays)) throw new Error();
      if(b.termId!==null&&(typeof b.termId!=='string'||!b.termId||b.termId.length>80)) throw new Error();
    } catch { return c.json({ok:false,code:'ANALYSIS_BAD_REQUEST',error:'month(YYYY-MM)·termId·periodDays(56·112·168)·input 만 보낼 수 있습니다.'},400); }
    /* 실명 경계 — 금지 키가 어느 깊이에든 있으면 거절, 그다음 contract 전체 검증. 거절한 값은 응답에 되돌리지 않는다. */
    const hit=forbiddenKeyIn(b.input);
    if (hit) return c.json({ok:false,code:'ANALYSIS_INVALID_INPUT',error:errors.ANALYSIS_INVALID_INPUT,at:hit},400);
    let input;
    try {
      input=validateInput(structuredClone(b.input));
      if (input.periodDays!==b.periodDays || input.asOf.slice(0,7)!==b.month || input.asOf>todayKst()) throw new Error();
    } catch { return c.json({ok:false,code:'ANALYSIS_INVALID_INPUT',error:errors.ANALYSIS_INVALID_INPUT},400); }
    input.institutionName=g.institutionName||input.institutionName;   /* PC 가 적은 이름은 쓰지 않는다 — 서버 정본 */
    const sourceHash=await sourceHashOf(input,0);
    const existing=await readRow(g.db);
    if (existing && existing.source_hash===sourceHash && existing.month===b.month) {
      return c.json({ok:true,cached:true,result:await renderStored(g.db,existing)});
    }
    await reserve(g.db,todayKst(),sourceHash);
    try {
      await runAndStore(c,g,{input,undated:0,sourceHash,month:b.month,termId:b.termId,source:'pc'});
      return c.json({ok:true,cached:false,result:await renderStored(g.db,await readRow(g.db))});
    } finally { await release(g.db); }
  },pcAnalysisGate));
}
