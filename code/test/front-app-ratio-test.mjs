/* 오늘의연결 — 앱 화면 비율(노트형 폭 상한) 검사 (2026-09-17)
 *
 * 무엇을 보나 — 기관 관리자가 고르는 **세로:가로 비율**이 화면에 어떻게 걸리는가다.
 * front-textsize-test.mjs 와 같은 JSDOM 방식으로 진짜 화면을 띄운다(같은 다리, 같은 관용구).
 *
 * ⚠️ 여기서 "1080px 모니터에서 폭이 정말 648px 이 된다" 를 주장하지 않는다 — jsdom 은
 *   min()·calc(100dvh * var(…)) 를 풀어 px 를 내놓지 못한다. 실측 폭·좌우 여백·가로 스크롤은
 *   실브라우저(playwright)에서만 확인할 수 있고, 이 작업에서는 그쪽을 따로 쟀다.
 *   이 파일이 지키는 것은 그 앞단의 **계약**이다:
 *     · 폭 상한 선언이 실제로 존재하고, 그 모양이 min(기존 상한, calc(100dvh * var(--app-wh))) 이다
 *     · ★ 높이를 고정하지 않는다 — .wrap 에 aspect-ratio·height 가 붙지 않았다
 *       (붙으면 큰글씨 2배와 강사 화면 height:100dvh 가 잘린다)
 *     · '제한 없음' 이면 body 클래스가 떨어져 **그 블록이 한 줄도 적용되지 않는다**
 *     · 값 → 배율 사전(APP_RATIO_WH)이 라벨의 산수와 맞는다(5:3 → 가로/세로 = 3/5 = .6)
 *     · 서버가 쓰는 목록(worker/src/control.js 의 APP_RATIOS)과 화면의 <option> 이 같다
 *     · 로그인 전 공개 응답만으로도 비율이 걸리고, 로그인이 먼저 끝났으면 자격증명이 이긴다
 *     · 관리 설정의 <select> 가 값을 받고, 저장이 글씨 크기와 **한 번에** 실려 나간다
 *
 * ★★ 2026-09-17 — **기본값이 바뀌었다.** ★★
 *   관리자가 아무 값도 정하지 않은 기관의 기본은 더 이상 5:3 이 아니라 **"half"**(창 폭의 50%,
 *   1025px 이상에서만, 가운데)다. 관리자가 고른 네 값(5:3·4:3·3:2·none)의 동작은 **불변**이고,
 *   그 불변을 못박는 것이 이 파일의 절반이다(§1 · §2 · §4 · §6).
 *
 * ★★★ 2026-09-18 — **"half" 가 정식 값이 되었다(그리고 서버 기본값도 그것이다).** ★★★
 *   어제까지 "half" 는 이 파일 안에서 "프런트에만 있는 토큰" 이었다. 서버도 컨트롤 DB 도
 *   셀렉터도 모르는 값이라, 저장 본문에 실리면 400 이 나는 것이 유일한 제약이었다.
 *   그런데 그 설계에는 구멍이 있었다 — **서버가 값을 내려보내는 순간 프런트 기본값은
 *   밀려난다.** 라이브 실측(공개 API): /sample → appRatio:"4:3" · /demo → appRatio:"none".
 *   즉 "half" 는 **어느 기관에도 걸리지 않았다.**
 *   그래서 사용자 결정으로 세 곳을 함께 올렸다(2026-09-18):
 *     · worker/src/control.js  APP_RATIOS = ['half','5:3','4:3','3:2','none'] · fallback 'half'
 *     · sql/schema-control.sql  DEFAULT 'half' · CHECK 다섯 값
 *       (이행: sql/migrate-control-app-ratio-half.sql — 표 재생성이다)
 *     · deploy/index.html  <select> 맨 위에 <option value="half">화면 절반 (기본)</option>
 *   바뀐 단언은 **뒤집힌 것들**이다 — 이제 "half" 는 <option> 에 **있고**, APP_RATIO_WH
 *   사전에는 여전히 **없다**('none' 과 같은 성질: 높이에서 폭을 끌어오지 않는다).
 *   그리고 §8 은 "두 기본값이 일부러 어긋나 있다" 가 아니라 **"같아야 한다"** 를 못박는다.
 *
 * ★ 배포 순서 — 이행 SQL → 워커 → 프런트(Pages). 프런트를 먼저 내보내면 그 사이 관리자가
 *   「화면 절반」을 골라 저장할 때 옛 워커가 400 을 낸다(이행 파일 머리말 ③에 같은 말).
 *
 * 실행: node test/front-app-ratio-test.mjs
 */
import { IMPL } from "./front-impl-_harness.mjs";   /* W16 구현 선택 배선(TC_IMPL=rust) — 맨 먼저 */
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../backend-base/package.json',import.meta.url));
const {JSDOM,VirtualConsole}=require('jsdom');

let pass=0,fail=0;
const ok=(label,cond,detail='')=>{ if(cond){pass++;console.log('  ✓ '+label);} else {fail++;console.log('  ✗ '+label+(detail?'\n      → '+detail:''));} };
const section=t=>console.log('\n▌'+t);

