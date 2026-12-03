// 백업 복원 CLI(G4) — 실행 파일 경로(src/index.mjs --restore-backup)로 부른다. 새 파일로만·프로그램 꺼져 있을 때만·설정의 키로.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore, writeBackup, randomKey } from '../src/pc/store/index.mjs';

const INDEX = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
const run = args => new Promise(resolve => { const p = spawn(process.execPath, [INDEX, ...args]); let out = '', err = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.on('close', code => resolve({ code, out, err, json: (() => { try { return JSON.parse(out); } catch { return null; } })() })); });

test('--restore-backup: 새 파일로 복원·검사 · --use 면 설정 db 교체(다른 키 보존) · 덮어쓰기/현재 원본/실행 중/틀린 키는 거절 · 출력에 키·실명 없음', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-pc-restore-'));
  try {
    const db = path.join(dir, '원본', 'yh.sqlite'), backupDirectory = path.join(dir, '백업'), backupKey = randomKey();
    const s = openStore(db, 'yh');
    s.upsertClass({ id: 'c1', name: '수업A' }, { source: 'bootstrap' });
    s.upsertMember({ memberNo: 'M001', name: 'RESTORE_NAME_MARK' }, { source: 'bootstrap' });
    const snap = await writeBackup(s, { backupDirectory, backupKey }); s.close();
    const cfg = path.join(dir, 'config.json');
    await writeFile(cfg, '﻿' + JSON.stringify({ mode: 'pc', institution: 'yh', db, backupKey, syncKey: 'tcsync_keep', port: 8788 }));
    const to = path.join(dir, '원본', 'yh-복원.sqlite');

    let r = await run(['--restore-backup', snap.path, '--to', db, '--config', cfg]);
    assert.equal(r.code, 2); assert.match(r.err, /지금 원본 DB 와 같습니다/);
    await writeFile(`${db}.lock`, JSON.stringify({ pid: process.pid }));
    r = await run(['--restore-backup', snap.path, '--to', to, '--config', cfg]);
    assert.equal(r.code, 2); assert.match(r.err, /실행 중/); await rm(`${db}.lock`);
    await assert.rejects(stat(to), /ENOENT/, '거절 때는 아무 파일도 만들지 않는다');

    r = await run(['--restore-backup', snap.path, '--to', to, '--config', cfg, '--use']);
    assert.equal(r.code, 0, r.err + r.out); assert.equal(r.json.ok, true); assert.equal(r.json.used, true);
    assert.ok(!r.out.includes(backupKey) && !r.out.includes('RESTORE_NAME_MARK') && !r.err.includes(backupKey), '출력에 키·실명 없음');
    const c = JSON.parse(await readFile(cfg, 'utf8'));
    assert.equal(c.db, to); assert.equal(c.syncKey, 'tcsync_keep'); assert.equal(c.backupKey, backupKey); assert.notEqual((await readFile(cfg))[0], 0xef, 'BOM 없이 저장');
    const s2 = openStore(to, 'yh'); try { assert.equal(s2.getMember('M001').name, 'RESTORE_NAME_MARK'); assert.equal(s2.integrity().integrity, 'ok'); } finally { s2.close(); }

    r = await run(['--restore-backup', snap.path, '--to', to, '--config', cfg]);
    assert.equal(r.code, 2, '--use 뒤에는 복원 파일이 지금 원본 — 같은 경로로 다시 복원 거절');
    const other = path.join(dir, '다른.sqlite'); await writeFile(other, 'x');
    r = await run(['--restore-backup', snap.path, '--to', other, '--config', cfg]);
    assert.equal(r.code, 1); assert.equal(r.json.error.code, 'exists', '이미 있는 파일은 덮지 않는다'); assert.equal(await readFile(other, 'utf8'), 'x');
    await writeFile(cfg, JSON.stringify({ ...c, backupKey: 'short' }));
    r = await run(['--restore-backup', snap.path, '--to', path.join(dir, 'x.sqlite'), '--config', cfg]);
    assert.equal(r.code, 2); assert.match(r.err, /backupKey/);
    await writeFile(cfg, JSON.stringify({ ...c, backupKey: randomKey() }));
    r = await run(['--restore-backup', snap.path, '--to', path.join(dir, 'y.sqlite'), '--config', cfg]);
    assert.equal(r.code, 1); assert.equal(r.json.error.code, 'decrypt_failed');
    await assert.rejects(stat(path.join(dir, 'y.sqlite')), /ENOENT/, '복호 실패면 파일을 남기지 않는다');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('--restore-backup D1: 지금 원본보다 뒤처진 백업은 거절(종료 4·건수·더 새 백업 제안) · --accept-loss 면 사실대로 경고하고 진행', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-pc-restore-d1-'));
  try {
    const db = path.join(dir, '원본', 'yh.sqlite'), backupDirectory = path.join(dir, '백업'), backupKey = randomKey();
    const s = openStore(db, 'yh');
    s.upsertClass({ id: 'c1', name: '수업A' }, { source: 'bootstrap' });
    s.upsertMember({ memberNo: 'M001', name: '가상' }, { source: 'bootstrap' });
    /* ★ 2026-10-29 — 백업 시각을 '2026-10-14' 로 박아 두었더니 실행일이 서버 보관 기한(14일)을 넘기자 안내가 '다시 받지 못할 수 있습니다' 로
       바뀌어 실패했다. 복원 CLI 는 실제 시계로 백업 나이를 재므로, 시험의 백업 시각도 실행 시점 기준 상대값(2시간·1시간 전)으로 만든다. */
    const T0 = Date.now();
    const old = await writeBackup(s, { backupDirectory, backupKey, now: () => new Date(T0 - 2 * 3600e3) });
    s.upsertMember({ memberNo: 'M002', name: '가상둘' }, { source: 'pc' });
    s.close();
    const cfg = path.join(dir, 'config.json');
    await writeFile(cfg, JSON.stringify({ mode: 'pc', institution: 'yh', db, backupKey, backupDirectory }));
    let r = await run(['--restore-backup', old.path, '--to', path.join(dir, 'a.sqlite'), '--config', cfg, '--use']);
    assert.equal(r.code, 4, r.out + r.err); assert.equal(r.json.error.code, 'backup_behind'); assert.equal(r.json.loss.byKind['회원'], 1);
    assert.equal(r.json.loss.other, 1); assert.equal(r.json.loss.webGoneTotal, 0); assert.equal(r.json.loss.pcChanges, 0);
    assert.match(r.json.error.message, /다시 받습니다/); assert.doesNotMatch(r.json.error.message, /다시 받을 수 없습니다/, 'R1 — 지워지지 않는 웹 변경을 "다시 못 받는다" 로 과대 표기하지 않는다');
    assert.equal(r.json.suggestion, null, '더 새 백업이 없으면 제안 없음');
    await assert.rejects(stat(path.join(dir, 'a.sqlite')), /ENOENT/); assert.equal(JSON.parse(await readFile(cfg, 'utf8')).db, db);
    const s2 = openStore(db, 'yh'); const fresh = await writeBackup(s2, { backupDirectory, backupKey, now: () => new Date(T0 - 3600e3) }); s2.close();
    r = await run(['--restore-backup', old.path, '--to', path.join(dir, 'b.sqlite'), '--config', cfg]);
    assert.equal(r.code, 4); assert.equal(r.json.suggestion.file, fresh.path, '폴더의 더 새 백업을 제안');
    /* R2 — 충돌 기록·삭제 대기(PC 화면에서 처리할 일)도 손실로 센다 */
    { const s4 = openStore(db, 'yh'); s4.db.exec("INSERT INTO conflicts (key, field, pc_value, web_value, at) VALUES ('c1|M001|2026-10-14','status','출석','결석','2026-10-14T03:00:00Z'); INSERT INTO pending_deletes (key, kind, from_seq, seen_at) VALUES ('c1','class',5,'2026-10-14T03:00:00Z')"); s4.close(); }
    r = await run(['--restore-backup', fresh.path, '--to', path.join(dir, 'c0.sqlite'), '--config', cfg]);
    assert.equal(r.code, 4, r.out); assert.equal(r.json.loss.byKind['충돌 기록'], 1); assert.equal(r.json.loss.byKind['삭제 대기'], 1); assert.equal(r.json.loss.pcLocal, 2);
    assert.match(r.json.error.message, /충돌 기록·삭제 대기\) 2줄/);
    { const s5 = openStore(db, 'yh'); s5.db.exec("DELETE FROM conflicts; DELETE FROM pending_deletes"); s5.close(); }
    /* 백업 뒤 동기화 표식만 바뀐 줄(올린 뒤 server_rev·dirty 갱신)은 손실이 아니다 — 최신 백업이 거절되면 안 된다 */
    { const s3 = openStore(db, 'yh'); s3.db.exec("UPDATE members SET server_rev = 77, dirty = 0, local_rev = local_rev + 1"); s3.close(); }
    r = await run(['--restore-backup', fresh.path, '--to', path.join(dir, 'c.sqlite'), '--config', cfg]);
    assert.equal(r.code, 0, r.out); assert.equal(r.json.loss.total, 0); assert.equal(r.json.warning, undefined);
    r = await run(['--restore-backup', old.path, '--to', path.join(dir, 'd.sqlite'), '--config', cfg, '--accept-loss']);
    assert.equal(r.code, 0, r.out); assert.equal(r.json.acceptedLoss, true); assert.match(r.json.warning, /회원 1/); assert.doesNotMatch(r.out, /백업 뒤 서버 사건은 다시 받습니다/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('S1 — 복원 안내의 서버 보관 일수(SERVER_KEEP_DAYS)가 서버 pc-outbox.js KEEP_DAYS 와 같다', async () => {
  const mine = await readFile(new URL('../scripts/restore-pc-backup.mjs', import.meta.url), 'utf8');
  const server = await readFile(new URL('../../backend-base/worker/src/pc-outbox.js', import.meta.url), 'utf8');
  const a = Number((mine.match(/const SERVER_KEEP_DAYS = (\d+);/) || [])[1]), b = Number((server.match(/export const KEEP_DAYS = (\d+);/) || [])[1]);
  assert.ok(a > 0 && b > 0, `값을 찾지 못함: ${a}, ${b}`);
  assert.equal(a, b, '서버 보관 기한이 바뀌면 복원 안내(다시 받습니다/못 받습니다)도 같이 고쳐야 한다');
  /* 즉시 지우는 종류도 같은 근거 — 서버의 IMMEDIATE_KINDS 가 개입·조치뿐인지(복원 안내가 '다시 못 받음' 으로 묶는 표와 맞는지) */
  const kinds = (server.match(/const IMMEDIATE_KINDS = new Set\(\[([^\]]*)\]\)/) || [])[1] || '';
  assert.deepEqual(kinds.match(/"[^"]+"/g).map(x => x.slice(1, -1)).sort(), ['action.record', 'intervention.delete', 'intervention.record']);
  assert.match(server, /String\(kind\)\.startsWith\("action\."\) \? "immediate"/);
  assert.match(mine, /const IMMEDIATE_TABLES = new Set\(\['interventions', 'analysis_actions'\]\);/);
});
