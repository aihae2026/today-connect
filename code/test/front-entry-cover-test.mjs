import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from 'node:fs';import assert from 'node:assert/strict';import {createRequire} from 'node:module';
const require=createRequire(new URL('../backend-base/package.json',import.meta.url));const {JSDOM}=require('jsdom');
const html=fs.readFileSync(new URL('../deploy/index.html',import.meta.url),'utf8');
const entry=html.indexOf('id="entryNotebook"');const sync=html.indexOf('<script src="/tc-sync.js"');const auth=html.indexOf('<script src="https://cdn.jsdelivr.net/npm/@azure/msal-browser');
assert.ok(entry>0&&entry<sync&&sync<auth,'static cover precedes all blocking application/auth scripts');
assert.equal((html.match(/id="entryNotebook"/g)||[]).length,1);
assert.ok(!html.slice(html.indexOf('/* Presentation toolkit.')).includes("document.createElement('div');intro"),'toolkit never recreates cover after login');
function open(url){const jobs=new Map();let seq=0;const dom=new JSDOM(html.slice(0,sync),{url,runScripts:'dangerously',beforeParse(w){IMPL.win(w);w.matchMedia=()=>({matches:false});w.setTimeout=(fn,delay)=>{jobs.set(++seq,{fn,delay});return seq};w.clearTimeout=id=>jobs.delete(id);}});return {dom,w:dom.window,jobs};}
for(const route of ['/demo','/sample']){
 const {dom,w}=open('https://app.example.org'+route);
 assert.ok(w.document.querySelector('#entryNotebook'),'shared notebook entry is present at '+route);
 assert.ok(w.document.querySelector('#devLogo'),'shared footer brand hook is present at '+route);
 dom.window.close();
}
{
 // 표지는 사용자가 누를 때만 열린다. 자동 타이머는 두지 않는다.
 const {dom,w,jobs}=open('https://app.example.org/sample');const cover=w.document.getElementById('entryNotebook');
 assert.ok(cover&&!cover.classList.contains('opening'),'cover visible before application startup');
 assert.equal(jobs.size,0,'cover never opens itself on a timer');
 const asked=[];w.capturePaperPage=(node,face)=>asked.push({node,face});let flipped=null;w.runPageFlipTransition=opts=>{flipped=opts;return Promise.resolve();};
 cover.querySelector('.intro-cover').click();
 assert.ok(cover.classList.contains('opening'),'pressing the cover opens the notebook');
 assert.equal(asked.length,1,'the cover face is captured exactly once');
 assert.ok(asked[0].node.classList.contains('intro-cover')&&/var\(--cover\)/.test(asked[0].face),'the turning page wears the green cover');
 assert.ok(flipped&&flipped.direction==='forward','the page flip runs here');
 [...jobs.values()][0].fn();assert.equal(w.document.getElementById('entryNotebook'),null,'cover is removed once opened');
 dom.window.close();
}
{
 // 넘김 효과는 이 표지에서만 작동한다. 나머지 자리는 코드를 남긴 채 꺼 둔다.
 const {dom,w}=open('https://app.example.org/sample');
 assert.equal(w.PAGE_FLIP_SCOPE.intro,true,'the entry cover turns pages');
 assert.equal(w.PAGE_FLIP_SCOPE.tab,false,'work-tab flip is held back');
 assert.equal(w.PAGE_FLIP_SCOPE.adminSetting,false,'admin-setting flip is held back');
 dom.window.close();
}
assert.ok(/const animate=!!window\.PAGE_FLIP_SCOPE\?\.tab&&/.test(html),'work-tab flip stays in the code but switched off');
assert.ok(/const flipSetting=!!window\.PAGE_FLIP_SCOPE\?\.adminSetting&&/.test(html),'admin-setting flip stays in the code but switched off');
assert.ok(html.includes('window.runPageFlipTransition=')&&html.includes('paper-flip.js'),'the flip engine and adapter are kept for later use');
{
 const {dom,w,jobs}=open('https://app.example.org/sample');w.document.querySelector('.intro-brand').click();assert.ok(w.document.querySelector('.notebook-intro.opening'));assert.ok(![...jobs.values()].some(j=>j.delay===2500),'no automatic opening timer remains');dom.window.close();
}
for(const suffix of ['?code=synthetic&state=test','#code=synthetic&state=test','?error=access_denied']){const {dom,w,jobs}=open('https://app.example.org/'+suffix);assert.equal(w.document.getElementById('entryNotebook'),null,'auth callback does not replay cover');assert.equal(jobs.size,0);dom.window.close();}
console.log('Entry cover passed: static first paint, opens only on press with the green cover turning, flip limited to this cover, no replay on authentication callbacks.');
