// 암호화 백업·복원 — local-first/service.mjs(writeBackup·scheduleBackup) 와 restore.mjs 를 옮겨 왔다.
//  - 변경 2초 뒤 디바운스, 한 번에 하나만 실행(겹치면 같은 Promise).
//  - 스냅숏(node:sqlite backup) → AES-256-GCM(.tcbackup, v:2, AAD 'tc-backup-v2:<기관>') → backups 표에 기록.
//    backups.ack_seq = 스냅숏이 담은 inbox last_seq. markAcked(upTo) 는 이 값이 upTo 이상인 백업이 있어야 통과한다.
//  - 복원은 새 파일에만(wx). 기존 원본 DB 를 덮지 않는다.
//  - 백업 키: local-first 와 같이 설정 파일(JSON) 평문 보관. [위험] 설정 파일이 새면 백업도 열린다 — 보고서에 표기.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { backup as sqliteBackup, DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { SCHEMA_VERSION } from './schema.mjs';
import { StoreError } from './database.mjs';

export const BACKUP_FORMAT = 2;
const aad = institution => Buffer.from(`tc-backup-v${BACKUP_FORMAT}:${institution}`);
export const randomKey = () => randomBytes(32).toString('base64');
const keyBytes = backupKey => {
  const k = Buffer.from(String(backupKey || ''), 'base64');
  if (k.length !== 32) throw new StoreError('invalid', '백업 키(32바이트 base64)를 확인해 주세요.');
  return k;
};
/** 원자적 저장(local-first save): 임시 파일에 쓰고 rename. */
export async function saveJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try { await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
/** 설정 파일에서 backupKey 를 읽고, 없으면 만들어 저장한다(평문 — local-first 방식 그대로). */
export async function loadOrCreateBackupKey(configFile) {
  let config = {};
  // 메모장 저장 파일의 UTF-8 BOM 을 걷는다(BOM 째 JSON.parse 하면 'invalid' 로 막힌다). 새 키를 쓸 땐 BOM 없이 저장된다.
  try { config = JSON.parse((await fs.readFile(configFile, 'utf8')).replace(/^\uFEFF/, '')); } catch (e) { if (e.code !== 'ENOENT') throw new StoreError('invalid', '설정 파일을 확인해 주세요.', { configFile }); }
  if (typeof config.backupKey === 'string' && Buffer.from(config.backupKey, 'base64').length === 32) return config.backupKey;
  // ★ 키가 **있는데** 모양이 틀리면 새 키로 바꾸지 않는다 — 바꾸면 그 키로 만든 옛 백업(.tcbackup)을 영영 못 연다(2026-10-14 검수).
  //   손으로 고치다 잘린 경우가 대부분이다 — 사람이 원래 값을 되살리게 멈춘다. 비어 있거나 없을 때만 새로 만든다.
  if (config.backupKey !== undefined && config.backupKey !== null && config.backupKey !== '') {
    throw new StoreError('invalid', '설정 파일의 backupKey 모양이 틀립니다(32바이트 base64 여야 합니다). 새 키로 바꾸면 옛 백업을 열 수 없으므로 멈췄습니다 — 원래 값을 되살려 주세요.', { configFile });
  }
  const backupKey = randomKey();
  await saveJson(configFile, { ...config, backupKey });
  return backupKey;
}

/** 스냅숏 한 번: 반환 {at, path, ackSeq, dbHash}. backups 표에도 기록한다. */
export async function writeBackup(store, { backupDirectory, backupKey, now = () => new Date() } = {}) {
  if (!store?.isOpen) throw new StoreError('invalid', '원본 DB 가 열려 있지 않습니다.');
  if (!backupDirectory || !path.isAbsolute(backupDirectory)) throw new StoreError('invalid', '백업 폴더를 먼저 지정해 주세요(전체 경로).');
  if (store.file !== ':memory:' && path.resolve(path.dirname(store.file)) === path.resolve(backupDirectory)) throw new StoreError('invalid', '백업 폴더는 운영 DB 와 다른 폴더여야 합니다.');
  const key = keyBytes(backupKey);
  const ackSeq = store.inboxCursor().last_seq; // 스냅숏 직전 값 — 스냅숏은 이 seq 이상을 담는다(보수적)
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), `tc-pc-backup-${process.pid}-`));
  try {
    const file = path.join(scratch, 'snapshot.sqlite');
    // [방어적] Node 26.5(macOS) 에서 node:sqlite backup() 의 Promise 가 다음 타이머 단계까지 완료되지 않는 현상을 재현했다
    // (대기 타이머가 400ms 짜리뿐이면 400ms 뒤 완료). 1ms 간격 타이머를 켜 두면 즉시 끝난다. 해가 없으므로 유지한다.
    const kick = setInterval(() => {}, 1);
    try { await sqliteBackup(store.db, file); } finally { clearInterval(kick); }
    await fs.chmod(file, 0o600).catch(() => {});
    const bytes = await fs.readFile(file);
    const dbHash = createHash('sha256').update(bytes).digest('hex');
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(store.institution));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const at = now().toISOString();
    await fs.mkdir(backupDirectory, { recursive: true });
    const target = path.join(backupDirectory, `${store.institution}-${at.replace(/[:.]/g, '-')}.tcbackup`);
    await saveJson(target, { v: BACKUP_FORMAT, schema: SCHEMA_VERSION, institution: store.institution, at, ackSeq, dbHash, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') });
    return store._recordBackup({ at, path: target, ackSeq, dbHash });
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}

/**
 * 디바운스 백업 관리자. schedule() 은 2초 뒤 한 번, backupNow() 는 즉시(진행 중이면 그 Promise).
 * state: { at, error, running }.
 */
export function createBackupManager(store, { backupDirectory, backupKey, debounceMs = 2000, onError = null, now } = {}) {
  let timer = null, task = null, closed = false;
  const state = { at: store.latestBackup()?.at || null, error: null, running: false };
  const backupNow = () => {
    if (task) return task;
    if (closed) return Promise.reject(new StoreError('closed', '백업 관리자가 닫혔습니다.'));
    state.running = true;
    task = writeBackup(store, { backupDirectory, backupKey, now })
      .then(r => { state.at = r.at; state.error = null; return r; })
      .catch(e => { state.error = e?.code === 'invalid' ? e.message : '백업 폴더의 연결·권한을 확인해 주세요.'; onError?.(e); throw e; })
      .finally(() => { task = null; state.running = false; });
    return task;
  };
  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; backupNow().catch(() => {}); }, debounceMs);
    timer.unref?.();
  };
  /** 예약된 백업이 있으면 지금 실행하고 기다린다(ack 직전·종료 직전용). */
  const flush = async () => { if (timer) { clearTimeout(timer); timer = null; return backupNow(); } return task || null; };
  const close = async () => { closed = true; clearTimeout(timer); timer = null; if (task) await task.catch(() => {}); };
  return { schedule, backupNow, flush, close, state, get pending() { return !!timer; } };
}

