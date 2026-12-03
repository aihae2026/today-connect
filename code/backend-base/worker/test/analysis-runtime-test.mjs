// Actual local workerd + D1 + service binding. No Cloudflare credentials or hosted AI.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {miniflareScript} from './impl.mjs';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {registerInstitution,setupInstitution} from '../src/control.js';
import {issueSessionToken} from '../src/auth.js';
import {todayKst} from '../src/attendance.js';
const dir=await fs.mkdtemp(path.join(os.tmpdir(),'tc-analysis-runtime-'));
const here=new URL('.',import.meta.url);
const file=p=>new URL(p,here).pathname;
let mf;
try {
  /* W16: TC_WORKER_IMPL·TC_ANALYSIS_IMPL 로 JS(esbuild 번들)·Rust(worker-build 산출물) 선택 */
  const apiScript=await miniflareScript('worker',dir,'api'),analysisScript=await miniflareScript('analysis',dir,'analysis');
  mf=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',port:0,workers:[
    {name:'api',...apiScript,compatibilityDate:'2026-08-28',
      d1Databases:{DB_YH:'local-yh',CONTROL:'local-control'},serviceBindings:{ANALYSIS:'analysis'},
      bindings:{NAME_KEK:'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',DEV_EMAIL_DOMAIN:'dev.example.org',SESSION_JWT_SECRET:'local-runtime-test-only-012345678901234567890'}},
    {name:'analysis',...analysisScript,compatibilityDate:'2026-08-28',bindings:{ENABLE_AI:'false'}},
  ]}));
  const DB_YH=await mf.getD1Database('DB_YH','api'),CONTROL=await mf.getD1Database('CONTROL','api');
  async function schema(db,p){
    const sql=(await fs.readFile(file(p),'utf8')).replace(/--[^\n]*/g,'');
    for(const statement of sql.split(';').map(s=>s.trim()).filter(Boolean)) await db.prepare(statement).run();
  }
  await schema(CONTROL,'../../sql/schema-control.sql');await schema(DB_YH,'../../sql/schema-d1.sql');await schema(DB_YH,'../../sql/migrate-d1-analysis.sql');
  const env={DB_YH,CONTROL,DEV_EMAIL_DOMAIN:'dev.example.org',SESSION_JWT_SECRET:'local-runtime-test-only-012345678901234567890'};
  await registerInstitution(env,'pm@dev.example.org','runtime.or.kr','yh');
  await setupInstitution(env,'admin@runtime.or.kr','runtime.or.kr',{name:'시험기관'});
  await DB_YH.prepare("INSERT INTO classes(id,name,day,cap) VALUES('c1','비밀수업','월',10)").run();
  await DB_YH.prepare("INSERT INTO members(member_no,name) VALUES('M001','비밀이름')").run();
  await DB_YH.prepare("INSERT INTO enrollments(id,class_id,member_no) VALUES(1,'c1','M001')").run();
  const day=todayKst();
  for(let n=1;n<=4;n++) await DB_YH.prepare("INSERT INTO attendance(enrollment_id,round_no,session_date,status) VALUES(1,?,?,'결석')")
    .bind(n,new Date(Date.parse(day)+(n-4)*86400000).toISOString().slice(0,10)).run();
  await DB_YH.prepare("INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES('M001',?,?)").bind(new Date(Date.parse(day)-167*86400000).toISOString().slice(0,10),day).run();
  await DB_YH.prepare("INSERT INTO connection_expected_sessions(member_no,class_id,session_date) SELECT e.member_no,e.class_id,a.session_date FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id").run();
  const token=await issueSessionToken(env,{email:'admin@runtime.or.kr',provider:'test'});
  const migration=await mf.dispatchFetch('http://local/api/admin/member-names/seal',{method:'POST',headers:{Authorization:`Bearer ${token}`}});
  assert.equal(migration.status,200);assert.equal((await migration.json()).완료,true);
  const stored=await DB_YH.prepare("SELECT name FROM members WHERE member_no='M001'").first();assert(stored.name.startsWith('v1.'));
  const roster=await (await mf.dispatchFetch('http://local/api/classes/c1/roster',{headers:{Authorization:`Bearer ${token}`}})).json();
  assert(JSON.stringify(roster).includes('비밀이름'));assert(JSON.stringify(roster).includes('\"nameSealed\":true'));
  assert.equal((await mf.dispatchFetch('http://local/api/admin/member-names/seal',{method:'POST'})).status,401);
  const response=await mf.dispatchFetch('http://local/api/analysis/run',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({periodDays:56})});
  const result=await response.json();assert.equal(response.status,201,JSON.stringify(result));
  assert.equal(result.result.mode,'rules');assert.equal(result.result.items[0].memberNo,'M001');
  assert(!JSON.stringify(result).includes('비밀이름'));
  const cached=await mf.dispatchFetch('http://local/api/analysis/recommendations',{headers:{Authorization:`Bearer ${token}`}});
  assert.equal((await cached.json()).result.runId,result.result.runId);
  assert.equal(result.result.items[0].metrics.days.all.expected,4);
  const action=await mf.dispatchFetch('http://local/api/analysis/action',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:JSON.stringify({runId:result.result.runId,memberNo:'M001',action:'대면',requestId:crypto.randomUUID()})});
  assert.equal(action.status,200,await action.text());
  const handled=await (await mf.dispatchFetch('http://local/api/analysis/recommendations',{headers:{Authorization:`Bearer ${token}`}})).json();
  assert.equal(handled.result.stale,false);
  assert.equal(handled.result.actions[0].recordedBy,'admin@runtime.or.kr');
  assert.equal(handled.result.actions[0].action,'대면');
  const denied=await mf.dispatchFetch('http://local/api/analysis/recommendations');assert.equal(denied.status,401);
  console.log('PASS local workerd: D1 migration, authenticated projection, private service binding, expected dates, rule result, action persistence, retrieval, unauthenticated denial. Hosted AI was not called.');
} finally { if(mf) await mf.dispose();await fs.rm(dir,{recursive:true,force:true}); }
