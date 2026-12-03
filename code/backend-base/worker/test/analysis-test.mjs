import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Hono } from 'hono';
import { pickApp, loadAnalysisWorker } from './impl.mjs';
import { makeD1 } from './d1-shim.mjs';
import { registerInstitution,setupInstitution } from '../src/control.js';
import { issueSessionToken,issueClassPass } from '../src/auth.js';
import { todayKst } from '../src/attendance.js';
import { registerAnalysisRoutes } from '../src/analysis-routes.js';
import { projectAnalysis } from '../src/analysis-projection.js';
import {combineDays} from '../src/analysis-days.js';
const isolated=await loadAnalysisWorker();   /* W16: TC_ANALYSIS_IMPL 로 JS·Rust 분석 워커 선택 */
import { validateInput, recommendations, VERSION, MODEL, REASONS } from '../../analysis-worker/src/contract.js';

const read=p=>fs.readFileSync(new URL(p,import.meta.url),'utf8');
const schema=read('../../sql/schema-d1.sql')+read('../../sql/migrate-d1-analysis.sql')+read('../../sql/migrate-d1-analysis-v2.sql');
const env={CONTROL:makeD1(read('../../sql/schema-control.sql')),DB_YH:makeD1(schema),DB_ZZ:makeD1(schema),
  DEV_EMAIL_DOMAIN:'dev.example.org',SESSION_JWT_SECRET:'analysis-test-only-secret-012345678901234567890'};