/**
 * 복원: 새 파일에만 쓴다(destination 이 있으면 'exists'). 무결성·외래키·기관·스키마 판을 확인하고 틀리면 파일을 지운다.
 * @returns {{destination, lastSeq, ackedSeq, lastAckSeq, backupAt, dbHash}}
 */
export async function restoreBackup(snapshotFile, { institution, backupKey }, destination) {
  let archive;
  try { archive = JSON.parse(await fs.readFile(snapshotFile, 'utf8')); } catch { throw new StoreError('invalid', '백업 파일을 읽지 못했습니다.', { snapshotFile }); }
  if (archive?.v !== BACKUP_FORMAT || archive.institution !== institution) throw new StoreError('institution_mismatch', '백업 기관 또는 판이 다릅니다.', { v: archive?.v, institution: archive?.institution });
  if (!destination || !path.isAbsolute(destination)) throw new StoreError('invalid', '복원 위치는 전체 경로여야 합니다.');
  let plaintext;
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBytes(backupKey), Buffer.from(archive.iv, 'base64'));
    decipher.setAAD(aad(institution));
    decipher.setAuthTag(Buffer.from(archive.tag, 'base64'));
    plaintext = Buffer.concat([decipher.update(Buffer.from(archive.ciphertext, 'base64')), decipher.final()]);
  } catch { throw new StoreError('decrypt_failed', '백업을 열지 못했습니다. 백업 키를 확인해 주세요.'); }
  const dbHash = createHash('sha256').update(plaintext).digest('hex');
  if (archive.dbHash && archive.dbHash !== dbHash) throw new StoreError('corrupt', '백업 내용 해시가 다릅니다.');
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  try { await fs.writeFile(destination, plaintext, { flag: 'wx', mode: 0o600 }); }
  catch (e) { if (e.code === 'EEXIST') throw new StoreError('exists', '복원 위치에 이미 파일이 있습니다. 기존 원본을 덮지 않습니다.', { destination }); throw e; }
  let db;
  try {
    db = new DatabaseSync(destination, { readOnly: true });
    const q = sql => db.prepare(sql);
    if (q('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new StoreError('corrupt', '복원한 DB 무결성 검사 실패');
    if (q('PRAGMA foreign_key_check').all().length) throw new StoreError('corrupt', '복원한 DB 외래키 검사 실패');
    if (q('PRAGMA user_version').get().user_version !== SCHEMA_VERSION) throw new StoreError('schema_mismatch', '복원한 DB 의 스키마 판이 다릅니다.');
    if (q("SELECT value FROM meta WHERE key='institution'").get()?.value !== institution) throw new StoreError('institution_mismatch', '복원한 DB 의 기관이 다릅니다.');
    const cursor = q('SELECT last_seq, acked_seq FROM inbox_cursor WHERE id=1').get();
    const lastAck = q("SELECT value FROM meta WHERE key='last_ack_seq'").get()?.value ?? null;
    return { destination, lastSeq: cursor?.last_seq ?? 0, ackedSeq: cursor?.acked_seq ?? 0, lastAckSeq: lastAck == null ? null : Number(lastAck), backupAt: archive.at, dbHash };
  } catch (e) { db?.close(); db = null; await fs.rm(destination, { force: true }); throw e; }
  finally { db?.close(); }
}
