// 종단 시나리오 전부(시나리오마다 새 Worker·기관·PC 원본). 오래 걸려 기본 node --test test/*.test.mjs 에서는 빠지고
// npm run test:e2e 로 돈다. 핵심(3d·4e·8)은 test/pc-e2e.test.mjs 가 기본 실행에서도 돌린다.
import test from 'node:test';
import { S, closeAll } from './scenarios.mjs';

for (const k of Object.keys(S)) {
  test(`종단 시나리오 ${k}`, { timeout: 180e3 }, async () => {
    let c = null;
    try { c = await S[k](); } finally { await c?.close?.().catch(() => {}); await closeAll(); }
  });
}