for (const [slug,domain] of [['yh','test-yh.or.kr'],['zz','test-zz.or.kr']]) {
  await registerInstitution(env,'pm@dev.example.org',domain,slug);
  await setupInstitution(env,`adm@${domain}`,domain,{name:`시험기관 ${slug}`});
}
const token=await issueSessionToken(env,{email:'adm@test-yh.or.kr',provider:'test'});
const other=await issueSessionToken(env,{email:'adm@test-zz.or.kr',provider:'test'});
const staff=await issueSessionToken(env,{email:'staff@test-yh.or.kr',provider:'test'});
const dev=await issueSessionToken(env,{email:'pm@dev.example.org',provider:'test'});
const inst=env.CONTROL._raw.prepare("SELECT id FROM institutions WHERE slug='yh'").get();
const teacher=await issueClassPass(env,{instId:inst.id,slug:'yh',classId:'c1',className:'비밀수업',tch:'비밀강사',by:'test',code:'246810'});
const day=todayKst(), shift=n=>new Date(Date.parse(day)+n*86400000).toISOString().slice(0,10);
function seed(db){
  const raw=db._raw;
  raw.exec(`INSERT INTO classes(id,name,day,cap) VALUES ('c1','비밀수업','월',20),('c2','숨긴수업','화',20);
    INSERT INTO members(member_no,name,phone) VALUES('M001','비밀이름','01012345678'),('M002','다른이름','01087654321');
    INSERT INTO enrollments(id,class_id,member_no) VALUES(1,'c1','M001'),(2,'c2','M001'),(3,'c1','M002');`);
  for(let n=1;n<=8;n++) raw.prepare('INSERT INTO attendance(enrollment_id,round_no,session_date,status,recorded_by) VALUES(1,?,?,?,?)')
    .run(n,shift(n<=4?-50+n:-8+n),n<=4?'출석':'결석','secret-staff@example.com');
  raw.prepare("INSERT INTO attendance(enrollment_id,round_no,session_date,status) VALUES(3,1,?,'출석')").run(day);
  raw.prepare("INSERT INTO absence_interventions(class_id,member_no,session_date,action,reasons,recorded_by,recorded_at) VALUES('c1','M001',?,'메모','건강,입원','secret-staff@example.com',?)")
    .run(day,`${day}T00:00:00Z`);
  raw.prepare("INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES('M001',?,?),('M002',?,?)").run(shift(-167),day,shift(-167),day);
  raw.exec("INSERT INTO connection_expected_sessions(member_no,class_id,session_date) SELECT e.member_no,e.class_id,a.session_date FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id");
}
seed(env.DB_YH);seed(env.DB_ZZ);
/* [1-2] 출입증은 요청마다 기관 DB 의 지금 코드와 맞춰 본다 — 발급에 쓴 코드를 심어 둔다. */
env.DB_YH._raw.prepare("INSERT INTO instructor_codes(class_id,code) VALUES('c1','246810')").run();
const partialApp=new Hono();registerAnalysisRoutes(partialApp);
const app=await pickApp(()=>partialApp);   /* W16: TC_WORKER_IMPL 로 JS(부분 앱)·전체 앱·Rust 선택 */
const captures=[], modelCaptures=[];
let modelReply='good';
env.ANALYSIS={fetch:async request=>{
  const value=await request.clone().json();captures.push(value);
  return isolated.fetch(request,{ENABLE_AI:'true',AI:{run:async(model,payload)=>{
    modelCaptures.push({model,payload});assert.equal(model,MODEL);
    const items=JSON.parse(payload.messages[1].content);
    return {response:modelReply==='good'?JSON.stringify({orders:items.map(i=>[...i.codes].reverse())}):modelReply};
  }}});
}};
async function call(path,body,auth=token){
  const response=await app.request(path,{method:body===undefined?'GET':'POST',
    headers:auth?{Authorization:`Bearer ${auth}`}:{},...(body===undefined?{}:{body:JSON.stringify(body)})},env);
  return {status:response.status,json:await response.json(),headers:response.headers};
}
let passed=0;
async function check(name,fn){await fn();passed++;console.log(`✓ ${name}`);}
let first;
await check('Cloudflare JSON 응답 객체·무료량 초과 시 안전한 대체',async()=>{
  const {input}=await projectAnalysis({all:async(sql,...args)=>env.DB_YH.prepare(sql).bind(...args).all().then(r=>r.results)},'시험기관',day,56);
  const request=()=>new Request('https://internal/analyze',{method:'POST',body:JSON.stringify(input)});
  const structured=await isolated.fetch(request(),{ENABLE_AI:'true',AI:{run:async(_model,payload)=>{
    assert.deepEqual(payload.response_format,{type:'json_object'});
    assert.equal(payload.max_tokens,1200);
    return {response:{orders:JSON.parse(payload.messages[1].content).map(i=>i.codes)}};
  }}});
  assert.equal((await structured.json()).mode,'ai');
  let calls=0;
  const limited=await isolated.fetch(request(),{ENABLE_AI:'true',AI:{run:async()=>{calls++;throw new Error('3036 free allocation exceeded');}}});
  assert.equal((await limited.json()).mode,'fallback');assert.equal(calls,1);
});
await check('관리자 실행·SQL 집계·AI 근거 순서·저장',async()=>{
  const r=await call('/api/analysis/run',{periodDays:56});assert.equal(r.status,201,JSON.stringify(r.json));
  first=r.json.result;assert.equal(first.mode,'ai');assert.equal(first.items.length,1);
  assert.equal(first.items[0].memberNo,'M001');assert.equal(first.items[0].rate,1);
  assert.equal(first.items[0].previousRate,0);assert.equal(first.items[0].metrics.consecutive,4);
  assert.equal(first.items[0].priority,'first');assert.equal(r.headers.get('cache-control'),'no-store');
});
await check('실명·전화·직원·사유·수업명은 서비스/모델 입력 및 결과에서 제외',async()=>{
  const text=JSON.stringify({captures,modelCaptures,first});
  for(const forbidden of ['비밀이름','다른이름','01012345678','01087654321','secret-staff','건강','입원','비밀수업','숨긴수업','recorded_by','reasons']) assert(!text.includes(forbidden),forbidden);
  assert.equal(captures[0].institutionName,'시험기관 yh');assert.equal(captures[0].items[0].memberNo,'M001');
  assert(!JSON.stringify(modelCaptures).includes('M001'));assert(!JSON.stringify(modelCaptures).includes('시험기관'));
});
await check('동일 입력 재실행은 저장 결과 재사용·추가 AI 호출 없음',async()=>{
  const count=modelCaptures.length;const r=await call('/api/analysis/run',{periodDays:56});
  assert.equal(r.status,200);assert(r.json.cached);assert.equal(modelCaptures.length,count);
});
await check('무인증·직원·개발자·강사 실행/조회/피드백 차단',async()=>{
  for(const auth of [null,staff,dev,teacher]) for(const [path,body] of [
    ['/api/analysis/run',{periodDays:56}],['/api/analysis/recommendations',undefined],
    ['/api/analysis/feedback',{runId:first.runId,memberNo:'M001',decision:'needed'}]]) {
    assert((await call(path,body,auth)).status>=400);
  }
});
await check('동일 회원번호가 있는 다른 기관의 결과·피드백 차단',async()=>{
  assert.equal((await call(`/api/analysis/recommendations?runId=${first.runId}`,undefined,other)).status,404);
  assert.equal((await call('/api/analysis/feedback',{runId:first.runId,memberNo:'M001',decision:'needed'},other)).status,404);
  assert.equal((await call('/api/analysis/recommendations',undefined,other)).json.result,null);
});
await check('요청 기관 변경·이름·메모·알 수 없는 필드 거절',async()=>{
  for(const extra of [{institutionName:'zz'},{memberNo:'M001'},{name:'비밀'},{memo:'비밀'}])
    assert.equal((await call('/api/analysis/run',{periodDays:56,...extra})).status,400);
  assert.equal((await call('/api/analysis/recommendations?institution=zz')).status,400);
  assert.equal((await call('/api/analysis/feedback',{runId:first.runId,memberNo:'M001',decision:'needed',memo:'비밀'})).status,400);
});
await check('피드백 허용 코드 저장·미추천 대상 거절·캐시에도 반영',async()=>{
  assert.equal((await call('/api/analysis/feedback',{runId:first.runId,memberNo:'M001',decision:'needed'})).status,200);
  assert.equal((await call('/api/analysis/feedback',{runId:first.runId,memberNo:'M002',decision:'needed'})).status,404);
  const r=await call('/api/analysis/run',{periodDays:56});assert.equal(r.json.result.feedback[0].decision,'needed');
});
await check('분석 Worker는 모든 중첩 위치의 추가 키·회원번호 형식을 거절',async()=>{
  const variants=[];
  let x=structuredClone(captures[0]);x.name='비밀';variants.push(x);
  x=structuredClone(captures[0]);x.items[0].name='비밀';variants.push(x);
  x=structuredClone(captures[0]);x.items[0].metrics.memo='비밀';variants.push(x);
  for(const v of ['홍길동','010-1234-5678','01012345678','a@example.com']) {x=structuredClone(captures[0]);x.items[0].memberNo=v;variants.push(x);}
  x=structuredClone(captures[0]);x.items[0].metrics.absent=-1;variants.push(x);
  x=structuredClone(captures[0]);x.items.push(x.items[0]);variants.push(x);
  let calls=0;
  for(const input of variants){
    const r=await isolated.fetch(new Request('https://internal/analyze',{method:'POST',body:JSON.stringify(input)}),{ENABLE_AI:'true',AI:{run:()=>{calls++;}}});
    assert.equal(r.status,400);
  }
  assert.equal(calls,0);
});
await check('모델 환각·임의 회원번호·추가 코드·중복 코드는 기본 설명으로 대체',async()=>{
  for(const bad of ['홍길동 01012345678',JSON.stringify({orders:[['unknown']]}),JSON.stringify({orders:[['change','change','noContact']]}),JSON.stringify({orders:[['change']],memberNo:'M002'})]){
    const r=await isolated.fetch(new Request('https://internal/analyze',{method:'POST',body:JSON.stringify(captures[0])}),{ENABLE_AI:'true',AI:{run:async()=>({response:bad})}});
    const body=await r.json();assert.equal(body.mode,'fallback');assert.deepEqual(body.orders,recommendations(captures[0]).map(c=>c.codes));
    assert(!JSON.stringify(body).includes('01012345678'));
  }
});
await check('정상 형식이지만 변조된 분석 서비스 응답도 업무 서버에서 거절',async()=>{
  const old=env.ANALYSIS;env.ANALYSIS={fetch:async()=>Response.json({ok:true,version:VERSION,mode:'ai',orders:[['evil']]})};
  const r=await call('/api/analysis/run',{periodDays:112});assert.equal(r.status,201);assert.equal(r.json.result.mode,'fallback');
  assert(!JSON.stringify(r.json).includes('evil'));env.ANALYSIS=old;
});
await check('결과는 1행뿐 — 이전 runId 는 404, 출결 수정 후 저장 결과는 오래된 결과로 표시(스냅숏 없이 해시로)',async()=>{
  assert.equal(env.DB_YH._raw.prepare('SELECT COUNT(*) AS n FROM analysis_results').get().n,1);
  assert.equal((await call(`/api/analysis/recommendations?runId=${first.runId}`)).status,404);
  const before=await call('/api/analysis/recommendations');assert.equal(before.json.result.stale,false);
  assert(!('attendanceSnapshot' in before.json.result));
  assert(!env.DB_YH._raw.prepare('SELECT result_json FROM analysis_results').get().result_json.includes('attendanceSnapshot'));
  env.DB_YH._raw.exec("UPDATE attendance SET status='공결' WHERE enrollment_id=1 AND round_no=8");
  const r=await call('/api/analysis/recommendations');assert(r.json.result.stale);
});
await check('공결·미입력·누락 회차는 연속 결석을 끊고 미입력을 결석으로 세지 않음',async()=>{
  const raw=env.DB_YH._raw;
  raw.exec("UPDATE attendance SET status=NULL WHERE enrollment_id=1 AND round_no=8");
  const db={all:async(sql,...b)=>(await env.DB_YH.prepare(sql).bind(...b).all()).results};
  const p=await projectAnalysis(db,'시험기관',day,56),m=p.input.items.find(i=>i.memberNo==='M001').metrics;
  assert.equal(m.consecutive,0);assert.equal(m.unknown,1);assert.equal(m.absent,3);assert.equal(m.excused,0);
});
await check('취소·미래 연락은 제외하고 유선연락의 연결 성공은 추론하지 않음',async()=>{
  const raw=env.DB_YH._raw;
  raw.prepare("INSERT INTO absence_interventions(class_id,member_no,session_date,action,recorded_by,recorded_at,deleted_at) VALUES('c1','M001',?,'유선연락','secret',?,?)").run(day,day+'T00:00:00Z',day);
  raw.prepare("INSERT INTO absence_interventions(class_id,member_no,session_date,action,recorded_by,recorded_at) VALUES('c1','M001',?,'유선연락','secret',?)").run(day,shift(1)+'T00:00:00Z');
  const db={all:async(sql,...b)=>(await env.DB_YH.prepare(sql).bind(...b).all()).results};
  const p=await projectAnalysis(db,'시험기관',day,56);assert.equal(p.input.items[0].metrics.lastContact,null);
});
await check('일일 3회 예약은 실패·기간 변경 포함, 추가 호출 차단',async()=>{
  const r=await call('/api/analysis/run',{periodDays:168});assert.equal(r.status,201);
  env.DB_YH._raw.exec("UPDATE attendance SET status='출석' WHERE enrollment_id=1 AND round_no=7");
  const count=captures.length;assert.equal((await call('/api/analysis/run',{periodDays:56})).status,429);
  assert.equal(captures.length,count);
});
await check('분석 상한은 일부 결과를 내지 않고 거절',async()=>{
  const huge={all:async()=>Array(20001).fill({})};await assert.rejects(()=>projectAnalysis(huge,'시험기관',day,56),/ANALYSIS_TOO_LARGE/);
});
await check('모델 연결 비활성화 시 모델 호출 없음',async()=>{
  const r=await isolated.fetch(new Request('https://internal/analyze',{method:'POST',body:JSON.stringify(captures[0])}),{ENABLE_AI:'false',AI:{run:()=>{throw new Error('must not run');}}});
  assert.equal((await r.json()).mode,'rules');
});
await check('담당자 이메일은 분석 서비스·관리자 결과에 허용, 모델 입력에서는 제외',async()=>{
  const db=env.DB_ZZ;
  db._raw.prepare("INSERT INTO absence_interventions(class_id,member_no,session_date,action,recorded_by,recorded_at) VALUES('c1','M001',?,'유선연락','allowed-staff@example.com',?)").run(day,day+'T01:00:00Z');
  const r=await call('/api/analysis/run',{periodDays:56},other);assert.equal(r.status,201);
  assert.equal(r.json.result.items[0].metrics.lastContactBy,'allowed-staff@example.com');
  assert.equal(r.json.result.items[0].priority,'review');
  assert.equal(captures.at(-1).items[0].metrics.lastContactBy,'allowed-staff@example.com');
  assert(!JSON.stringify(modelCaptures.at(-1)).includes('allowed-staff@example.com'));
  db._raw.prepare("INSERT INTO absence_interventions(class_id,member_no,session_date,action,recorded_by,recorded_at) VALUES('c1','M001',?,'대면','숨긴담당자이름',?)").run(day,day+'T02:00:00Z');
  const next=await call('/api/analysis/run',{periodDays:56},other);
  assert.equal(next.json.result.items[0].metrics.lastContactBy,null);
  assert(!JSON.stringify(captures.at(-1)).includes('숨긴담당자이름'));
});
await check('추천 중복 동시 실행은 한 번만 예약·모델 호출',async()=>{
  env.DB_ZZ._raw.exec("UPDATE attendance SET status='결석' WHERE enrollment_id=1 AND round_no=1");
  const before=captures.length;
  const results=await Promise.all([call('/api/analysis/run',{periodDays:56},other),call('/api/analysis/run',{periodDays:56},other)]);
  assert.equal(results.filter(r=>r.status===201).length,1);
  assert(results.some(r=>r.status===409 || r.json.cached));
  assert.equal(captures.length,before+1);
});
await check('비활성 등록만 남은 회원은 연락 추천에서 제외',async()=>{
  env.DB_ZZ._raw.exec("UPDATE enrollments SET status='inactive' WHERE member_no='M001'");
  const db={all:async(sql,...b)=>(await env.DB_ZZ.prepare(sql).bind(...b).all()).results};
  const p=await projectAnalysis(db,'시험기관',day,56);assert(!p.input.items.some(i=>i.memberNo==='M001'));
});
await check('설정·분석 코드에 원본 DB/외부 도구/공개 경로/로그 접근 없음',async()=>{
  const config=read('../../analysis-worker/wrangler.toml'),source=read('../../analysis-worker/src/index.js');
  assert(config.includes('workers_dev = false'));assert(config.includes('preview_urls = false'));
  assert(!/d1_databases|kv_namespaces|r2_buckets|\[\[services\]\]/.test(config));
  assert(!/console\.|env\.(DB|CONTROL)|\bfetch\(|tools\s*:/.test(source.replace('async fetch(request, env)','handler(request, env)')));
  assert(config.includes('enabled = false'));
});
await check('여러 프로그램의 같은 날은 1일: 참여·일부 결석·전체 결석·미입력·공결 구분',async()=>{
  const d=combineDays([
    {date:'2026-09-01',status:'출석'},{date:'2026-09-01',status:'결석'},
    {date:'2026-09-02',status:'결석'},{date:'2026-09-02',status:'결석'},
    {date:'2026-09-03',status:'결석'},{date:'2026-09-03',status:null},
    {date:'2026-09-04',status:'공결'},{date:'2026-09-05',status:null,cancelled:true},
  ]);
  assert.deepEqual(d,{expected:4,present:1,absent:1,partial:2,excused:1,unknown:1,consecutive:0});
});
await check('동일 회원 다프로그램 통합·기록 없는 예정일도 분모 포함·휴강 제외',async()=>{
  const db=makeD1(schema);seed(db);
  const raw=db._raw;
  raw.prepare("INSERT INTO attendance(enrollment_id,round_no,session_date,status) VALUES(2,8,?,'출석')").run(day);
  raw.prepare("INSERT INTO connection_expected_sessions(member_no,class_id,session_date) VALUES('M001','c2',?)").run(day);
  raw.prepare("INSERT INTO connection_expected_sessions(member_no,class_id,session_date) VALUES('M001','c1',?)").run(shift(-10));
  raw.prepare("INSERT INTO connection_expected_sessions(member_no,class_id,session_date,cancelled) VALUES('M001','c1',?,1)").run(shift(-12));
  const wrapped={all:async(sql,...b)=>(await db.prepare(sql).bind(...b).all()).results};
  const p=await projectAnalysis(wrapped,'시험기관',day,56),m=p.input.items[0].metrics;
  assert.equal(m.days.confirmed,true);assert.equal(m.days.all.expected,9);
  assert.equal(m.days.all.present,5);assert.equal(m.days.all.absent,3);assert.equal(m.days.all.partial,1);assert.equal(m.days.all.unknown,1);
  assert.equal(m.days.recent.consecutive,0);
  assert.equal(recommendations(p.input)[0].rate,3/5);
  raw.exec("DELETE FROM connection_schedule_windows WHERE member_no='M001'");
  const incomplete=await projectAnalysis(wrapped,'시험기관',day,56);
  assert.equal(incomplete.input.items[0].metrics.days.confirmed,false);
  assert.equal(recommendations(incomplete.input)[0].rate,null);
});
await check('확정 예정일 API: 관리자·기관·프로그램 검사와 원자적 교체',async()=>{
  const payload={memberNo:'M001',startDate:shift(-167),endDate:day,sessions:[{classId:'c1',date:day,cancelled:false}]};
  assert.equal((await call('/api/analysis/schedule',payload,staff)).status,403);
  assert.equal((await call('/api/analysis/schedule',{...payload,name:'비밀'})).status,400);
  assert.equal((await call('/api/analysis/schedule',{...payload,sessions:[{classId:'other-class',date:day,cancelled:false}]})).status,404);
  assert.equal((await call('/api/analysis/schedule',{...payload,sessions:[payload.sessions[0],payload.sessions[0]]})).status,400);
  assert.equal((await call('/api/analysis/schedule',payload,other)).status,200);
  assert.equal(env.DB_ZZ._raw.prepare("SELECT COUNT(*) AS n FROM connection_expected_sessions WHERE member_no='M001'").get().n,1);
  assert.equal(env.DB_YH._raw.prepare("SELECT COUNT(*) AS n FROM connection_expected_sessions WHERE member_no='M001'").get().n,8);
});
let latest;
await check('연결추천 대처: 회원 단위 저장·중복 방지·권한·다른 기관 차단·후속 조회',async()=>{
  env.DB_YH._raw.exec("UPDATE attendance SET status='결석' WHERE enrollment_id=1 AND round_no IN(7,8)");
  env.DB_YH._raw.exec("UPDATE analysis_quota SET runs=0");   /* 하루 한도 초기화(시험용) */
  latest=(await call('/api/analysis/run',{periodDays:56})).json.result;assert.notEqual(latest.runId,first.runId);
  const payload={runId:latest.runId,memberNo:'M001',action:'유선연락',requestId:crypto.randomUUID()};
  assert.equal((await call('/api/analysis/action',payload,staff)).status,403);
  assert.equal((await call('/api/analysis/action',payload,other)).status,404);
  assert.equal((await call('/api/analysis/action',{...payload,memo:'비밀'})).status,400);
  assert.equal((await call('/api/analysis/action',payload)).status,200);
  assert.equal((await call('/api/analysis/action',payload)).status,200);
  assert.equal((await call('/api/analysis/action',{...payload,requestId:crypto.randomUUID()})).status,200);
  assert.equal(env.DB_YH._raw.prepare('SELECT COUNT(*) AS n FROM analysis_actions').get().n,1);
  const r=await call(`/api/analysis/recommendations?runId=${latest.runId}`);
  assert.equal(r.json.result.actions[0].action,'유선연락');assert.equal(r.json.result.actions[0].recordedBy,'adm@test-yh.or.kr');assert.equal(r.json.result.stale,false);
  env.DB_YH._raw.exec("UPDATE attendance SET status='출석' WHERE enrollment_id=1 AND round_no=8");
  assert.equal((await call('/api/analysis/action',{...payload,action:'대면',requestId:crypto.randomUUID()})).status,409);
});
await check('새 결과가 오면 결과·피드백·대처가 함께 교체되고 행은 여전히 1개(실행 이력 없음)',async()=>{
  assert.equal((await call('/api/analysis/feedback',{runId:latest.runId,memberNo:'M001',decision:'pending'})).status,200);
  env.DB_YH._raw.exec("UPDATE analysis_quota SET runs=0");
  const r=await call('/api/analysis/run',{periodDays:112});assert.equal(r.status,201);
  const raw=env.DB_YH._raw;
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM analysis_results').get().n,1);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM analysis_feedback').get().n,0);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM analysis_actions').get().n,0);
  assert.deepEqual(r.json.result.feedback,[]);assert.deepEqual(r.json.result.actions,[]);
  assert.equal((await call(`/api/analysis/recommendations?runId=${latest.runId}`)).status,404);
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='analysis_runs'").get().n,1,'옛 표는 승인 전까지 남긴다');
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM analysis_runs').get().n,0,'새 코드는 옛 표에 쓰지 않는다');
});
await check('이행 파일: 옛 analysis_runs 최신 1건이 스냅숏 없이 analysis_results 로 옮겨지고 재적용이 안전',async()=>{
  const db=makeD1(read('../../sql/schema-d1.sql').replace(/CREATE TABLE IF NOT EXISTS analysis_results[\s\S]*?\);/,'')+read('../../sql/migrate-d1-analysis.sql'));
  const old=JSON.stringify({asOf:day,mode:'ai',items:[{memberNo:'M001',codes:['consecutive']}],attendanceSnapshot:'[{"memberNo":"M001"}]'});
  db._raw.prepare("INSERT INTO analysis_runs(id,day,slot,period_days,source_hash,status,result_json,created_at) VALUES('11111111-1111-4111-8111-111111111111',?,1,56,'h1','complete',?,'2026-09-30T00:00:00Z')").run(day,old);
  db._raw.prepare("INSERT INTO analysis_runs(id,day,slot,period_days,source_hash,status,result_json,created_at) VALUES('22222222-2222-4222-8222-222222222222',?,2,112,'h2','complete',?,'2026-09-30T01:00:00Z')").run(day,old.replace('"ai"','"rules"'));
  db._raw.prepare("INSERT INTO recommendation_feedback(run_id,member_no,decision) VALUES('22222222-2222-4222-8222-222222222222','M001','needed')").run();
  db._raw.exec(read('../../sql/migrate-d1-analysis-v2.sql'));db._raw.exec(read('../../sql/migrate-d1-analysis-v2.sql'));
  const rows=db._raw.prepare('SELECT * FROM analysis_results').all();assert.equal(rows.length,1);
  assert.equal(rows[0].run_id,'22222222-2222-4222-8222-222222222222');assert.equal(rows[0].mode,'rules');assert.equal(rows[0].period_days,112);assert.equal(rows[0].month,day.slice(0,7));
  assert(!rows[0].result_json.includes('attendanceSnapshot'));
  assert.deepEqual(db._raw.prepare('SELECT member_no,decision FROM analysis_feedback').all().map(r=>({...r})),[{member_no:'M001',decision:'needed'}]);
});
console.log(`\n${passed} analysis scenarios passed (local SQLite, synthetic fixtures, no hosted AI calls).`);
