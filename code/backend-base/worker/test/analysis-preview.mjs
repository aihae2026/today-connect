// Local-only, synthetic-data preview. Never imported by the production Worker.
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import {Hono} from 'hono';
import {makeD1} from './d1-shim.mjs';
import {registerInstitution,setupInstitution} from '../src/control.js';
import {issueSessionToken} from '../src/auth.js';
import {registerAnalysisRoutes} from '../src/analysis-routes.js';
import {todayKst} from '../src/attendance.js';
import isolated from '../../analysis-worker/src/index.js';
const cloudAI=process.argv.includes('--cloud-ai');
if(cloudAI&&!process.argv.includes('--free-plan-confirmed'))throw new Error('Workers Free 플랜을 확인하고 --free-plan-confirmed 옵션을 지정해 주세요.');
let aiProxy;
if(cloudAI){
  const {getPlatformProxy}=await import('wrangler');
  aiProxy=await getPlatformProxy({configPath:new URL('../../analysis-worker/wrangler.toml',import.meta.url).pathname,persist:false,remoteBindings:true,envFiles:[]});
}
const read=p=>fs.readFileSync(new URL(p,import.meta.url),'utf8');
const source=read('../../../deploy/index.html');
for(const match of source.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) if(match[1].trim()) new vm.Script(match[1]);
const panel=source.slice(source.indexOf('<h2 id="todayCheckTitle"'),source.indexOf('<div id="analysisResults"></div>')+'<div id="analysisResults"></div>'.length)+'</div>';
const ui=source.slice(source.indexOf('let analysisResult ='),source.indexOf('document.documentElement.lang ='));
const css=source.match(/<style>([\s\S]*?)<\/style>/)[1];
const env={CONTROL:makeD1(read('../../sql/schema-control.sql')),
  DB_YH:makeD1(read('../../sql/schema-d1.sql')+read('../../sql/migrate-d1-analysis.sql')),
  DEV_EMAIL_DOMAIN:'dev.example.org',SESSION_JWT_SECRET:'synthetic-preview-only-secret-01234567890123456789',
  ANALYSIS:{fetch:request=>isolated.fetch(request,cloudAI?{ENABLE_AI:'true',AI:aiProxy.env.AI}:{ENABLE_AI:'false'})}};
await registerInstitution(env,'pm@dev.example.org','preview.or.kr','yh');
await setupInstitution(env,'admin@preview.or.kr','preview.or.kr',{name:'로컬 시험기관'});
const token=await issueSessionToken(env,{email:'admin@preview.or.kr',provider:'test'});
const day=todayKst();
env.DB_YH._raw.exec(`INSERT INTO classes(id,name,day,cap) VALUES('c1','시험수업','월',20);
  INSERT INTO members(member_no,name,phone) VALUES('M001','가상 참여자','01012345678');
  INSERT INTO enrollments(id,class_id,member_no) VALUES(1,'c1','M001');`);
for(let n=1;n<=8;n++) env.DB_YH._raw.prepare('INSERT INTO attendance(enrollment_id,round_no,session_date,status) VALUES(1,?,?,?)')
    .run(n,new Date(Date.parse(day)+(n<=4?-50+n:-8+n)*86400000).toISOString().slice(0,10),n<=4?'출석':'결석');
env.DB_YH._raw.exec(`INSERT INTO classes(id,name,day,cap) VALUES('c2','두 번째 시험수업','화',20);
  INSERT INTO enrollments(id,class_id,member_no) VALUES(2,'c2','M001');
  INSERT INTO attendance(enrollment_id,round_no,session_date,status)
    SELECT 2,round_no,session_date,CASE WHEN round_no=5 THEN '출석' ELSE status END FROM attendance WHERE enrollment_id=1;`);
env.DB_YH._raw.prepare("INSERT INTO absence_interventions(class_id,member_no,session_date,action,recorded_by,recorded_at) VALUES('c1','M001',?,'유선연락','admin@preview.or.kr',?)")
  .run(day,day+'T00:00:00Z');
