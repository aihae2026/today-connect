// 백업 복원 CLI 적합성 (rust/spec/pc.md §11·§12) — 골든 표본 .tcbackup(가짜 DB)을 구현이 연다.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { IMPL, SKIP, AGENT, GOLDEN, readGolden } from './pc-lib.mjs';

async function run(t, args) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pc-restore-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cmd = IMPL === 'js' ? process.execPath : process.env.TC_BIN_SYNC;
  const pre = IMPL === 'js' ? [path.join(AGENT, 'src/index.mjs')] : [];
  const exec = a => new Promise(res => { const c = spawn(cmd, [...pre, ...a], { cwd: root, env: { ...process.env, HOME: root, USERPROFILE: root, TC_CONFIG: '' } }); let o = '', e = ''; c.stdout.on('data', d => o += d); c.stderr.on('data', d => e += d); c.on('exit', code => res({ code, o, e })); });
  return { root, exec };
}
async function setup(t, cfgPatch = {}) {
  const r = await run(t);
  const bk = path.join(r.root, '백업'); await fs.mkdir(bk);
  const snap = path.join(bk, 'inst-a-2026-10-01T00-00-00-000Z.tcbackup');
  await fs.copyFile(path.join(GOLDEN, 'pc/backup/sample.tcbackup'), snap);
  const conf = { ...(await readGolden('pc/backup/sample-config.json')), db: path.join(r.root, '원본', 'inst-a.sqlite'), backupDirectory: bk, ...cfgPatch };
  const file = path.join(r.root, 'config.json'); await fs.writeFile(file, JSON.stringify(conf));
  return { ...r, snap, file, to: path.join(r.root, '복원', 'inst-a-복원.sqlite') };
}

test('복원 — 골든 표본을 새 파일로 열고 커서·백업 시각을 JSON 으로', { skip: SKIP }, async t => {
  const s = await setup(t);
  const r = await s.exec(['--restore-backup', s.snap, '--to', s.to, '--config', s.file]);
  assert.equal(r.code, 0, r.o + r.e);
  const j = JSON.parse(r.o);
  const exp = (await readGolden('pc/backup/sample-expected.json')).restore;
  assert.equal(j.ok, true); assert.equal(j.restoredTo, s.to);
  assert.equal(j.backupAt, exp.backupAt); assert.equal(j.lastSeq, exp.lastSeq); assert.equal(j.ackedSeq, exp.ackedSeq); assert.equal(j.lastAckSeq, exp.lastAckSeq);
  assert.equal(j.used, false); assert.equal(j.comparedWith.status, 'missing');
  assert.ok(existsSync(s.to));
  // --to 가 이미 있으면 덮지 않는다(exists, 1)
  const again = await s.exec(['--restore-backup', s.snap, '--to', s.to, '--config', s.file]);
  assert.equal(again.code, 1); assert.equal(JSON.parse(again.o).error.code, 'exists');
});

test('복원 — 키가 다르면 decrypt_failed(1), 키 모양이 틀리면 인자 오류(2), --to 없으면 2', { skip: SKIP }, async t => {
  const s = await setup(t, { backupKey: Buffer.alloc(32, 9).toString('base64') });
  const r = await s.exec(['--restore-backup', s.snap, '--to', s.to, '--config', s.file]);
  assert.equal(r.code, 1, r.o + r.e); assert.equal(JSON.parse(r.o).error.code, 'decrypt_failed');
  assert.equal(existsSync(s.to), false);
  const s2 = await setup(t, { backupKey: 'short' });
  const r2 = await s2.exec(['--restore-backup', s2.snap, '--to', s2.to, '--config', s2.file]);
  assert.equal(r2.code, 2); assert.match(r2.e, /\[복원\] 오류: 설정 파일의 backupKey 가 없거나 모양이 틀립니다/);
  const r3 = await s2.exec(['--restore-backup', s2.snap, '--config', s2.file]);
  assert.equal(r3.code, 2);
});

test('복원 --use — 설정 db 를 복원 파일로 바꾸고 다른 키는 보존', { skip: SKIP }, async t => {
  const s = await setup(t, { extraKey: '보존' });
  const r = await s.exec(['--restore-backup', s.snap, '--to', s.to, '--config', s.file, '--use']);
  assert.equal(r.code, 0, r.o + r.e);
  const j = JSON.parse(r.o); assert.equal(j.used, true);
  const cfg = JSON.parse(await fs.readFile(s.file, 'utf8'));
  assert.equal(cfg.db, s.to); assert.equal(cfg.extraKey, '보존');
});
