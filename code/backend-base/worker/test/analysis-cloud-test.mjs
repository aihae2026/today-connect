// Explicit hosted smoke test: synthetic metrics only. Never runs in npm test.
import assert from 'node:assert/strict';
import {getPlatformProxy} from 'wrangler';
import isolated from '../../analysis-worker/src/index.js';
import {combineDays} from '../src/analysis-days.js';

if(!process.argv.includes('--free-plan-confirmed')) {
  console.error('Cloudflare 대시보드에서 Workers Free 플랜을 확인한 후 --free-plan-confirmed 로 실행하세요. 유료 플랜에서는 무료량 초과 과금이 가능합니다.');
  process.exit(2);
}
const days=combineDays(['결석','결석','결석'].map((status,i)=>({date:`2026-09-0${i+1}`,status})));
const input={institutionName:'가상 시험기관',asOf:'2026-09-03',periodDays:56,items:[{memberNo:'TEST001',metrics:{
  present:0,absent:3,excused:0,unknown:0,previousPresent:0,previousAbsent:0,
  consecutive:3,absentClasses:0,lastAbsence:'2026-09-03',lastContact:null,lastContactBy:null,
  days:{confirmed:true,all:days,recent:days,previous:combineDays([])},
}}]};
let proxy;
try {
  proxy=await getPlatformProxy({configPath:new URL('../../analysis-worker/wrangler.toml',import.meta.url).pathname,persist:false,remoteBindings:true,envFiles:[]});
  const response=await isolated.fetch(new Request('https://internal/analyze',{method:'POST',body:JSON.stringify(input)}),{ENABLE_AI:'true',AI:proxy.env.AI});
  const result=await response.json();
  assert.equal(response.status,200);
  assert.equal(result.mode,'ai','실제 AI 응답 검증 실패 또는 한도·연결 오류: 규칙 대체를 연결 성공으로 처리하지 않습니다.');
  assert.equal(result.orders.length,1);
  console.log('PASS: Cloudflare hosted AI → closed output validation. Synthetic input, one call, no production DB or deployment.');
} finally {await proxy?.dispose();}