env.DB_YH._raw.prepare("INSERT INTO connection_schedule_windows(member_no,start_date,end_date) VALUES('M001',?,?)").run(new Date(Date.parse(day)-167*86400000).toISOString().slice(0,10),day);
env.DB_YH._raw.exec("INSERT INTO connection_expected_sessions(member_no,class_id,session_date) SELECT e.member_no,e.class_id,a.session_date FROM attendance a JOIN enrollments e ON e.id=a.enrollment_id");
const app=new Hono();registerAnalysisRoutes(app);
const html=`<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>오늘의연결 · 로컬 분석 시험</title><style>${css}</style>
  <main style="max-width:1000px;margin:30px auto;padding:20px"><h1>오늘의 확인 · 로컬 시험</h1>
  <p>가상 자료만 사용합니다. ${cloudAI?'Cloudflare Workers AI 연결 시험입니다.':'외부 AI 호출 없음.'} 원본 화면의 분석 구성요소와 실제 API를 연결했습니다.</p>
  <button id="testLogout" type="button" class="btn">시험 로그아웃</button>${panel}</main><script>
  const $=id=>document.getElementById(id);const SERVER={on:true,token:${JSON.stringify(token)}};
  let SESSION={kind:'staff',role:'adm'};const modeOf=s=>s?.role==='adm'?'adm':null;
  const CLASSES=[{rows:[{memberNo:'M001',name:'가상 참여자'}]}];
  async function api(path,opts={}){const r=await fetch(path,{method:opts.method||'GET',headers:{Authorization:'Bearer '+SERVER.token},body:opts.body?JSON.stringify(opts.body):undefined});const j=await r.json();if(!j.ok)throw new Error(j.error);return j;}
  ${ui}
  refreshAnalysisAccess();
  $('testLogout').onclick=()=>{SESSION=null;SERVER.token=null;refreshAnalysisAccess();};
  </script></html>`;
// Original page markup and CSS, with a local-only simulation controller.
// Production auth, sync, SMS and service-worker scripts are not executed here.
const mainHtml=source.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')
  .replace(/<link\b[^>]*rel="manifest"[^>]*>/gi,'')+
  `<script>${html.match(/<script>([\s\S]*?)<\/script>/)[1].replace("$('testLogout').onclick=()=>{SESSION=null;SERVER.token=null;refreshAnalysisAccess();};",'')}
  $('closed').hidden=true;$('page').hidden=false;
  $('connectWrap').hidden=true;
  $('session').textContent='가상 기관 · 관리자 화면 시뮬레이션';
  $('pageDate').textContent=${JSON.stringify(day)};
  const banner=document.createElement('p');banner.className='hint';banner.textContent='원본 화면 배치 미리보기 · 가상 회원만 사용 · 연결추천은 실제 Cloudflare AI와 연결됩니다. 다른 업무 기능은 표시용입니다.';
  $('page').prepend(banner);
  const tabs=[...document.querySelectorAll('#tabs .tab')];
  for(const button of tabs){
    if(['t1','t2','t3','t6'].includes(button.dataset.t))button.hidden=false;
    button.onclick=()=>{
      tabs.forEach(b=>{b.classList.toggle('on',b===button);b.setAttribute('aria-selected',String(b===button));});
      document.querySelectorAll('#page > section').forEach(s=>s.classList.toggle('on',s.id===button.dataset.t));
    };
  }
  document.querySelector('[data-t="t2"]').click();
  $('vCards').innerHTML='<div class="card"><b>2개 프로그램</b><p>가상 참여자 1명</p></div><div class="card"><b>확인 필요 1명</b><p>프로그램별 결석 확인</p></div>';
  $('vList').innerHTML='<div class="row"><b>가상 참여자 · M001</b><span>시험수업 / 두 번째 시험수업 · 결석</span></div>';
  $('sheetWrap').innerHTML='<p class="hint">가상 출석부 · 같은 회원이 두 프로그램에 참여합니다.</p><table class="sheet"><thead><tr><th>회원</th><th>프로그램</th><th>최근 출결</th></tr></thead><tbody><tr><td>가상 참여자 · M001</td><td>시험수업</td><td>결석 · 결석 · 결석 · 결석</td></tr><tr><td>가상 참여자 · M001</td><td>두 번째 시험수업</td><td>출석 · 결석 · 결석 · 결석</td></tr></tbody></table>';
  $('pList').textContent='가상 참여자 · M001 · 참여 프로그램 2개';
  </script>`;
for(const match of mainHtml.matchAll(/<script>([\s\S]*?)<\/script>/g))new vm.Script(match[1]);
const server=http.createServer(async(req,res)=>{
  try {
    if(req.url==='/main'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(mainHtml);return;}
    if(req.url==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});res.end(html);return;}
    const chunks=[];let length=0;
    for await (const c of req){length+=c.length;if(length>1000){res.writeHead(413);res.end();return;}chunks.push(c);}
    const response=await app.request('http://127.0.0.1:8799'+req.url,{method:req.method,headers:req.headers,
      ...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})},env);
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());
  }catch{res.writeHead(500);res.end('Local preview failed');}
});
server.listen(8799,'127.0.0.1',()=>console.log('Synthetic preview: http://127.0.0.1:8799'));
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{server.close();await aiProxy?.dispose();process.exit(0);});
