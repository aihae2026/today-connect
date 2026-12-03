import fs from 'node:fs';import vm from 'node:vm';import assert from 'node:assert/strict';
const source=fs.readFileSync(new URL('../deploy/sw.js',import.meta.url),'utf8');const routes=[];
// ★ 이 stub 에 workbox 전략 5개가 다 있는 이유 — 지금 sw.js 가 두 개만 쓴다고 지우지 말 것.
//   이 검사는 deploy/sw.js 를 통째로 실행(vm)해 등록된 경로를 들여다본다. 그래서 sw.js 최상위에서
//   부르는 전략 클래스가 여기 없으면 "TypeError: ... is not a constructor" 로 죽는다 —
//   제품 코드가 틀려서가 아니라 검사 도구가 그 이름을 몰라서 죽는 것이라, 원인 찾는 데 시간이
//   오래 걸리고 최악의 경우 "테스트가 이상하다" 는 결론으로 간다(2026-09-16 폰트 캐시 작업에서 실측).
//   workbox 7 이 제공하는 전략은 아래 5개가 전부다.
//   출처: https://developer.chrome.com/docs/workbox/reference/workbox-strategies/
//   (같은 모듈의 Strategy 는 직접 쓰는 클래스가 아니라 이 5개의 바탕 클래스다.)
//
// ★ 전략 인스턴스는 생성 옵션을 그대로 .options 에 담는다 — 아래 검사가
//   networkTimeoutSeconds·cacheName 같은 값을 꺼내 보는 통로이므로, 새로 넣는 전략도
//   같은 방식으로 들여다볼 수 있어야 한다. 그래서 다섯 개가 한 바탕 클래스를 공유한다.
class Strategy{constructor(options={}){this.options=options;this.cacheName=options.cacheName;}}
class CacheFirst extends Strategy{}
class CacheOnly extends Strategy{}
class NetworkFirst extends Strategy{}
class NetworkOnly extends Strategy{}
class StaleWhileRevalidate extends Strategy{}
const STRATEGIES={CacheFirst,CacheOnly,NetworkFirst,NetworkOnly,StaleWhileRevalidate};
// ★ stub 에 없는 이름을 부르면 "not a constructor" 대신 사람 말로 실패시킨다.
//   Proxy 로 감싸는 이유: sw.js 는 vm 안에서 `new workbox.strategies.X(...)` 로 이름을 꺼내 쓰므로,
//   그 꺼내는 순간을 가로채는 자리가 여기밖에 없다. 심볼과 Object.prototype 속성은 그대로 통과시켜
//   util.inspect 같은 내부 조회가 이 오류에 걸리지 않게 한다.
const strategies=new Proxy(STRATEGIES,{get(target,prop){
  if(typeof prop==='symbol'||prop in target)return target[prop];
  throw new Error(`stub 에 없는 workbox 전략입니다: workbox.strategies.${String(prop)}\n`+
    `  deploy/sw.js 가 이 전략을 쓰는데 test/front-shell-cache-test.mjs 의 stub 에는 없습니다.\n`+
    `  이름이 맞는지 먼저 확인하십시오(workbox 7 제공: ${Object.keys(target).join(', ')}).\n`+
    `  맞다면 위 stub 에 같은 모양의 클래스를 한 줄 추가하면 됩니다 — 제품 코드 문제가 아닙니다.`);
}});
const context={importScripts(){},self:{skipWaiting(){},addEventListener(){}},workbox:{core:{clientsClaim(){}},routing:{registerRoute(match,strategy){routes.push({match,strategy})},setCatchHandler(){}},strategies},console};
vm.runInNewContext(source,context);
for(const path of ['/sample','/','/index.html']){const route=routes.find(r=>r.match({request:{mode:'navigate'},url:new URL('https://app.example.org'+path)}));assert.ok(route?.strategy instanceof NetworkFirst);assert.equal(route.strategy.options.networkTimeoutSeconds,3);}
for(const path of ['/api/attendance','/download/todaysconnection-sync-installer.zip']){const route=routes.find(r=>r.match({request:{mode:'cors'},url:new URL('https://app.example.org'+path)}));assert.ok(route?.strategy instanceof NetworkOnly);}
console.log('Shell cache passed: online navigation uses latest UI, timeout keeps offline fallback, API and installer remain network-only.');
