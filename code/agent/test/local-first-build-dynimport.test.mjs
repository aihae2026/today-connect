// 로컬 우선(local-first) 실행 파일 빌드 — pkg 실행 파일에서 실패하는 import() 를 묶음에 남기지 않는다.
// 배경: pkg 바이트코드로 실린 코드에서는 import() 가 "A dynamic import callback was not specified." 로 실패한다
// (2026-11-25 맥 실측: 수정 전 묶음을 바이트코드로 싸면 [백업 만들기]가 400, 수정 후 200). build.mjs(PC 설치본)와 같은 처리.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const leftImports = code => code.split('\n').filter(line => /(?:^|[^\w$.'"`])import\(\s*["'`]/.test(line) && !/^\s*(?:\/\/|\*|\/\*)/.test(line) && !/@type|@param|@returns/.test(line));

test('build-local-first.mjs: esbuild dynamic-import 끔 + 묶음에 import() 남으면 빌드 중단', async () => {
  const src = await readFile(path.join(root, 'scripts/build-local-first.mjs'), 'utf8');
  assert.match(src, /supported: \{ 'dynamic-import': false \}/, 'esbuild 설정');
  assert.ok(src.includes('묶음에 import() 가 남았습니다'), '빌드 후 검사');
});

test('service.mjs 묶음: 설정이 있으면 import() 가 하나도 남지 않고, 없으면 import("node:crypto") 가 남는다', async () => {
  const opts = { entryPoints: [path.join(root, 'src/local-first/service.mjs')], bundle: true, platform: 'node', target: 'node22', format: 'cjs', write: false, logLevel: 'silent', define: { 'import.meta.url': '__bundle_url' } };
  // 전제: 원본에 백업용 import('node:crypto') 가 있다(바뀌면 이 시험·빌드 설정을 다시 볼 것).
  const without = (await esbuild.build(opts)).outputFiles[0].text;
  assert.ok(leftImports(without).some(l => l.includes('node:crypto')), '설정 없이는 import() 가 남는다');
  const withSetting = (await esbuild.build({ ...opts, supported: { 'dynamic-import': false } })).outputFiles[0].text;
  assert.deepEqual(leftImports(withSetting), []);
  assert.match(withSetting, /require\("node:crypto"\)/);
});