const HTML_SRC=fs.readFileSync(new URL('../deploy/index.html',import.meta.url),'utf8');
const CONTROL_SRC=fs.readFileSync(new URL('../backend-base/worker/src/control.js',import.meta.url),'utf8');

/* front-textsize-test.mjs 와 **같은 다리**다. 규칙을 새로 만들지 않고 그 파일의 관용구를 따른다. */
let html=HTML_SRC;
const bridge=`
window.ratioTest={
 apply(appRatio){return applyAppRatio(appRatio===undefined?null:{appRatio});},
 publicLate(appRatio){return applyPublicAppRatio({slug:'other',name:'남의 기관',appRatio});},
 login(appRatio){const inst={domain:'demo.invalid',name:'가상 기관',status:'active',hasLogo:false,textSize:'normal',appRatio};
   ME={email:'t@demo.invalid',name:'가상 관리자',mode:'adm',institution:inst};applyInstitution(inst);},
 table(){return APP_RATIO_WH;},
 dflt(){return APP_RATIO_DEFAULT;},
 render(appRatio){ME={email:'t@demo.invalid',name:'가상 관리자',mode:'adm',
   institution:{domain:'demo.invalid',name:'가상 기관',status:'active',hasLogo:false,textSize:'normal',appRatio}};
   renderInstPanel();return document.getElementById('instAppRatio').value;},
 /* 저장 본문을 가로챈다 — 실제 saveInstPanel 을 태워 "무엇이 실려 나가는가" 만 본다. */
 async save(appRatio,textSize){let sent=null;const real=window.api;
   /* PUT 만 본다 — renderInstPanel 이 뒤이어 부르는 명단 조회(GET)가 sent 를 덮지 않게. */
   window.api=async(path,opt)=>{if(opt&&opt.method==='PUT')sent={path,opt};
     const b=(opt&&opt.body)||{};
     return {ok:true,admins:[],members:[],institution:{domain:'demo.invalid',name:'가상 기관',status:'active',hasLogo:false,textSize:b.textSize,appRatio:b.appRatio}};};
   document.getElementById('instName').value='가상 기관';
   document.getElementById('instAppRatio').value=appRatio;
   document.getElementById('instTextSize').value=textSize;
   await saveInstPanel();window.api=real;return sent;}
};`;
html=html.replace('handleNaverReturn();\n</script>','handleNaverReturn();\n'+bridge+'\n</script>');
html=html.replace(/<script\b[^>]*src=[^>]*><\/script>/gi,'');

function boot({url='http://127.0.0.1:8801/',pub=null}={}){
  const errors=[];
  const vc=new VirtualConsole();vc.on('jsdomError',e=>errors.push(e.message));
  const dom=new JSDOM(html,{url,runScripts:'dangerously',virtualConsole:vc,beforeParse(w){IMPL.win(w);
    w.scrollTo=()=>{};w.matchMedia=()=>({matches:true,addListener(){},addEventListener(){}});w.alert=()=>{};w.confirm=()=>false;
    w.fetch=async(u)=>({ok:true,status:200,json:async()=>
      (pub && String(u).includes('/api/public/')) ? pub : ({ok:true,classes:[],institutions:[]})});
  }});
  return {dom,w:dom.window,d:dom.window.document,errors};
}
const wh=w=>w.document.documentElement.style.getPropertyValue('--app-wh').trim();
const capped=d=>d.body.classList.contains('app-ratio');
const halfed=d=>d.body.classList.contains('app-half');

