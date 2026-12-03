// sync·local-first 순수 함수 벡터 — rust/golden/data/{sync,local-first}/vectors/*.json
//  JS 모드(TC_IMPL=js): 생성기를 임시 폴더로 다시 돌려 커밋된 벡터와 바이트 비교(생성기·골든이 JS 와 맞는지).
//  바이너리 모드: local-first/* 는 `TC_BIN_LOCAL --vector <파일>`, sync/* 는 TC_BIN_VECTORS=<명령>(예 "<tc-sync> --vector") 이 있으면 각 벡터를 `<명령> <파일이름>` 에 {"fn","input"} 한 줄로 넣고 output 비교(pc.md §17 과 같은 훅).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { GOLDEN } from './lib.mjs';
import { binVector } from './pc-lib.mjs';

const files = ['sync/vectors', 'local-first/vectors'].flatMap(d => fs.readdirSync(path.join(GOLDEN, d)).map(f => `${d}/${f}`));
const GEN = path.resolve(GOLDEN, '../gen/sync-vectors.mjs');

test('JS — 생성기 재실행 결과가 커밋된 벡터와 같다', { skip: process.env.TC_IMPL === 'js' ? false : 'TC_IMPL=js 아님' }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-vec-'));
  try {
    const r = spawnSync(process.execPath, [GEN], { env: { ...process.env, TC_GOLDEN_OUT: out }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const f of files) assert.equal(fs.readFileSync(path.join(out, f), 'utf8'), fs.readFileSync(path.join(GOLDEN, f), 'utf8'), f);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});

for (const f of files) {
  const local = f.startsWith('local-first/');
  const env = local ? 'TC_BIN_LOCAL' : 'TC_BIN_VECTORS';
  test(`바이너리 벡터 — ${f}`, { skip: process.env.TC_IMPL === 'js' ? 'JS 모드는 생성기 재실행으로 검증' : process.env[env] ? false : `${env} 없음` }, () => {
    for (const v of JSON.parse(fs.readFileSync(path.join(GOLDEN, f), 'utf8'))) {
      assert.deepEqual(binVector(path.basename(f), v.fn, v.input, local ? 'local' : 'sync'), v.output, `${f} ${v.name}`);
    }
  });
}
