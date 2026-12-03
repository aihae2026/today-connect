/* 오늘의연결 — 강사 화면 글씨 크기 회귀 검사 (2026-10-12)
 *
 * 새 계약:
 *   · 강사 코드로 들어온 출석 화면에는 #teacherTextSize 버튼이 렌더링되지 않는다.
 *   · 글씨 크기는 관리자 › 기관 정보의 instTextSize 기본값으로 적용된다.
 *   · 공개 수업/코드 게이트처럼 로그인 전 강사가 먼저 보는 화면에도 기관 기본값이 적용된다.
 *   · 저장 경로는 PUT /api/institution 의 textSize 값으로 유지된다.
 *
 * 실행: node test/front-textsize-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../backend-base/package.json',import.meta.url));
const {JSDOM,VirtualConsole}=require('jsdom');

let html=fs.readFileSync(new URL('../deploy/index.html',import.meta.url),'utf8');
const bridge=`
window.uiTest={
 teacher(){const d=todayKstISO(); CLASSES=[{id:'test-class',name:'가상 수업',day:TODAY.day,time:'10:00',start:'10:00',place:'시험실',enr:2,cap:10,cur:0,dates:[d],_iso:[d],rows:[{name:'가상 가온',memberNo:'TEST001',tail:'',hist:['']},{name:'가상 나래',memberNo:'TEST002',tail:'',hist:['']}]}];CUR=CLASSES[0];SERVER.on=false;enter({kind:'tch',scope:'가상 수업'});},
 admin(textSize='normal'){const inst={domain:'demo.invalid',name:'가상 기관',status:'active',hasLogo:false,textSize};ME={email:'admin@demo.invalid',name:'가상 관리자',mode:'user',institution:inst};SESSION={kind:'staff',role:'adm',name:'가상 관리자'};applyInstitution(inst);renderSession();renderAll();},
 login(textSize){const inst={domain:'demo.invalid',name:'가상 기관',status:'active',hasLogo:false,textSize};ME={email:'t@demo.invalid',name:'가상 강사',mode:'user',institution:inst};applyInstitution(inst);},
 publicLate(textSize){applyPublicTextSize({slug:'other',name:'남의 기관',hasLogo:false,textSize});},
 step(){return textSizeStep();},
 state(){return CUR.rows.map(r=>r.hist[0]);},
 saveInst(){return saveInstPanel();},
 leave
};`;
html=html.replace('handleNaverReturn();\n</script>','handleNaverReturn();\n'+bridge+'\n</script>');
html=html.replace(/<script\b[^>]*src=[^>]*><\/script>/gi,'');

function okJson(body){return {ok:true,status:200,json:async()=>body};}
function boot({url='http://127.0.0.1:8801/',pub=null}={}){
  const errors=[],alerts=[],apiCalls=[];
  const vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e.message));
  const dom=new JSDOM(html,{url,runScripts:'dangerously',virtualConsole:vc,beforeParse(w){IMPL.win(w);
    w.scrollTo=()=>{};w.print=()=>{};w.matchMedia=()=>({matches:true,addListener(){},addEventListener(){}});w.alert=x=>alerts.push(x);w.confirm=()=>false;
    w.fetch=async(u,opts={})=>{
      const path=new URL(String(u),'http://127.0.0.1:8801').pathname;
      const method=opts.method||'GET';
      const body=opts.body?JSON.parse(opts.body):{};
      apiCalls.push({path,method,body});
      if(pub && String(u).includes('/api/public/'))return okJson(pub);
      if(path==='/api/institution'&&method==='PUT'){
        return okJson({ok:true,institution:{domain:'demo.invalid',name:body.name||'가상 기관',status:'active',hasLogo:false,textSize:body.textSize}});
      }
      return okJson({ok:true,classes:[],institutions:[],codes:[],admins:[],members:[]});
    };
  }});
  return {dom,w:dom.window,d:dom.window.document,errors,alerts,apiCalls};
}
const sizeClasses=d=>['tsize-lg','tsize-xl'].filter(c=>d.body.classList.contains(c));
const tscale=w=>w.getComputedStyle(w.document.body).getPropertyValue('--tscale').trim();
const PUB = textSize => ({
  ok:true,
  day:'월',
  institution:{slug:'sample',name:'가상 기관',hasLogo:false,logoMime:null,textSize},
  classes:[],
});

{
  const css=html;
  const must=[
    ['.ui-teacher .teacher-name','font-size:calc(22px*var(--tscale))'],
    ['.ui-teacher .teacher-cell .pip','width:calc(48px*var(--tscale))'],
    ['.ui-teacher .tchdone','min-height:calc(44px*var(--tscale))'],
    ['.ui-teacher .teacher-heading h3','font-size:calc(22px*var(--tscale))'],
    ['#gate .gatebox input','font-size:calc(16px*var(--tscale))'],
    ['#closed .tcard b','font-size:calc(16px*var(--tscale))'],
  ];
  for(const [sel,decl] of must)
    assert.ok(css.includes(sel+'{'+decl)||css.includes(decl),`${sel} uses ${decl}`);
  assert.equal(css.includes('teacher-large'),false,'old two-state teacher-large class is gone');
}

{
  const {dom,w,d,errors}=boot();
  await new Promise(r=>setTimeout(r,30));
  assert.ok(w.uiTest,'real application initialized');
  w.uiTest.teacher();
  assert.equal(d.querySelectorAll('.teacher-cell').length,2,'teacher attendance renders');
  assert.equal(d.querySelector('#teacherTextSize'),null,'teacher attendance screen has no local text-size button');
  assert.ok(html.includes('body.ui-teacher .teacher-attendance,body.tsize-lg.ui-teacher .teacher-attendance,body.tsize-xl.ui-teacher .teacher-attendance'), 'teacher roster grid remains the only scaled scroll container');
  assert.ok(html.includes('overflow-y:auto;overscroll-behavior:contain'), 'teacher text-size scaling keeps scrolling on the roster area');
  assert.deepEqual(sizeClasses(d),[],'without an institution default, the teacher screen starts at normal size');
  assert.equal(tscale(w),'1','normal size scale is 1');
  d.querySelector('.teacher-cell').click();
  assert.equal(w.uiTest.state()[0],'출석','removing the text-size button does not intercept attendance clicks');
  assert.deepEqual(errors,[],'no script runtime errors');
  dom.window.close();
}

{
  const {dom,w,d,errors}=boot();
  await new Promise(r=>setTimeout(r,30));
  w.uiTest.login('large');
  assert.deepEqual(sizeClasses(d),['tsize-lg'],'institution default large applies before the teacher sheet renders');
  assert.equal(tscale(w),'1.5','large scale is 1.5');
  w.uiTest.teacher();
  assert.equal(d.querySelector('#teacherTextSize'),null,'teacher still cannot override the institution default in-session');
  assert.deepEqual(sizeClasses(d),['tsize-lg'],'teacher sheet keeps the institution large setting');
  w.uiTest.login('xlarge');
  assert.deepEqual(sizeClasses(d),['tsize-xl'],'institution default xlarge also applies');
  assert.equal(tscale(w),'2','xlarge scale is 2');
  assert.deepEqual(errors,[],'no script runtime errors');
  dom.window.close();
}

{
  const {dom,w,d,errors,apiCalls}=boot();
  await new Promise(r=>setTimeout(r,30));
  w.uiTest.admin('normal');
  const sel=d.querySelector('#instTextSize');
  assert.ok(sel,'admin institution settings expose instTextSize');
  assert.equal(sel.tagName,'SELECT');
  assert.deepEqual([...sel.options].map(o=>o.value),['normal','large','xlarge'],'admin text-size values match the server contract');
  assert.deepEqual([...sel.options].map(o=>o.textContent),['보통','크게','아주 크게'],'admin text-size labels stay human-readable');
  d.querySelector('#instName').value='가상 기관';
  sel.value='xlarge';
  await w.uiTest.saveInst();
  const put=apiCalls.find(x=>x.path==='/api/institution'&&x.method==='PUT');
  assert.equal(put.body.textSize,'xlarge','admin save sends textSize through PUT /api/institution');
  assert.deepEqual(sizeClasses(d),['tsize-xl'],'saved institution textSize immediately applies to the current app shell');
  assert.deepEqual(errors,[],'no script runtime errors');
  dom.window.close();
}

{
  const {dom,w,d,errors}=boot({url:'http://127.0.0.1:8801/sample',pub:PUB('large')});
  await new Promise(r=>setTimeout(r,60));
  assert.equal(w.uiTest.step(),1,'public institution default reaches the pre-login teacher path');
  assert.deepEqual(sizeClasses(d),['tsize-lg']);
  assert.equal(tscale(w),'1.5','pre-login public path uses the same scale');
  assert.deepEqual(errors,[],'no script runtime errors');
  dom.window.close();
}

{
  const {dom,w,d,errors}=boot({url:'http://127.0.0.1:8801/sample'});
  await new Promise(r=>setTimeout(r,30));
  w.uiTest.login('normal');
  assert.equal(w.uiTest.step(),0);
  w.uiTest.publicLate('xlarge');
  assert.equal(w.uiTest.step(),0,'after credentialed login, a late public response does not override the signed-in institution');
  assert.deepEqual(errors,[],'no script runtime errors');
  dom.window.close();
}

console.log('Text size integration passed: teacher screen has no local size button, institution defaults apply to teacher/pre-login paths, and admin instTextSize saves through PUT /api/institution.');
