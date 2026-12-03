// R4(2026-10-14) — 창 없는 실행의 로그는 프로그램이 직접 쓰고 크기 상한을 지킨다(오래 켜 둬도 끝없이 커지지 않는다).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRotatingWriter, logFileFromArgv, defaultLogFile, LOG_MAX_BYTES } from '../src/bootlog.mjs';

const INDEX = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const run = args => new Promise(resolve => { const p = spawn(process.execPath, [INDEX, ...args]); let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.on('close', code => resolve({ code, out, err })); });

test('상한을 넘기 직전에 .1 로 돌린다(옛 .1 은 지움) — 두 파일 합이 상한 2배를 넘지 않는다', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-bootlog-'));
  try {
    const f = path.join(dir, 'logs', 'a.log');
    const w = createRotatingWriter(f, { maxBytes: 1000 });
    for (let i = 0; i < 100; i++) w(`줄 ${i} ${'x'.repeat(80)}\n`);
    const a = (await stat(f)).size, b = (await stat(f + '.1')).size;
    assert.ok(a <= 1000 && b <= 1000, `${a}, ${b}`);
    assert.match(await readFile(f, 'utf8'), /줄 99 /, '마지막 줄은 지금 파일에');
    /* 이미 큰 파일로 시작해도 첫 줄에서 돌린다(재시작 뒤에도 상한 유지) */
    await writeFile(f, 'y'.repeat(5000));
    createRotatingWriter(f, { maxBytes: 1000 })('새 줄\n');
    assert.equal((await stat(f + '.1')).size, 5000); assert.equal(await readFile(f, 'utf8'), '새 줄\n');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('인자: --log-file <경로> · --background(실행 파일 옆 logs) · 없으면 null · 기본 상한 5MB', () => {
  assert.equal(logFileFromArgv(['node', 'x', '--log-file', '/tmp/q.log']), path.resolve('/tmp/q.log'));
  assert.equal(logFileFromArgv(['node', 'x', '--background']), defaultLogFile());
  assert.equal(defaultLogFile({ execPath: path.join('C:', 'tc', '오늘의연결-동기화.exe'), packaged: true }), path.join('C:', 'tc', 'logs', '오늘의연결.log'));
  assert.equal(logFileFromArgv(['node', 'x', '--once']), null);
  assert.equal(LOG_MAX_BYTES, 5 * 1024 * 1024);
});

test('실행 파일 경로: --log-file 이면 콘솔 출력이 파일로만 간다(index.mjs 첫 import)', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-bootlog-run-'));
  try {
    const f = path.join(dir, 'logs', '오늘의연결.log');
    const r = await run(['--runtime-version', '--log-file', f]);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, '', '콘솔에는 아무것도 안 나간다');
    const text = await readFile(f, 'utf8');
    assert.match(text, /── 시작 \(pid \d+\) ──/); assert.match(text, /"node":/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
