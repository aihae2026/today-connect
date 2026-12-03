import fs from 'node:fs';
import { renderedIndex, CONFIG } from './rendered-index-_harness.mjs';
import { uiSlugs } from '../scripts/tc-config.mjs';
/* 기관 꾸밈 선택자는 설정(config/deploy.json, 없으면 예시)의 ui 기관에서 만든다 — 공개본(예시 설정)에서도 같은 단언이 성립한다. */
const UI_SEL = uiSlugs(CONFIG).map(s => `\\[data-tenant-ui="${s}"\\]`).join(',');
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../backend-base/package.json',import.meta.url));
const {JSDOM,VirtualConsole}=require('jsdom');
let html=renderedIndex();   /* 설정 값(기관 꾸밈)을 채운 화면 — test/rendered-index-_harness.mjs */
const bridge=`
window.uiTest={
 teacher(){const d=todayKstISO(); CLASSES=[{id:'test-class',name:'가상 수업',day:TODAY.day,time:'10:00',start:'10:00',place:'시험실',tch:'가상 강사',mgr:'가상 담당자',enr:2,cap:10,cur:0,dates:[d],_iso:[d],rows:[{name:'가상 가온',memberNo:'TEST001',tail:'',hist:['']},{name:'가상 나래',memberNo:'TEST002',tail:'',hist:['']}]}];CUR=CLASSES[0];SERVER.on=false;enter({kind:'tch',scope:'가상 수업',name:'가상 강사'});},
 serverAdmin(){const d=todayKstISO(); CLASSES=[{id:'test-class',name:'가상 수업',day:TODAY.day,time:'10:00',start:'10:00',place:'시험실',tch:'가상 강사',mgr:'가상 담당자',enr:2,cap:10,cur:0,dates:[d],_iso:[d],rows:[{name:'가상 가온',memberNo:'TEST001',tail:'',hist:['']},{name:'가상 나래',memberNo:'TEST002',tail:'',hist:['']}]}];CUR=CLASSES[0];SERVER.on=true;SERVER.token='synthetic';SESSION={kind:'staff',role:'adm',name:'가상 관리자'};renderSession();renderAll();},
 secondClass(){CLASSES.push({...CLASSES[0],id:'test-class-2',name:'다른 수업',rows:[{name:'다른 사람',memberNo:'TEST004',tail:'',hist:['']}],enr:1});renderClasses();},
 prepareAbsSms(){renderAbsDates();const c=CLASSES[0],i=(c._iso||classDatesISO(c)).indexOf(document.getElementById('absDate').value);if(i<0)throw new Error('selected class session missing');c.rows[0].hist[i]='결석';SMS_CFG={configured:true,fromTail:'1234'};renderAbs();},
 recurrenceEditor(){SESSION={kind:'staff',role:'adm',name:'가상 관리자'};renderSession();renderClasses();},
 classState(){return {recurrence:CUR.recurrence,anchorDate:CUR.anchorDate,day:CUR.day};},
 scheduleDates(){return classDatesISO(CUR);},
 state(){return CUR.rows.map(r=>r.hist[0]);},
 roster(){return CLASSES[0].rows.map(r=>({name:r.name,memberNo:r.memberNo}));},
 fail(){SERVER.on=true;SERVER.token='synthetic';putAttendance=async()=>{throw new Error('synthetic save failure')};},
 offline(){SERVER.on=false;SERVER.token=null;},
 admin(){SESSION={kind:'staff',role:'adm',name:'가상 관리자'};renderSession();renderAll();},
 user(){SESSION={kind:'staff',role:'staff',name:'가상 사용자'};renderSession();},
 member(){SESSION={kind:'mem',name:'가상 참여자',memNo:'TEST001'};renderSession();},
 providerLogin(mode,domain='example.test'){completeProviderLogin('Google',{ok:true,email:'tester@example.test',name:'가상 직원',mode,isDev:false,isAdmin:mode==='adm',needsSetup:false,institution:{domain,name:'가상 기관',status:'active',hasLogo:false}},false,'synthetic');},
 devHook(){let calls=0;devLogin=()=>{calls++};document.getElementById('devLogo').click();return calls;},
 categories(){return {actions:[...IV_MAIN,...IV_MORE],reasons:IV_REASONS};},
 leave,canIntervene
};`;
html=html.replace('handleNaverReturn();\n</script>','handleNaverReturn();\n'+bridge+'\n</script>');
html=html.replace(/<script\b[^>]*src=[^>]*><\/script>/gi,'');
const errors=[],alerts=[];
let prints=0;
let apiCalls=[];
let serverClasses=[];
let serverRosters={};
const okJson=body=>({ok:true,status:200,json:async()=>body});
const vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e.message));
const dom=new JSDOM(html,{url:'http://127.0.0.1:8801/',runScripts:'dangerously',virtualConsole:vc,beforeParse(w){IMPL.win(w);
 w.scrollTo=()=>{};w.print=()=>{prints++;};w.matchMedia=()=>({matches:true,addListener(){},addEventListener(){}});w.alert=x=>alerts.push(x);w.confirm=()=>false;
 w.fetch=async(url,opts={})=>{
  const path=new URL(String(url),'http://127.0.0.1:8801').pathname;
  const method=opts.method||'GET';
  const body=opts.body?JSON.parse(opts.body):{};
  apiCalls.push({path,method,body});
  if(path==='/api/classes'&&method==='GET')return okJson({ok:true,classes:serverClasses});
  const roster=path.match(/^\/api\/classes\/([^/]+)\/roster$/);
  if(roster){
   const id=decodeURIComponent(roster[1]);
   if(method==='PUT'){
    const cur=serverRosters[id]||[];
    const rm=new Set((body.removes||[]).map(x=>typeof x==='string'?x:x.memberNo).filter(Boolean));
    let next=cur.filter(r=>!rm.has(r.memberNo));
    for(const m of body.members||[]){
     const memberNo=m.memberNo||`AUTO${String(next.length+1).padStart(3,'0')}`;
     const old=next.find(r=>r.memberNo===memberNo);
     if(old)old.name=m.name;
     else next.push({name:m.name,memberNo,phoneTail:'',history:[]});
    }
    serverRosters[id]=next;
    return okJson({ok:true,linked:body.members||[],removed:body.removes||[],skipped:[]});
   }
   const cls=serverClasses.find(c=>c.id===id)||{};
   return okJson({ok:true,class:cls,roster:serverRosters[id]||[]});
  }
  if(path==='/api/sms/send'&&method==='POST')return okJson({ok:true,보낸수:body.messages?.length||0});
  // 발송 성공 뒤 loadSmsConfig 가 설정을 다시 받는다. 실제 서버처럼 configured 를 돌려줘야 발송 버튼이 잠기지 않는다.
  if(path==='/api/sms/config'&&method==='GET')return okJson({ok:true,configured:true,fromTail:'1234'});
  return okJson({ok:true,classes:[],institutions:[],codes:[],admins:[],members:[]});
 };
}});
const w=dom.window,d=w.document;await new Promise(r=>setTimeout(r,30));
assert.ok(w.uiTest,'real application initialized');
assert.equal(d.querySelector('#askBtn').closest('.cover')!==null,true,'login inside notebook');
assert.equal(d.querySelector('#devLogo').closest('.notebook-footer')!==null,true,'developer entry in footer');
assert.equal(d.querySelectorAll('.notebook-footer #devLogo').length,1,'one accessible developer logo target remains in the lower brand lockup');
assert.equal(d.querySelector('.brand-lockup')?.contains(d.querySelector('#devLogo')),true,'logo icon and wordmark share one lockup');
assert.equal(d.querySelector('.brand-lockup')?.querySelector('#brandText')?.textContent,'오늘의연결','wordmark remains inside the shared lockup');
assert.ok(d.querySelector('#devLogo').getAttribute('aria-label'),'developer logo target has an accessible name');
assert.equal(w.uiTest.devHook(),1,'delegated #devLogo click continues to call devLogin');
assert.equal(d.querySelector('.notebook-top #brandText'),null,'no duplicate brand lockup in the action bar');
assert.equal(d.querySelector('#rightBookmarks'),null,'public first page has no bookmark rail in the DOM');
assert.equal(d.querySelector('#closed').hidden,false,'public today-class screen is the initial view');
assert.equal(d.querySelector('#page').hidden,true,'work notebook is closed before login');
assert.equal(d.querySelectorAll('#tabs .tab:not([hidden])').length,0,'public today-class screen has no work bookmarks');
assert.equal(d.body.classList.contains('admin-settings'),false,'public today-class screen has no settings bookmarks');
assert.equal(d.querySelector('.notebook-intro .intro-open'),null,'cover has no in-screen operating instruction');
assert.equal(d.querySelector('.notebook-intro .ui-guidance'),null,'cover has no ui-guidance copy');
assert.equal(d.querySelector('.legal-credits').closest('.cover'),null,'policy and existing privacy notice sit outside the notebook');
assert.ok(d.querySelector('#stageFooter'),'external stage footer is present');
assert.equal(d.querySelector('#stageFooter').closest('.wrap'),null,'legal strip is outside the notebook stage');
assert.equal(d.querySelector('.legal-credits').closest('#stageFooter'),d.querySelector('#stageFooter'),'legal strip is owned by the external stage footer');
assert.deepEqual([...d.querySelectorAll('.policy-links .legal-toggle')].map(x=>x.textContent.trim()),['이용안내','개인정보 처리방침']);
for(const [buttonId,panelId] of [['usageOpen','usageCreditsBox'],['privacyOpen','privacyCreditsBox']]){
  const button=d.querySelector(`#${buttonId}`),panel=d.querySelector(`#${panelId}`);
  assert.equal(button?.getAttribute('aria-controls'),panelId,`${buttonId} points to its own disclosure panel`);
  assert.equal(button?.getAttribute('aria-expanded'),'false',`${buttonId} starts collapsed on the public page`);
  assert.equal(panel?.hidden,true,`${panelId} starts collapsed on the public page`);
}
const usageToggle=d.querySelector('#usageOpen');
usageToggle.click();assert.equal(d.querySelector('#usageCreditsBox').hidden,false,'usage guide opens from the external strip');
assert.equal(d.querySelector('#privacyCreditsBox').hidden,true,'opening usage guide keeps privacy policy collapsed');
usageToggle.click();assert.equal(d.querySelector('#usageCreditsBox').hidden,true,'usage guide closes from the external strip');
const privacyToggle=d.querySelector('#privacyOpen');
privacyToggle.click();assert.equal(d.querySelector('#privacyCreditsBox').hidden,false,'privacy policy opens from the external strip');
assert.equal(d.querySelector('#usageCreditsBox').hidden,true,'opening privacy policy keeps usage guide collapsed');
privacyToggle.click();assert.equal(d.querySelector('#privacyCreditsBox').hidden,true,'privacy policy closes from the external strip');
assert.equal(d.querySelector('#privacyCreditsBox .legal-foot')?.textContent.includes('별도 문서'),true,'existing privacy disclosure and separate-document boundary are preserved');
assert.equal(d.querySelectorAll('.page-number,.page-counter,.folio,[data-page-count]').length,0,'no folio or page counter is rendered');
assert.equal(d.querySelectorAll('.traffic-light,.window-controls,.mac-titlebar').length,0,'no decorative Mac window chrome is rendered');
assert.ok(html.includes('.cover{--page-inline-inset:clamp(')&&html.includes('margin-inline:auto'),'page content uses fluid insets and centered containers');
assert.ok(html.includes('--note-frame-outer:')&&html.includes('.wrap::before{')&&html.includes('--note-logo-safe:76px'),'shared notebook frame keeps its outer margin and logo safe area');
const tenantCss=[...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(match=>match[1]).find(css=>css.includes(`[data-tenant-ui="${uiSlugs(CONFIG)[0]}"]`)&&css.includes('.wrap::before'))||'';
assert.match(tenantCss,new RegExp(`html:is\\(${UI_SEL}\\)\\s+\\.wrap::before\\s*\\{\\s*display:\\s*none`),'both public tenant routes omit the decorative inner frame line');
assert.match(tenantCss,new RegExp(`html:is\\(${UI_SEL}\\)\\s+body\\s+\\.wrap\\s*>\\s*\\.cover\\s*\\{\\s*box-shadow:\\s*none`),'both public tenant routes omit the extra cover shadow');
assert.match(tenantCss,/\.notebook-top\s+#uiHelp\s*\{\s*display:\s*none\s*!important/,'public tenant help switch is hidden by route CSS');
assert.match(tenantCss,/\.notebook-top\s+\.askmark\s*\{\s*display:\s*none/,'public tenant CTA hides its decorative question mark');
assert.ok(html.includes('@media (min-width:768px) and (orientation:landscape)')&&html.includes('#t6 .admin-sheet{grid-template-columns:minmax(0,.72fr) minmax(0,1fr)}'),'landscape admin uses a two-leaf spread');
assert.ok(html.includes('grid-template-columns:minmax(0,1fr) minmax(0,1fr)!important')&&html.includes('#t6 .admin-sheet::before'),'admin spread has two equal leaves and a visible center binding');
assert.match(html,/@media \(orientation:portrait\),\(max-width:767px\)\{[\s\S]*#t6 \.admin-sheet\{[\s\S]*display:block!important[\s\S]*grid-template-columns:minmax\(0,1fr\)!important[\s\S]*#t6 \.admin-context\{display:none!important/,'portrait admin switches to one visible leaf without shrinking the spread');
assert.match(html,/body\.ui-admin,[\s\S]*?body:not\(\.ui-in-session\):not\(\.ui-teacher\)\{[\s\S]*?background:var\(--note-frame-outer\)/,'public/admin frame keeps the bright outer margin');
w.uiTest.teacher();
assert.equal(d.querySelector('#t1').classList.contains('on'),true,'nonadmin class-code session opens attendance');
assert.equal(d.body.classList.contains('admin-settings'),false,'nonadmin attendance has no admin settings state');
assert.equal(d.querySelector('#rightBookmarks #adminSettingsNav'),null,'nonadmin attendance has no settings bookmarks in the rail');
let cell=()=>d.querySelector('.teacher-cell');
assert.equal(cell().querySelector('.teacher-name').textContent,'가상 가온');
assert.equal(d.querySelectorAll('.teacher-cell').length,2);
for(const expected of ['출석','결석','공결','']){cell().querySelector('.teacher-name').click();assert.equal(w.uiTest.state()[0],expected);assert.equal(cell().dataset.s,expected);}
assert.equal(d.querySelector('.teacher-counts'),null,'top attendance counts were removed; the sticky footer carries the tally');
assert.ok(html.includes('.ui-teacher .teacher-attendance .teacher-state{position:absolute!important'), 'card state words are visually hidden in the teacher attendance grid');
assert.ok(html.includes('.ui-teacher .teacher-attendance .teacher-name{flex:0 1 5.6em;max-width:5.6em}'), 'teacher names reserve roughly five Korean characters by default');
assert.equal(d.querySelector('#teacherTextSize'),null,'teacher code-entry attendance screen does not render a local text-size button');
const sessionStrip=d.querySelector('.session-strip');
const sessionBox=d.querySelector('#session');
assert.equal(sessionStrip.parentElement.className,'cover','teacher account strip lives inside the notebook frame');
assert.equal(sessionBox.parentElement,sessionStrip,'the old #session node is absorbed into the inset strip instead of rendering as a separate top box');
assert.equal(sessionStrip.nextElementSibling?.classList.contains('notebook-top'),true,'teacher account strip and notebook controls form one continuous page block');
assert.equal([...d.querySelectorAll('.wrap > .session-strip')].length,0,'teacher account strip is not outside the notebook cover');
assert.match(sessionStrip.textContent,/강사\s*가상 강사/,'teacher name is shown in the top inset strip');
assert.equal(sessionStrip.textContent.includes('더미'),false,'production teacher inset does not spend the name slot on a demo dummy badge');
const teacherLeave=sessionBox.querySelector('[data-tchout]');
assert.equal(teacherLeave?.textContent.trim(),'나가기','teacher leave action remains in the inset strip');
teacherLeave.click();assert.equal(d.body.classList.contains('ui-teacher'),true,'cancelled teacher leave keeps the attendance sheet open');
assert.ok(html.includes('body.ui-teacher .teacher-attendance,body.tsize-lg.ui-teacher .teacher-attendance,body.tsize-xl.ui-teacher .teacher-attendance'), 'teacher roster grid is the scroll container');
assert.ok(html.includes('overflow-y:auto;overscroll-behavior:contain'), 'only the roster area scrolls in the teacher attendance screen');
const helpButton=d.querySelector('#uiHelp');
assert.equal(helpButton.textContent.trim(),'?','the global help switch is visually only a question mark');
const questionButtons=[...d.querySelectorAll('button')].filter(button=>button.textContent.trim()==='?');
assert.equal(questionButtons.length,1,'only one question-mark help button is mounted');
assert.equal(questionButtons[0],helpButton,'the canonical #uiHelp owns the only question-mark control in the DOM');
assert.equal(d.querySelector('#askBtn').getAttribute('aria-label'),'연결할까요?','the CTA retains its punctuation in its accessible name');
assert.equal(d.querySelectorAll('.ui-help-question').length,0,'context-specific duplicate help controls are not mounted');
assert.equal(helpButton.closest('.notebook-top'),d.querySelector('#askBtn').closest('.notebook-top'),'help switch stays in the same topbar flow as the first-page connect button');
const topbarItems=[...helpButton.closest('.notebook-top').children];
assert.ok(topbarItems.indexOf(d.querySelector('#connectWrap'))<topbarItems.indexOf(helpButton),'help switch follows the connect button slot in source order, even when teacher leave also occupies the topbar');
assert.ok(html.includes('.askbtn{border:')&&html.includes('min-height:44px'),'first-page connect button keeps the shared 44px topbar touch target');
assert.ok(html.includes('--note-control-size:56px')&&html.includes('width:var(--note-control-size)!important')&&html.includes('border-radius:50%!important'),'help switch uses the compact 56px circular control rule');
assert.equal(helpButton.getAttribute('role'),'switch','the help control keeps switch semantics');
assert.equal(helpButton.getAttribute('aria-checked'),'false','the help switch exposes its off state');
assert.match(helpButton.getAttribute('aria-label')||'',/설명/,'the help switch keeps a descriptive accessible name');
// 006a229 에서 설명(help)이 서술 전용이 됐다 — 업무 클릭을 가로채지 않고, 켠 상태에서 메뉴·업무 영역 포커스가 툴팁을 연다.
helpButton.click();assert.equal(helpButton.textContent.trim(),'?','turning help on does not replace the ? label');
assert.equal(helpButton.getAttribute('aria-checked'),'true','the help switch exposes its on state');
cell().focus();await new Promise(r=>setTimeout(r,20));assert.equal(d.querySelector('#uiTooltip').hidden,false,'help-on focus opens contextual tooltip');
cell().click();assert.equal(w.uiTest.state()[0],'출석','help never blocks a business click');assert.equal(cell().dataset.s,'출석');assert.equal(d.querySelector('#uiTooltip').hidden,true,'business click hides tooltip');
for(const expected of ['결석','공결','']){cell().click();assert.equal(w.uiTest.state()[0],expected);}// 이어지는 롤백 단언을 위해 미체크로 되돌린다
helpButton.click();
w.uiTest.fail();cell().click();assert.equal(cell().disabled,true,'in-flight request disables card');await new Promise(r=>setTimeout(r,30));assert.equal(w.uiTest.state()[0],'','failed save rolls back');assert.equal(cell().disabled,false);assert.ok(alerts.some(x=>x.includes('synthetic save failure')));
w.uiTest.offline();d.querySelector('#tchDone').click();assert.equal(d.querySelector('#page').hidden,false,'cancelled submit keeps class open');
w.uiTest.admin();assert.ok(d.querySelector('#rightBookmarks'),'administrator renders the bookmark rail');assert.deepEqual([...d.querySelectorAll('#tabs .tab:not([hidden])')].map(b=>b.dataset.t),['t1','t2','t3','t6']);
assert.equal([...d.querySelectorAll('button')].filter(button=>button.textContent.trim()==='?').length,1,'administrator keeps one shared help control');
assert.equal(d.querySelector('#adminSheet')?.children.length,2,'administrator renders two leaves inside one admin sheet');
assert.equal(d.querySelector('#adminSheet')?.firstElementChild?.classList.contains('admin-context'),true,'left admin leaf is the operations context');
assert.equal(d.querySelector('#adminSheet')?.lastElementChild?.classList.contains('admin-pages'),true,'right admin leaf contains the tab panels');
assert.match(d.querySelector('#adminSheet .admin-context')?.textContent||'',/수업 목록/,'left leaf shows the class list heading');
assert.ok(d.querySelector('#adminSheet .admin-pages #pClass'),'right leaf contains the class-management panel');
assert.equal(d.querySelector('#adminSheet .admin-pages .admin-heading h2')?.textContent,'관리','right leaf retains the management heading');
const settings=[['pClass','수업','수업 목록'],['pData','데이터','③ 연락처 · ④ 전체 데이터'],['pSms','문자','문자 발송'],['pScreen','화면',null],['pInst','보안','보안 설정']];
for(const [id,label,title] of settings){
  const button=d.querySelector(`#adminSettingsNav .anav[data-p="${id}"]`),panel=d.getElementById(id);
  assert.equal(button?.getAttribute('aria-label'),label,`${id} keeps its accessible menu name`);
  assert.equal(button?.getAttribute('aria-controls'),id,`${id} points to its real panel`);
  assert.equal(panel?.getAttribute('aria-labelledby'),button.id,`${id} panel points back to its bookmark`);
  assert.equal(panel?.querySelector(':scope > .admin-panel-title')?.textContent,title??undefined,`${id} uses one real function title`);
  button.click();
  assert.equal(button.getAttribute('aria-selected'),'true',`${id} exposes selection`);
  assert.equal(button.tabIndex,0,`${id} remains in the tab order`);
  assert.equal(panel.classList.contains('on'),true,`${id} reveals its existing controls`);
  assert.equal([...d.querySelectorAll('#adminSettingsNav .anav.on')].length,1,'one settings bookmark is selected');
}
assert.equal(d.querySelector('#pScreen > details.admin-function > summary')?.textContent,'화면 설정','screen settings keep the existing fold title');
assert.ok(d.querySelector('#pInst #pIpLock'),'security keeps the existing IP lock controls');
assert.ok(d.querySelector('#pInst #pSync'),'security keeps the existing PC sync controls');
d.querySelector('#adminSettingsNav .anav[data-p="pClass"]').click();
assert.equal(d.querySelector('#usageCreditsBox').hidden,true,'administrator keeps usage guide collapsed by default');
assert.equal(d.querySelector('#privacyCreditsBox').hidden,true,'administrator keeps privacy policy collapsed by default');
assert.equal(d.querySelector('#rightBookmarks #tabs'),null,'administrator rail contains settings bookmarks only');
assert.equal(d.querySelector('#tabs').hidden,true,'original work tabs are hidden for administrators');
assert.ok(html.includes('.stage-footer{')&&html.includes('.stage-footer .legal-panel{')&&html.includes('box-shadow:none'),'external legal strip has no notebook box or overlap treatment');
assert.ok(html.includes('border-radius:0 12px 12px 0')&&html.includes('clip-path:none'),'bookmark rail has a straight attached edge and rounded outer corners');
for(const color of ['#e5b2a9','#e7d09a','#c8d8b2','#d7cee2','#dce1d6'])assert.ok(html.includes(`--bookmark-paper:${color}`),`bookmark palette includes ${color}`);
assert.ok(html.includes('writing-mode:vertical-rl')&&html.includes('font-size:14px')&&html.includes('background:var(--cover);'),'labels are centered vertically and selected bookmarks are green');
assert.equal(d.querySelectorAll('#rightBookmarks .anav:not([hidden]):not(.portable-hidden)').length,5,'administrator rail has exactly five visible setting nodes');
assert.ok(html.includes('body.ui-sso:not(.ui-admin) .right-bookmarks{display:none!important}'),'portrait SSO bookmark hiding does not hide administrator bookmarks');
assert.equal(/body\.ui-admin \.right-bookmarks,body\.ui-sso \.right-bookmarks\{display:none!important\}/.test(html),false,'administrator bookmarks are not hidden with the SSO portrait rule');
assert.ok(html.includes('.ui-admin .right-bookmarks #adminSettingsNav .anav:not(.portable-hidden){width:100%;min-width:0}'),'admin setting bookmarks fit the right rail width');
assert.match(d.querySelector('.session-strip').textContent,/관리자\s*가상 관리자/,'staff account name is shown in the same inset strip');
assert.equal(d.querySelector('.session-strip').textContent.includes('더미'),false,'staff inset does not show the local demo dummy badge in production flow');
assert.match(d.querySelector('.sheet-head').textContent,/강사\s*가상 강사/,'staff class header exposes the instructor name');
assert.match(d.querySelector('.sheet-head').textContent,/담당\s*가상 담당자/,'staff class header exposes the manager name');
assert.equal(d.querySelector('#sheetPaperWrap').hidden,false,'staff/admin can print a paper attendance PDF');
d.querySelector('#sheetPrintPdf').click();await new Promise(r=>setTimeout(r,60));assert.equal(prints,1,'paper attendance opens the browser print dialog');
assert.match(d.querySelector('#printRoot').textContent,/\d+월 출석부/);
assert.match(d.querySelector('#printRoot').textContent,/강사:반장:/);
assert.match(d.querySelector('#printRoot').textContent,/출석인원\(명\)/);
assert.match(d.querySelector('#printRoot').textContent,/가상 가온/);
w.dispatchEvent(new w.Event('afterprint'));
serverClasses=[{id:'test-class',name:'가상 수업',day:'월',time:'10:00',place:'시험실',cap:10,enr:2,recurrence:'weekly',anchorDate:''}];
serverRosters={'test-class':[{name:'가상 가온',memberNo:'TEST001',phoneTail:'',history:[]},{name:'가상 나래',memberNo:'TEST002',phoneTail:'',history:[]}]};
apiCalls=[];
w.uiTest.serverAdmin();
assert.ok(d.querySelector('#rosterEditPanel'),'class management has a per-class roster editor');
assert.equal(d.querySelector('#rosterEditPanel').textContent.includes('전화번호'),false,'individual roster editor does not handle phone numbers');
d.querySelector('#rosterEditTable .re-name').value='가상 가온 수정';
d.querySelector('#rosterEditAdd').click();
const added=[...d.querySelectorAll('#rosterEditTable tbody tr')].at(-1);
added.querySelector('.re-member').value='TEST003';
added.querySelector('.re-name').value='가상 다온';
d.querySelectorAll('#rosterEditTable .re-remove')[1].checked=true;
w.confirm=()=>true;
d.querySelector('#rosterEditSave').click();await new Promise(r=>setTimeout(r,80));
const rosterPut=apiCalls.find(x=>x.path==='/api/classes/test-class/roster'&&x.method==='PUT');
assert.deepEqual(rosterPut.body,{members:[{memberNo:'TEST001',name:'가상 가온 수정'},{memberNo:'TEST003',name:'가상 다온'}],removes:['TEST002']},'individual roster edits reuse the roster PUT contract');
assert.deepEqual(w.uiTest.roster().map(r=>r.memberNo),['TEST001','TEST003'],'saved roster reloads into the class table');
assert.match(d.querySelector('#rosterEditSaved').textContent,/추가·수정 2명 · 제외 1명/);
w.uiTest.secondClass();
assert.equal(d.querySelector('#adminSheet > .admin-context #adminClassList [data-roster-class="test-class"]')?.getAttribute('aria-pressed'),'true','left class list marks the selected class');
assert.equal(d.querySelector('#adminSheet .admin-pages #pClass #adminRosterHost #rosterEditTable .re-name')?.value,'가상 가온 수정','right roster shows the selected class');
d.querySelector('#adminClassList [data-roster-class="test-class-2"]').click();
assert.equal(d.querySelector('#adminClassList [data-roster-class="test-class-2"]')?.getAttribute('aria-pressed'),'true','choosing another class updates the left selection');
assert.equal(d.querySelector('#adminRosterHost #rosterEditClass')?.value,'test-class-2','right roster follows the selected class');
assert.equal(d.querySelector('#adminRosterHost #rosterEditTable .re-name')?.value,'다른 사람','right roster shows only the other class members');
w.uiTest.user();assert.deepEqual([...d.querySelectorAll('#tabs .tab:not([hidden])')].map(b=>b.dataset.t),['t1']);assert.equal(d.body.classList.contains('ui-sso'),true,'SSO staff retains authenticated bookmark state');assert.ok(d.querySelector('#rightBookmarks'),'SSO staff retains the bookmark rail');assert.equal(w.uiTest.canIntervene(),false);
assert.equal(d.querySelector('#rightBookmarks #tabs'),d.querySelector('#tabs'),'ordinary staff keep their work bookmark rail');
w.uiTest.teacher();
assert.equal(d.querySelectorAll('.teacher-cell .pip').length,2,'attendance controls retain circular status indicators');
w.uiTest.member();assert.equal(d.body.classList.contains('ui-member'),true);assert.equal(d.querySelectorAll('#tabs .tab:not([hidden])').length,0,'ordinary participant screen has no right bookmark');assert.equal(d.querySelector('#rightBookmarks'),null,'ordinary participant screen has no bookmark rail in the DOM');
assert.equal(w.uiTest.categories().actions.join('|'),'문자회신|유선연락|대면|보류|메모|이상없음');
assert.equal(w.uiTest.categories().reasons.join('|'),'건강|입원|가족|이동|우울·고립|참여곤란');
w.uiTest.recurrenceEditor();
const repeat=d.querySelector('[data-k="recurrence"]');repeat.value='daily';repeat.dispatchEvent(new w.Event('input',{bubbles:true}));assert.equal(w.uiTest.classState().recurrence,'daily');
let dates=w.uiTest.scheduleDates();assert.equal(Date.parse(dates.at(-1))-Date.parse(dates.at(-2)),86400000);
// ★ 2026-09-18 — 「격주 첫 수업일」 칸을 표에서 뺐다(좁은 칸에서 제목이 한 글자씩 세로로 쪼개졌다).
//   날짜를 받는 자리는 팝업으로 옮겼지만 **검사하는 보장은 그대로다** — 첫 수업일을 넣으면
//   ① 요일이 그 날짜의 요일로 다시 잡히고 ② 회차 간격이 14일이 된다. 조작 경로만 바꿔 이어서 지킨다.
const pickRecur=()=>d.querySelector('[data-k="recurrence"]');
const setRecur=v=>{const s=pickRecur();s.value=v;s.dispatchEvent(new w.Event('input',{bubbles:true}));};
const dlg=d.querySelector('#anchorDlg');
assert.equal(d.querySelector('[data-k="anchorDate"]'),null,'표에 격주 첫 수업일 칸이 없다');
assert.equal([...d.querySelectorAll('#clsTable th')].some(t=>t.textContent.includes('격주 첫 수업일')),false,'제목줄에도 없다');
setRecur('biweekly');assert.ok(dlg.hasAttribute('open'),'「격주」를 고르면 첫 수업일 팝업이 뜬다');
// 취소는 반복 주기를 직전 값으로 되돌린다 — 안 되돌리면 날짜 없는 격주로 남아 [저장]이 영영 막힌다.
d.querySelector('#anchorDlgCancel').click();
assert.equal(dlg.hasAttribute('open'),false,'취소하면 팝업이 닫힌다');
assert.equal(w.uiTest.classState().recurrence,'daily','취소하면 반복 주기가 직전 값으로 돌아간다');
assert.equal(pickRecur().value,'daily','되돌린 값이 표의 select 에도 보인다');
setRecur('biweekly');d.querySelector('#anchorDlgDate').value='2026-01-05';d.querySelector('#anchorDlgOk').click();
assert.equal(dlg.hasAttribute('open'),false,'확인하면 팝업이 닫힌다');
assert.equal(w.uiTest.classState().anchorDate,'2026-01-05','팝업으로 받은 날짜가 anchorDate 에 들어간다');
assert.equal(w.uiTest.classState().day,'월');dates=w.uiTest.scheduleDates();assert.equal(Date.parse(dates.at(-1))-Date.parse(dates.at(-2)),14*86400000);
// ★ 이미 격주인 수업의 날짜를 나중에 바꿀 수 있어야 한다. select 가 이미 '격주' 면 change 가 다시
//   뜨지 않으므로, [반복] 칸 아래 [첫 수업 m/d] 줄이 유일한 재진입로다 — 없으면 영영 못 고친다.
const reopen=d.querySelector('[data-anchor-edit]');
assert.ok(reopen,'격주 수업에는 첫 수업일을 다시 여는 줄이 있다');
assert.match(reopen.textContent,/1\/5/,'그 줄이 지금 첫 수업일을 보여 준다');
reopen.click();assert.ok(dlg.hasAttribute('open'),'그 줄을 누르면 팝업이 다시 열린다');
d.querySelector('#anchorDlgDate').value='2026-01-07';d.querySelector('#anchorDlgOk').click();
assert.equal(w.uiTest.classState().day,'수','바꾼 날짜의 요일로 다시 잡힌다');
dates=w.uiTest.scheduleDates();assert.equal(Date.parse(dates.at(-1))-Date.parse(dates.at(-2)),14*86400000,'간격은 그대로 14일');
await w.uiTest.leave();assert.equal(d.querySelector('#sheetWrap').textContent,'','logout clears names');
assert.equal(d.querySelector('#closed').hidden,false,'logout returns to the public today-class screen');
d.querySelector('#askBtn').click();
assert.equal(d.querySelector('#staffGatePage').hidden,false,'connect button opens the existing provider gate');
assert.equal(d.querySelector('#page').hidden,true,'connect button alone does not open the work notebook');
assert.equal(d.querySelector('#rightBookmarks'),null,'provider gate has no bookmark rail before authentication');
w.eval("completeProviderLogin('Google',{ok:false,error:'denied'},false,'synthetic')");
assert.equal(d.querySelector('#staffGatePage').hidden,false,'rejected provider login stays at the gate');
assert.equal(d.querySelector('#rightBookmarks'),null,'rejected provider login cannot expose bookmarks');
w.eval("completeProviderLogin('Google',{ok:true,mode:'adm',needsSetup:false},false,null)");
assert.equal(d.querySelector('#staffGatePage').hidden,false,'admin identity without a server token stays at the gate');
assert.equal(d.querySelector('#rightBookmarks'),null,'tokenless admin response cannot expose bookmarks');
w.uiTest.providerLogin('adm');
assert.equal(d.querySelector('#staffGatePage').hidden,true,'successful admin login closes the provider gate');
assert.equal(d.querySelector('#page').hidden,false,'successful admin login opens the work notebook');
assert.equal(d.querySelector('#t6').classList.contains('on'),true,'admin login lands on management rather than attendance');
assert.equal(d.body.classList.contains('admin-settings'),true,'admin login exposes the settings bookmark group');
assert.deepEqual([...d.querySelectorAll('#rightBookmarks #adminSettingsNav .anav')].map(b=>b.dataset.p),['pClass','pData','pSms','pScreen','pInst'],'admin login shows all five settings bookmarks');
assert.equal(d.querySelector('.settings-bookmarks > .bookmark-group-label'),null,'settings bookmarks have no duplicate heading');
assert.equal(d.querySelector('#adminSettingsNav .anav.on')?.dataset.p,'pClass','admin login selects the class settings bookmark');
assert.equal(d.querySelector('#pClass').classList.contains('on'),true,'class settings panel is visible on the two-leaf spread');
assert.equal(d.querySelector('#adminWorkOpen'),null,'admin first entry has no major-work command');
assert.equal(d.querySelectorAll('#rightBookmarks #adminSettingsNav .anav:not([hidden]):not(.portable-hidden)').length,5,'exactly five settings bookmarks are available');
assert.equal(d.querySelector('#rightBookmarks #tabs'),null,'admin first entry shows no work bookmark group');
assert.equal(d.querySelector('#adminClassNav [data-class-view="list"]')?.getAttribute('aria-selected'),'true','admin opens the class-list subview');
for(const id of ['t1','t2','t3']){
  const section=d.getElementById(id),button=d.querySelector(`#adminClassNav [data-class-view="${id}"]`);
  assert.equal(section?.closest('#pClass'),d.querySelector('#pClass'),`${id} original section belongs to the class panel`);
  button.click();
  assert.equal(button.getAttribute('aria-selected'),'true',`${id} class subview is selected`);
  assert.equal(section.classList.contains('on'),true,`${id} class subview opens its original content`);
  assert.equal(d.querySelector('#adminClassHome').hidden,true,`${id} hides the class editor while active`);
}
d.querySelector('#adminClassNav [data-class-view="list"]').click();
assert.equal(d.querySelector('#adminClassHome').hidden,false,'class-list subview restores the roster editor');
d.querySelector('#adminSettingsNav .anav[data-p="pSms"]').click();
assert.equal(d.querySelector('#adminSheet > .admin-context #manualSmsJournal')?.hidden,false,'manual SMS journal opens on the left leaf');
assert.equal(d.querySelector('#adminSheet .admin-pages #pSms #smsSend')!==null,true,'absence sending stays on the right leaf');
assert.equal(d.querySelector('#adminSheet .admin-pages #pSms #smsFree')!==null,true,'existing free sending stays on the right leaf');
const journalKey='todaysconnection.smsjournal.example.test';
const journal=()=>JSON.parse(w.localStorage.getItem(journalKey)).records;
const journalForm=d.querySelector('#manualSmsForm');
const submitJournal=(body,direction='received')=>{
  d.querySelector('#manualSmsMember').value='TEST001';
  d.querySelector('#manualSmsDirection').value=direction;
  d.querySelector('#manualSmsAt').value='2026-10-14T10:30';
  d.querySelector('#manualSmsBody').value=body;
  journalForm.dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
};
submitJournal('첫 답장');
assert.equal(journal().length,1,'manual reply is saved once in the institution-scoped browser store');
assert.deepEqual({memberNo:journal()[0].memberNo,direction:journal()[0].direction,body:journal()[0].body},{memberNo:'TEST001',direction:'received',body:'첫 답장'},'saved reply keeps member, direction and original text');
const firstJournalId=journal()[0].id;
d.querySelector(`[data-sms-journal-edit="${firstJournalId}"]`).click();
assert.equal(d.querySelector('#manualSmsBody').value,'첫 답장','edit loads the stored record into the form');
submitJournal('수정한 답장');
assert.equal(journal().length,1,'editing replaces the record instead of duplicating it');
assert.equal(journal()[0].id,firstJournalId,'editing retains the record identity');
assert.equal(journal()[0].body,'수정한 답장','editing persists the new original text');
submitJournal('보낸 안내','sent');
assert.equal(journal().length,2,'sent manual note can be recorded alongside a reply');
d.querySelector(`[data-sms-journal-delete="${firstJournalId}"]`).click();
assert.equal(journal().length,1,'deleting removes only the chosen manual record');
assert.equal(journal()[0].body,'보낸 안내','the other institution record remains after deletion');
w.uiTest.serverAdmin();
w.applyPhones('회원번호\t전화번호\nTEST001\t010-1234-5678');
w.renderFree();
const freeTarget=d.querySelector('#freeList [data-free-key]');
assert.equal(freeTarget?.disabled,false,'existing free-send recipient becomes selectable with a valid number');
freeTarget.click();
d.querySelector('#freeMsg').value='{이름} 님, {수업} 안내입니다.';
const sendPrompts=[];
w.confirm=message=>{sendPrompts.push(message);return true;};
apiCalls=[];
d.querySelector('#freeSend').click();
await new Promise(r=>setTimeout(r,30));
assert.equal(sendPrompts.length,1,'existing free-send path asks for confirmation before posting');
assert.match(sendPrompts[0],/되돌릴 수 없습니다/,'send confirmation warns that the message cannot be recalled');
const freeRequest=apiCalls.find(x=>x.path==='/api/sms/send'&&x.method==='POST');
assert.deepEqual(freeRequest?.body.messages?.map(m=>({to:m.to,content:m.content,memberNo:m['회원번호']})),[{to:'01012345678',content:'가상 가온 님, 가상 수업 안내입니다.',memberNo:'TEST001'}],'existing free-send path posts the selected personalized message');
assert.match(d.querySelector('#freeResult').textContent,/1건 접수/,'existing free-send result still renders after posting');
w.uiTest.prepareAbsSms();
d.querySelector('#absTpl').value='{이름} 님, {날짜} {수업} 결석 안내입니다.';
d.querySelector('#absAll').click();
assert.equal(d.querySelector('#absSend').disabled,false,'existing absence-send button enables after selecting an absentee with a valid number');
apiCalls=[];
d.querySelector('#absSend').click();
await new Promise(r=>setTimeout(r,30));
const absenceRequests=()=>apiCalls.filter(x=>x.path==='/api/sms/send'&&x.method==='POST');
assert.equal(absenceRequests().length,1,'existing absence-send path posts exactly once');
assert.deepEqual(absenceRequests()[0].body.messages.map(m=>({to:m.to,memberNo:m['회원번호'],name:m['이름']})),[{to:'01012345678',memberNo:'TEST001',name:'가상 가온 수정'}],'absence-send request keeps the selected recipient contract');
d.querySelector('#absList [data-abs]').click();
assert.equal(d.querySelector('#absSend').disabled,false,'previously sent absentee can be deliberately reselected');
const promptsBeforeRetry=sendPrompts.length;
w.confirm=message=>{sendPrompts.push(message);return false;};
d.querySelector('#absSend').click();
assert.equal(sendPrompts.length,promptsBeforeRetry+1,'retry opens a fresh confirmation');
assert.match(sendPrompts.at(-1),/이미 보낸 기록/,'duplicate absence-send warning names the earlier send');
assert.equal(absenceRequests().length,1,'cancelling the duplicate warning prevents a second API request');
await w.uiTest.leave();
assert.equal(d.querySelector('#closed').hidden,false,'admin logout returns to the public today-class screen');
assert.equal(d.querySelector('#rightBookmarks'),null,'admin logout removes the authenticated bookmark rail');
assert.equal(d.querySelector('#manualSmsJournal').hidden,true,'logout hides the manual SMS journal');
assert.equal(d.querySelector('#manualSmsList').children.length,0,'logout clears manual SMS records from the rendered page');
assert.equal(journal().length,1,'logout keeps the institution record in local storage for later login');
d.querySelector('#askBtn').click();
w.uiTest.providerLogin('adm','other.test');
d.querySelector('#adminSettingsNav .anav[data-p="pSms"]').click();
assert.equal(d.querySelectorAll('#manualSmsList .manual-sms-record').length,0,'another institution cannot see the first institution journal');
assert.equal(w.localStorage.getItem('todaysconnection.smsjournal.other.test'),null,'another institution starts with an independent store');
await w.uiTest.leave();
d.querySelector('#askBtn').click();
w.uiTest.providerLogin('adm');
d.querySelector('#adminSettingsNav .anav[data-p="pSms"]').click();
assert.equal(d.querySelectorAll('#manualSmsList .manual-sms-record').length,1,'returning to the original institution restores its journal');
assert.match(d.querySelector('#manualSmsList').textContent,/보낸 안내/,'restored record keeps its text');
await w.uiTest.leave();
d.querySelector('#askBtn').click();
w.uiTest.providerLogin('user');
assert.equal(d.querySelector('#closed').hidden,false,'nonadmin provider login keeps the existing class-code entry flow');
assert.equal(d.querySelector('#page').hidden,true,'nonadmin login does not expose the work notebook before class-code entry');
assert.equal(d.querySelector('#rightBookmarks'),null,'nonadmin provider login has no admin settings rail before class-code entry');
for(const id of ['t1','t2','t3'])assert.equal(d.getElementById(id)?.parentElement,d.querySelector('#page'),'ordinary staff retain the original top-level work sections');
assert.deepEqual(errors,[],'no script runtime errors');
dom.window.close();console.log('Notebook integration passed: real render/events, signal cycle, counts, size, descriptive help, save rollback, cancel, role tabs, categories and logout.');