// ── 0. CSS 계약 — 폭만 건다 ────────────────────────────────────────────────
section('0. CSS 선언 자체 — 폭 상한은 있고, 높이 고정은 없다');
{
  /* ★ 원문에서 본다. 이 한 줄이 이 작업의 전부이므로, 지워지거나 모양이 바뀌면 여기서 죽는다.
     (변이 검사: 이 선언에서 calc(100dvh…) 를 빼면 아래 세 줄이 함께 빨개진다.) */
  const rule=(HTML_SRC.match(/body\.app-ratio \.wrap\{[^}]*\}/)||[''])[0];
  ok('★ body.app-ratio .wrap 규칙이 있다', !!rule, '규칙을 찾지 못했다');
  ok('★★ 폭 상한을 높이에서 끌어온다 — calc(100dvh * var(--app-wh))',
    /calc\(100dvh\s*\*\s*var\(--app-wh\)\)/.test(rule), rule);
  ok('★★ 기존 상한과 min() 으로 묶었다 — 비율은 "더 좁게만" 작용한다',
    /max-width:\s*min\(\s*var\(--wrap-cap[^)]*\)\s*,\s*calc\(/.test(rule), rule);
  ok('★ 가운데 세운다(좌우 auto)', /margin-left:auto/.test(rule) && /margin-right:auto/.test(rule), rule);
  ok('★★ 높이를 고정하지 않는다 — aspect-ratio 도 height 도 없다(큰글씨 2배·강사 100dvh 가 잘린다)',
    !/aspect-ratio/.test(rule) && !/[^-]height\s*:/.test(rule), rule);
  ok('★ 선택자가 body.app-ratio 다 — "제한 없음" 이면 이 블록이 통째로 안 걸린다',
    /^body\.app-ratio /.test(rule), rule);
  /* ★ 이 :root 선언은 이제 **기본값이 아니다.** body.app-ratio(관리자가 고른 세 비율) 전용
     폴백이다 — 인라인 --app-wh 가 아직 안 붙은 찰나에 min() 이 무효가 되어 상한이 통째로
     풀리는 것을 막는다. 기본값은 아래 §0-half 의 body.app-half 블록이다. */
  ok('★ body.app-ratio 용 --app-wh 폴백(.6)이 :root 에 남아 있다',
    /:root\{\s*--app-wh:\.?0?\.6\s*\}/.test(HTML_SRC), '(:root{--app-wh:.6}) 를 찾지 못했다');
  ok('★ 이 파일 어디에도 .wrap 에 aspect-ratio 를 걸지 않았다',
    !/\.wrap[^{]*\{[^}]*aspect-ratio/.test(HTML_SRC));
}

// ── 0-half. 새 기본값의 CSS 계약 — 50vw 는 **1025px 이상에서만** ────────────
section('0-half. 기본 폭 = 창 폭의 절반 · 가운데 — 그리고 1024px 이하에는 안 걸린다');
{
  /* ★ 원문에서 미디어쿼리째 본다. 50vw 를 미디어쿼리 밖으로 꺼내면 390px 휴대폰에서
     본문이 195px 이 된다 — 요구의 "휴대폰은 지금과 완전히 동일" 이 그 자리에서 깨진다.
     (변이 검사: @media 를 지우면 아래 두 줄이 함께 빨개진다.) */
  const half=(HTML_SRC.match(/@media \(min-width:1025px\)\{[\s\S]*?\n\}/)||[''])[0];
  ok('★★ 기본 폭 규칙이 @media (min-width:1025px) 안에 있다', /body\.app-half \.wrap\{/.test(half),
    half.slice(0,200)||'@media (min-width:1025px) 블록을 찾지 못했다');
  ok('★★ 그 안에서 max-width:50vw 다(창 폭의 절반)', /body\.app-half \.wrap\{[^}]*max-width:\s*50vw/.test(half), half.slice(0,200));
  ok('★ 가운데 세운다(좌우 auto)',
    /body\.app-half \.wrap\{[^}]*margin-left:auto[^}]*margin-right:auto/.test(half), half.slice(0,200));
  ok('★★ 1024px 이하에는 상한이 없다 — 미디어쿼리 밖에 50vw 가 새어 나가지 않았다',
    !/body\.app-half[^{]*\{[^}]*50vw/.test(HTML_SRC.replace(half,'')), '미디어쿼리 밖에서 body.app-half + 50vw 를 찾았다');
  ok('★★ 높이를 고정하지 않는다 — app-half 규칙에 aspect-ratio 도 height 도 없다',
    !/body\.app-half[^{]*\{[^}]*(aspect-ratio|[^-]height\s*:)/.test(HTML_SRC), half.slice(0,300));

  /* ★ 진입 표지 — "처음 링크로 접속한 화면부터" 가 요구였다. .wrap 바깥의 fixed 오버레이라
     별도 규칙이 필요하다. **폭만** 맞추고 높이(:898 의 height:100dvh)는 건드리지 않는다. */
  ok('★ 진입 표지(.intro-cover)도 같은 폭으로 선다',
    /body\.app-half \.notebook-intro \.intro-cover\{[^}]*width:\s*50vw/.test(half), half.slice(0,400));
  ok('★ 그 표지 규칙이 높이를 건드리지 않는다(표지가 한 화면으로 남는다)',
    !/body\.app-half \.notebook-intro \.intro-cover\{[^}]*(height|aspect-ratio)/.test(half), half.slice(0,400));

  /* ★ 법적 고지 본문 — max-width 만 있고 여백 auto 가 없으면 넓은 화면에서 왼쪽에 붙는다 */
  ok('★ 엔딩 크레딧 본문이 가운데로 선다(max-width 옆에 margin-inline:auto)',
    /\.legal-credits \.legal-body\{[^}]*max-width:760px[^}]*margin-inline:auto/.test(HTML_SRC));
}

// ── 1. 값 사전 — 라벨의 산수와 맞는가 ──────────────────────────────────────
section('1. 값 → 배율 사전 — 라벨이 세로:가로이고, 변환은 한 곳에서만 한다');
{
  const {w}=boot();
  const T=w.ratioTest.table();
  ok('사전에 값이 셋이다(제한 없음은 일부러 없다)', Object.keys(T).length===3, JSON.stringify(T));
  ok('★★ 제한 없음(none)은 사전에 없다 — 계산 경로가 한 톨도 없어야 되돌리기가 안전하다',
    !('none' in T), JSON.stringify(T));
  for(const [label,v] of Object.entries(T)){
    const [세로,가로]=label.split(':').map(Number);
    ok(`★ ${label} 의 배율이 가로/세로 = ${가로}/${세로} 와 같다`,
      Math.abs(v-(가로/세로))<0.0005, `${label} → ${v} (기대 ${(가로/세로).toFixed(4)})`);
    ok(`  → ${label} 은 1보다 작다(세로가 더 길다)`, v<1, String(v));
  }
  ok('★★ 기본값은 "half" 다 — 창 폭의 절반(2026-09-17 사용자 확정 · 2026-09-18 정식화)',
    w.ratioTest.dflt()==='half', w.ratioTest.dflt());
  /* ★★ 2026-09-18 — 이 단언은 **살아남는다**(뒤집히지 않는다). "half" 가 정식 값이 된 뒤에도
     APP_RATIO_WH 사전에는 들어가면 안 된다. 사전은 "높이에서 폭을 끌어오는 산수"의 표인데
     half 는 뷰포트 **폭**(50vw) 기준이라 그 산수로 표현할 수 없다 — 'none' 이 사전에 없는
     것과 **정확히 같은 성질**이다. 사전에 들어가면 applyAppRatio 가 app-ratio 클래스를 붙이고
     --app-wh 를 세워, 절반 폭 대신 엉뚱한 높이 기준 상한이 걸린다. */
  ok('★★ "half" 는 APP_RATIO_WH 사전에 **여전히** 없다(뷰포트 폭 기준이라 높이 산수로 못 쓴다)',
    !('half' in T), JSON.stringify(T));

  /* ★ 서버 목록(worker/src/control.js) · 화면 사전 · <select> 의 <option> **셋이 같다.**
     하나만 고치면 관리자가 고른 값이 조용히 기본값으로 접힌다. */
  const server=(CONTROL_SRC.match(/column:\s*"app_ratio",\s*\n\s*choices:\s*\[([\s\S]*?)\n\s*\],/)||[])[1]||'';
  const serverValues=[...server.matchAll(/\["([^"]+)",/g)].map(m=>m[1]);
  /* ★ 2026-09-18 — 넷 → **다섯**. 늘어난 것이 'half' 이고, 목록 맨 앞이다. */
  ok('★★ 서버의 APP_RATIOS 목록을 읽어 왔다(다섯 값)', serverValues.length===5, JSON.stringify(serverValues));
  ok('★★ 서버 목록 맨 앞이 half 다', serverValues[0]==='half', JSON.stringify(serverValues));
  const options=[...(HTML_SRC.match(/<select class="fld" id="instAppRatio">([\s\S]*?)<\/select>/)||['',''])[1]
    .matchAll(/value="([^"]+)"/g)].map(m=>m[1]);
  ok('★★ <select> 의 값이 서버 목록과 **순서까지** 같다',
    JSON.stringify(options)===JSON.stringify(serverValues), `화면 ${JSON.stringify(options)} / 서버 ${JSON.stringify(serverValues)}`);
  /* ★ 2026-09-18 — 사전(3) + none + half = 서버 목록(5). 사전 밖에 있는 값이 **둘**이 되었다. */
  ok('★ 사전 + none + half 가 그 목록과 같은 집합이다',
    JSON.stringify([...Object.keys(T),'none','half'].sort())===JSON.stringify([...serverValues].sort()),
    `사전+2 ${JSON.stringify([...Object.keys(T),'none','half'].sort())} / 서버 ${JSON.stringify([...serverValues].sort())}`);
  const labels=(HTML_SRC.match(/<select class="fld" id="instAppRatio">([\s\S]*?)<\/select>/)||['',''])[1];
  /* ★★ 2026-09-18 — **여기가 뒤집힌 자리다.** 어제는 "half 가 옵션에 없어야 한다" 였다.
     이제 half 는 서버·DB 가 아는 정식 값이고 기본값이므로, 관리자가 **고를 수 있어야** 한다.
     빈 칸(="아직 정하지 않음")을 보여 주던 회피가 사라진 것이 이 판의 핵심이다. */
  ok('★★ "half" 가 <select> 옵션에 **있다**(관리자가 고를 수 있고 저장도 된다)',
    options.includes('half'), JSON.stringify(options));
  ok('★★ 그리고 맨 위에 있다 — 기본값이 첫 줄이라 관리자가 무엇이 기본인지 바로 본다',
    options[0]==='half', JSON.stringify(options));
  ok('★ 나머지 네 옵션의 값과 순서는 그대로다(비율 조정 기능은 건드리지 않았다)',
    JSON.stringify(options.slice(1))===JSON.stringify(['5:3','4:3','3:2','none']), JSON.stringify(options));
  ok('★ 라벨이 세로:가로임을 드러낸다(5 : 3)', /5 : 3/.test(labels), labels);
  /* ★★ 2026-09-18 — 이것도 뒤집혔다. 어제는 "어떤 옵션도 자기를 기본이라 말하지 않는다" 였다
     (기본값 half 가 고를 수 없는 값이었으므로 그 말이 참이었다). 이제는 반대로,
     **기본값인 half 옵션만** 자기가 기본이라고 말해야 한다. */
  ok('★★ 「화면 절반」 옵션이 자기가 기본이라고 말한다',
    /<option value="half">[^<]*기본[^<]*<\/option>/.test(labels), labels);
  /* ★ 주석을 걷어내고 <option> 의 **사람이 읽는 글자**만 본다 — 주석에도 "기본값" 이 적혀 있다. */
  const optText=[...labels.replace(/<!--[\s\S]*?-->/g,'').matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map(m=>m[1]);
  ok('★★ 그리고 **그 옵션만** 기본이라고 말한다 — 5:3 은 더 이상 기본이 아니다',
    optText.filter(t=>/기본/.test(t)).length===1 && /기본/.test(optText[0]), JSON.stringify(optText));
  ok('★ "제한 없음" 라벨이 무엇을 하는지 말한다(화면 폭에 맞춤)', /제한 없음 \(화면 폭에 맞춤\)/.test(labels), labels);
  ok('★ 라벨(<label for=…>)도 세로:가로라고 적어 준다', /<label for="instAppRatio">[^<]*세로[^<]*가로/.test(HTML_SRC));
}

// ── 2. applyAppRatio — 클래스와 변수 ───────────────────────────────────────
section('2. 값을 걸면 클래스와 --app-wh 가 함께 움직인다');
{
  const {w,d}=boot();
  /* ★★ 기본값이 바뀐 자리다. 첫 화면은 app-ratio 가 아니라 **app-half** 로 뜬다. */
  ok('★★ 첫 화면부터 이미 절반 폭으로 걸려 있다(app-half)', halfed(d), d.body.className);
  ok('★ 그때 app-ratio 는 붙지 않는다 — 폭 상한 두 벌이 다투지 않는다', !capped(d), d.body.className);
  ok('  → --app-wh 인라인 값이 없다(절반 폭은 높이를 안 본다)', wh(w)==='', wh(w));

  /* ★★ 관리자가 고른 네 값의 동작은 **이번 변경으로 한 톨도 달라지지 않았다.**
     아래 여섯 줄이 그 증거다 — 셋은 app-ratio + --app-wh, none 은 둘 다 없음. */
  w.ratioTest.apply('5:3');
  ok('★★ 불변 — 5:3 은 app-ratio + 0.6 그대로', capped(d) && !halfed(d) && Number(wh(w))===0.6, `${d.body.className} / ${wh(w)}`);
  w.ratioTest.apply('4:3');
  ok('★★ 불변 — 4:3 은 app-ratio + 0.75 그대로', capped(d) && !halfed(d) && Number(wh(w))===0.75, `${d.body.className} / ${wh(w)}`);
  w.ratioTest.apply('3:2');
  ok('★★ 불변 — 3:2 는 app-ratio + 0.6667 그대로',
    capped(d) && !halfed(d) && Math.abs(Number(wh(w))-0.6667)<0.0005, `${d.body.className} / ${wh(w)}`);

  w.ratioTest.apply('none');
  ok('★★ 불변 — 제한 없음이면 **두 클래스가 모두** 떨어진다(상한이 한 줄도 안 걸린다)',
    !capped(d) && !halfed(d), d.body.className);
  ok('★ 인라인 --app-wh 도 지운다(남겨 두면 나중에 클래스만 다시 붙었을 때 옛 값이 되살아난다)',
    wh(w)==='', wh(w));

  w.ratioTest.apply('5:3');
  ok('다시 5:3 으로 되돌아온다', capped(d) && Number(wh(w))===0.6, wh(w));

  /* ★★ 2026-09-18 — 이제 서버가 'half' 를 **실제로 내려보낸다.** 기본값으로 접혀서가 아니라
     관리자가 고른 값으로 들어오는 경로다. 그때도 결과는 절반 폭이어야 한다. */
  ok('★★ 서버가 내려보낸 "half" 를 그대로 받아 절반 폭으로 선다',
    w.ratioTest.apply('half')==='half' && halfed(d) && !capped(d) && wh(w)==='',
    `${d.body.className} / ${wh(w)}`);
  /* 서버가 값을 소문자로 정규화해 내려보내므로 화면은 소문자만 상대한다. 그래도 어쩌다
     대문자가 오면 "모르는 값" → 기본값(half) 경로로 떨어져 결과는 같다. */
  ok('★ " HALF " 같은 변형이 와도 끝 상태는 절반 폭이다',
    w.ratioTest.apply(' HALF ')==='half' && halfed(d) && !capped(d), d.body.className);

  /* ★★ 여기가 새 계약이다 — 모르는 값·빈 값은 이제 **절반 폭 기본값**으로 접힌다.
     예전에는 5:3 으로 접혔다. 관리자가 고르지 않은 것을 고른 것처럼 다루지 않는다. */
  for(const bad of ['9:9','0.6','',' ','5:3;drop']){
    const got=w.ratioTest.apply(bad);
    ok(`★★ 모르는 값 ${JSON.stringify(bad)} 는 **절반 폭 기본값(half)** 으로 접는다`,
      got==='half' && halfed(d) && !capped(d) && wh(w)==='', `${got} / ${d.body.className} / ${wh(w)}`);
  }
  ok('★★ 값이 아예 없으면(기관 미상) 절반 폭 기본값으로 선다',
    w.ratioTest.apply(undefined)==='half' && halfed(d) && !capped(d));

  /* ★★ 새 단언 ④ — 두 클래스가 **절대 동시에 붙지 않는다.** 붙으면 폭 상한 두 벌이
     같은 .wrap 을 두고 다투고, 어느 쪽이 이기는지는 CSS 순서에 달린 조용한 버그가 된다. */
  for(const v of ['5:3','4:3','3:2','none','half','9:9',undefined]){
    w.ratioTest.apply(v);
    ok(`  → ${JSON.stringify(v)} 에서 app-half 와 app-ratio 가 동시에 붙지 않는다`,
      !(halfed(d)&&capped(d)), d.body.className);
  }
}

// ── 3. 로그인 전 공개 응답으로도 걸린다 ────────────────────────────────────
section('3. 로그인 전 — 공개 표지가 이미 그 기관 폭으로 뜬다');
/* 실제 경로를 태운다: /api/public/:slug/classes 응답에 institution.appRatio 가 실려 온다
   (서버의 그 모양은 worker/src/tenant.js 의 openInstitution — 여섯 번째 키가 appRatio 다).
   ★ 이 줄이 없으면 공개 표지는 화면 폭 전체로 떴다가 로그인하는 순간 덜컥 좁아진다. */
const PUB=(appRatio,classes=[])=>({ok:true,day:'월',classes,
  institution:{slug:'sample',name:'샘플기관',hasLogo:false,logoMime:null,textSize:'normal',appRatio}});
{
  const {dom,w,d,errors}=boot({url:'http://127.0.0.1:8801/sample',pub:PUB('none')});
  await new Promise(r=>setTimeout(r,60));
  ok('★★ 로그인 전에 기관이 고른 "제한 없음" 이 걸린다(기본 5:3 이 그대로 남지 않는다)',
    !capped(d), d.body.className);
  ok('스크립트 오류가 없다', errors.length===0, JSON.stringify(errors));
  dom.window.close();
}
{
  const {dom,w,d,errors}=boot({url:'http://127.0.0.1:8801/sample',pub:PUB('3:2')});
  await new Promise(r=>setTimeout(r,60));
  ok('★ 수업이 0건인 날에도 걸린다 — 그날도 강사는 이 화면을 본다',
    capped(d) && Math.abs(Number(wh(w))-0.6667)<0.0005, `${d.body.className} / ${wh(w)}`);
  dom.window.close();
}
{
  /* 이행 전(서버가 appRatio 를 안 실어 준 응답)에도 화면이 깨지지 않는다 */
  const {dom,w,d,errors}=boot({url:'http://127.0.0.1:8801/sample',
    pub:{ok:true,day:'월',classes:[],institution:{slug:'sample',name:'샘플기관',hasLogo:false}}});
  await new Promise(r=>setTimeout(r,60));
  /* ★★ 새 계약 — 서버가 appRatio 를 안 실어 주는 상태(컨트롤 DB 이행 전)가 **지금 운영 상태**다.
     그러므로 이 줄이 곧 "실제 기관에서 무엇이 보이는가" 다: 창 폭의 절반, 가운데. */
  ok('★★ 값이 없는 응답(이행 전 = 지금 운영 상태)에서는 절반 폭 기본값으로 선다',
    halfed(d) && !capped(d) && wh(w)==='', `${d.body.className} / ${wh(w)}`);
  ok('스크립트 오류가 없다', errors.length===0, JSON.stringify(errors));
  dom.window.close();
}

// ── 4. 자격증명이 URL 을 이긴다 ────────────────────────────────────────────
section('4. 로그인이 먼저 끝났으면 남의 기관 주소가 내 화면을 못 바꾼다');
{
  const {w,d}=boot();
  w.ratioTest.login('5:3');
  ok('로그인한 기관 값이 걸린다(5:3)', capped(d) && Number(wh(w))===0.6, wh(w));
  w.ratioTest.publicLate('none');
  ok('★★ 늦게 도착한 남의 기관 공개 응답이 내 폭을 바꾸지 못한다',
    capped(d) && Number(wh(w))===0.6, `${d.body.className} / ${wh(w)}`);

  /* 관리자가 관리 설정에서 저장하면 **자기 화면도 즉시** 바뀐다(applyInstitution 을 탄다) */
  w.ratioTest.login('none');
  ok('★ 관리자가 제한 없음으로 바꾸면 그 자리에서 풀린다', !capped(d), d.body.className);
}

// ── 5. 관리 설정 화면 — 칸이 값을 받고, 한 번에 저장된다 ───────────────────
section('5. 관리 설정 › 기관 정보 — 글씨 크기와 같은 칸·같은 저장 버튼');
{
  const {w,d}=boot();
  ok('★ <select id="instAppRatio"> 가 화면에 있다', !!d.getElementById('instAppRatio'));
  ok('★ 글씨 크기 칸 바로 옆(같은 .fgrid.two)에 있다',
    d.getElementById('instTextSize').closest('.fgrid')===d.getElementById('instAppRatio').closest('.fgrid'));
  ok('설명 사전(descriptions)에 항목이 있다', /instAppRatio:'[^']{40,}'/.test(HTML_SRC));
  ok('★ 그 설명이 "제한 없음" 으로 되돌릴 수 있다는 것을 말해 준다',
    /instAppRatio:'[^']*제한 없음[^']*'/.test(HTML_SRC));

  for(const v of ['half','5:3','4:3','3:2','none'])
    ok(`renderInstPanel 이 ${v} 를 칸에 세운다`, w.ratioTest.render(v)===v, JSON.stringify(w.ratioTest.render(v)));
  /* ★★ 2026-09-18 — **여기가 뒤집힌 자리다.** 어제는 값이 없으면 칸을 **비웠다.**
     화면에 실제로 걸리는 값("half")이 <select> 에도 서버에도 없어, 보여 줄 수 있는 것이
     빈 칸뿐이었기 때문이다(그 빈 칸이 "아직 정하지 않음" 이라는 사실을 말해 주기도 했다).
     이제 half 는 첫 옵션이고 기본값이므로, **칸에 보이는 값과 화면에 걸린 값이 같아진다** —
     빈 칸으로 둘 이유가 사라졌고, 저장돼도 서버가 받는다.
     (저장 본문에서 "빈 값이면 키를 뺀다" 는 안전망은 §6 에서 그대로 지킨다.) */
  ok('★★ 값이 없는 기관에서는 칸이 **기본값(half)** 을 고른 상태로 뜬다 — 화면에 실제로 걸린 값과 같다',
    w.ratioTest.render(undefined)==='half', JSON.stringify(w.ratioTest.render(undefined)));
  ok('★★ 모르는 값이 와도 기본값으로 떨어진다(빈 칸이 아니다)',
    w.ratioTest.render('9:9')==='half', JSON.stringify(w.ratioTest.render('9:9')));
  ok('★★ 칸에 "half" 를 세우면 이제 <select> 가 받는다(옵션에 있으므로)',
    w.ratioTest.render('half')==='half', JSON.stringify(w.ratioTest.render('half')));
}

// ── 6. 저장 — 한 번의 PUT 에 둘이 함께 실린다 ──────────────────────────────
section('6. 저장 — 새 엔드포인트 없이 PUT /api/institution 한 번');
{
  const {w,d}=boot();
  w.ratioTest.render('5:3');
  const sent=await w.ratioTest.save('3:2','large');
  ok('★ 보내는 곳은 여전히 /api/institution 이다(새 엔드포인트를 만들지 않았다)',
    sent && sent.path==='/api/institution' && sent.opt.method==='PUT', JSON.stringify(sent&&sent.path));
  ok('★★ 한 번의 본문에 appRatio 와 textSize 가 함께 실린다',
    sent.opt.body.appRatio==='3:2' && sent.opt.body.textSize==='large', JSON.stringify(sent.opt.body));
  ok('기관명도 같은 본문에 있다(기존 저장을 깨지 않았다)', sent.opt.body.name==='가상 기관', JSON.stringify(sent.opt.body));
  ok('★ 저장 직후 관리자 화면이 새 폭으로 맞춰진다',
    capped(d) && Math.abs(Number(wh(w))-0.6667)<0.0005, `${d.body.className} / ${wh(w)}`);

  const off=await w.ratioTest.save('none','normal');
  ok('★ 제한 없음으로 저장하면 그 자리에서 풀린다',
    off.opt.body.appRatio==='none' && !capped(d) && !halfed(d), d.body.className);

  /* ★ 관리자가 고른 값이 **그대로** 실려 나간다 — 어느 값도 다른 값으로 접히지 않는다. */
  for(const v of ['half','5:3','4:3','3:2','none']){
    const put=await w.ratioTest.save(v,'normal');
    ok(`★★ ${v} 저장 본문에 실리는 값이 그대로 ${v} 다`,
      put.opt.body.appRatio===v, JSON.stringify(put.opt.body));
  }
  /* ★★ 2026-09-18 — **여기도 뒤집혔다.** 어제는 "화면을 어떻게 다루든 PUT 본문에 half 가
     나가지 않는다" 가 안전망이었다(서버가 모르는 값이라 400 이 났으므로).
     이제는 반대로 **나가야 한다** — 서버 APP_RATIOS 에 있고, 그것이 기본값이다. */
  const sneak=await w.ratioTest.save('half','normal');
  ok('★★ 「화면 절반」을 고르면 저장 본문에 "half" 가 실려 나간다(이제 서버가 받는다)',
    sneak && sneak.opt.body.appRatio==='half', JSON.stringify(sneak&&sneak.opt.body));
  ok('★ 저장 직후 화면도 절반 폭으로 선다', halfed(d) && !capped(d), d.body.className);

  /* ★★ 2026-09-17 도입 · 2026-09-18 **그대로 유지** — 칸이 어떤 이유로든 비면 appRatio 키를
     아예 빼고 보낸다. renderInstPanel 이 이제 기본값을 골라 두므로 평소에는 칸이 비지 않지만,
     이 안전망은 남긴다: 값이 비었을 때 서버가 그 칸을 **건드리지 않고 기존 값을 보존**하는 것이
     언제나 옳기 때문이다("" 를 그대로 보내면 서버가 기본값으로 접어 저장해 버린다). */
  const blank=await w.ratioTest.save('','normal');
  ok('★★ 칸이 비어 있으면 저장 본문에 appRatio 키가 아예 없다(서버 값이 보존된다)',
    blank && !('appRatio' in blank.opt.body), JSON.stringify(blank&&blank.opt.body));
  ok('기관명·글씨크기는 그대로 실린다(빈 비율 때문에 저장이 반쪽 나지 않는다)',
    blank && blank.opt.body.name==='가상 기관' && blank.opt.body.textSize==='normal',
    JSON.stringify(blank&&blank.opt.body));
}

// ── 7. 셸 캐시 ─────────────────────────────────────────────────────────────
section('7. 담당자가 보는 것이 바뀌었으므로 셸 캐시를 올렸다');
{
  const sw=fs.readFileSync(new URL('../deploy/sw.js',import.meta.url),'utf8');
  const m=sw.match(/const SHELL_CACHE = "tc-shell-v(\d+)"/);
  ok('★ SHELL_CACHE 가 v25 이상이다 — 옛 셸에는 「화면 절반」 옵션이 아예 없다',
    !!m && Number(m[1])>=25, m?m[0]:'상수를 찾지 못했다');
}

// ── 8. ★★ 서버 기본값과 화면 기본값이 **같다** ─────────────────────────────
section('8. ★★ 서버·컨트롤 DB·화면의 기본값이 셋 다 half 다 — 어긋나면 그것이 회귀다');
{
  /* ★★ 2026-09-18 — **이 절은 통째로 다시 썼다.**
     2026-09-17 판의 8절은 "서버 기본값('5:3')과 화면 기본값('half')이 **일부러** 어긋나 있다"
     를 통과로 기록하는 표식이었다. 그 문장은 이제 **거짓이다.** 어긋나 있는 동안 벌어진 일이
     바로 이 판을 만든 이유이기 때문이다 — 서버가 값을 내려보내는 순간 프런트 기본값은
     밀려나고, 'half' 는 **어느 기관에도 걸리지 않았다**(라이브 실측 /sample → "4:3" · /demo → "none").
     그래서 이제 이 절이 지키는 것은 정반대다: **세 곳의 기본값이 같아야 한다.**
       · worker/src/control.js   APP_RATIO.fallback
       · sql/schema-control.sql  app_ratio 의 DEFAULT (그리고 CHECK 목록)
       · deploy/index.html       APP_RATIO_DEFAULT
     어느 한 곳만 고치면 여기서 걸려 넘어진다. 그것이 이 절의 유일한 일이다. */
  const serverFallback=(CONTROL_SRC.match(/fallback:\s*"([^"]+)",\s*\n\s*say:\s*"화면 비율"/)||[])[1];
  ok('★★ 서버 기본값을 읽어 왔다', !!serverFallback, String(serverFallback));
  ok('★★ 서버 기본값이 half 다', serverFallback==='half', `서버 ${serverFallback}`);

  const {w}=boot();
  ok('★★ 화면 기본값도 half 다', w.ratioTest.dflt()==='half', String(w.ratioTest.dflt()));
  ok('★★★ 두 기본값이 **같다** — 서버가 값을 내려보내도 화면이 밀려나지 않는다',
    serverFallback===w.ratioTest.dflt(), `서버 ${serverFallback} / 화면 ${w.ratioTest.dflt()}`);

  /* ★ 컨트롤 DB 정본까지 셋째 자리로 묶는다. 서버·화면만 맞춰 두고 DB DEFAULT 를 잊으면,
     새로 여는 기관의 행이 옛 값으로 태어나 같은 어긋남이 되살아난다. */
  const SCHEMA_SRC=fs.readFileSync(new URL('../backend-base/sql/schema-control.sql',import.meta.url),'utf8');
  ok('★★ 컨트롤 DB 정본의 DEFAULT 도 half 다',
    /app_ratio\s+TEXT\s+NOT NULL DEFAULT 'half'/.test(SCHEMA_SRC), '정본에서 DEFAULT \'half\' 를 찾지 못했다');
  ok('★★ 그 CHECK 목록이 다섯 값이고 half 가 들어 있다',
    /CHECK \(app_ratio IN \('half','5:3','4:3','3:2','none'\)\)/.test(SCHEMA_SRC), 'CHECK 목록이 다르다');

  /* ★★ 이행 파일 — 이 값을 원격 컨트롤 DB 에 실제로 옮기는 것은 SQL 한 벌이다.
     파일이 없으면 위 세 줄이 전부 초록이어도 **운영 DB 는 그대로**다. */
  const MIG=fs.readFileSync(new URL('../backend-base/sql/migrate-control-app-ratio-half.sql',import.meta.url),'utf8');
  ok('★★ 이행 SQL(migrate-control-app-ratio-half.sql)이 있다', MIG.length>500);
  ok('★★ 그 파일이 배포 순서를 적어 둔다 — 이행 → 워커 → 프런트',
    /이 이행 SQL 먼저/.test(MIG) && /그 다음 워커 배포/.test(MIG) && /마지막에 프런트/.test(MIG));
  ok('★★ 프런트를 먼저 내보내면 400 이 난다는 경고도 있다',
    /400/.test(MIG) && /프런트를 먼저/.test(MIG));
}

console.log(`\n══ 결과: ${pass} 통과 · ${fail} 실패 ══\n`);
process.exit(fail?1:0);
