// 시나리오 골든(rust/golden/data/sync/{once,resident}/*, local-first/session.json) 재생성.
// JS 구현을 실제로 띄워 적합성 시험을 '쓰기 모드'로 돌린다(시각·난수·임시경로·포트는 자리표시자로 정규화).
// w15-rust 에서: node rust/golden/gen/scenarios.mjs
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const r = spawnSync(process.execPath, ['--test', '--test-timeout=120000', 'rust/conformance/sync.test.mjs', 'rust/conformance/local-first.test.mjs'],
  { cwd: ROOT, stdio: 'inherit', env: { ...process.env, TC_IMPL: 'js', TC_GOLDEN_WRITE: '1' } });
process.exit(r.status ?? 1);
