#!/usr/bin/env node
// PC 원본 초기 이행 CLI (설계 §4). 드라이런이 기본 — 실제로 쓰려면 --commit.
//
//   node scripts/migrate-to-pc-original.mjs --institution yh --db C:\오늘의연결\원본\yh.sqlite [--commit]
//        --from-server --server https://api.example --approval-code 12345678 --backup-dir D:\오늘의연결-백업 [--config C:\오늘의연결\pc-settings.json]
//        --from-csv C:\오늘의연결\자료 [--out C:\오늘의연결\이관검토]
//        --from-v1 C:\오늘의연결\local-first\yh.sqlite
//        --apply-review C:\오늘의연결\이관검토
//        --mark-bootstrapped   (done 응답 유실·승인 코드 만료로 서버만 pc 모드가 됐을 때, 웹에서 확인 후 수동 표시)
//        --resume-done         (done 을 보냈지만 확정을 못 받았을 때 — 받기 없이 같은 본문으로 done 만 다시. 표식이 있으면 --from-server 도 자동으로 이렇게 한다)
//
//   PC 원본 프로그램이 켜져 있으면(<db>.lock 의 pid 가 살아 있음) 거절한다 — 프로그램을 닫고 실행하십시오.
//
//   동기화 키: 환경변수 TC_SYNC_KEY > 설정 파일 syncKey > 옛 config.json(--legacy-config)의 기관.동기화키 > --sync-key(비권장).
//   승인 코드: --approval-code 또는 환경변수 TC_APPROVAL_CODE.
//   드라이런: 원본 DB 사본(임시 폴더)에 적용해 결과만 보고하고 지운다. 검토 목록은 --out 을 준 경우에만 쓴다.
//   로그·보고에는 건수만 나온다(실명·키·코드 없음). 원본 CSV·v1 DB 는 읽기만 하며 해시로 불변을 확인한다.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { acquireLock, lockHolder, LockError } from '../src/pc/app/lock.mjs';
import { openStore, loadOrCreateBackupKey, saveJson, StoreError } from '../src/pc/store/index.mjs';
import { createBootstrapClient, runBootstrap, importLegacyCsv, writeReviewFiles, applyReview, importV1, fileHash, BootstrapError, ServerError } from '../src/pc/migration/index.mjs';

const argv = process.argv.slice(2);
const flag = name => argv.includes(`--${name}`);
const arg = name => { const i = argv.indexOf(`--${name}`); return i < 0 ? '' : argv[i + 1] || ''; };
const log = line => console.error(line);
const die = (msg, code = 2) => { console.error(`[이행] 오류: ${msg}`); process.exit(code); };
/** 메모장이 붙이는 UTF-8 BOM 을 걷고 JSON 으로 읽는다. */
const readJsonFile = async file => JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
/* 오류 문구에 설정 원문을 싣지 않는다 — 최신 Node 의 JSON SyntaxError 메시지는 파일 앞부분(동기화 키 포함)을 그대로 보여 준다. */
const readErr = e => (e instanceof SyntaxError ? 'JSON 형식이 틀립니다(쉼표·따옴표·괄호를 확인하십시오)' : (e.code || '읽기 실패'));

async function main() {
  if (flag('help') || argv.length === 0) { console.log(await fs.readFile(new URL(import.meta.url), 'utf8').then(s => s.split('\n').slice(1, 18).map(l => l.replace(/^\/\/ ?/, '')).join('\n'))); return; }
  const commit = flag('commit'), dryRun = !commit || flag('dry-run');
  let config = {};
  const configFile = arg('config') ? path.resolve(arg('config')) : '';
  if (configFile) { try { config = await readJsonFile(configFile); } catch (e) { if (e.code !== 'ENOENT') die(`설정 파일을 읽지 못했습니다: ${readErr(e)}`); } }
  let legacy = null;
  if (arg('legacy-config')) { try { legacy = await readJsonFile(path.resolve(arg('legacy-config'))); } catch (e) { die(`옛 config.json 을 읽지 못했습니다: ${readErr(e)}`); } }
  const institution = arg('institution') || config.institution || legacy?.기관?.slug || '';
  if (!/^[a-z0-9-]{1,40}$/.test(institution)) die('--institution 은 영문 소문자·숫자·하이픈 기관 코드여야 합니다.');
  const dbFile = path.resolve(arg('db') || config.db || '');
  if (!arg('db') && !config.db) die('--db <원본 SQLite 경로> 가 필요합니다.');
  const wants = { server: flag('from-server') || flag('resume-done'), csv: arg('from-csv'), v1: arg('from-v1'), review: arg('apply-review'), mark: flag('mark-bootstrapped') };
  if (!wants.server && !wants.csv && !wants.v1 && !wants.review && !wants.mark) die('--from-server / --from-csv <폴더> / --from-v1 <파일> / --apply-review <폴더> / --mark-bootstrapped 중 하나는 필요합니다.');
  if (wants.v1 && path.resolve(wants.v1) === dbFile) die('--from-v1 파일과 --db 가 같습니다. 새 원본 파일 경로를 --db 로 주세요.');

  // PC 원본 프로그램(pc-ui)이 같은 원본을 쥐고 있으면 거절 — 두 프로그램이 한 원본을 동시에 쓰면 안 된다(설계 §2-7).
  // --commit 은 실행 동안 잠금을 직접 잡아 그 사이 프로그램이 켜지지 못하게 한다. 드라이런은 확인만(사본에 쓰므로).
  const lockFile = `${dbFile}.lock`, runningMsg = pid => `PC 원본 프로그램이 실행 중입니다(pid ${pid ?? '?'}). 프로그램을 닫은 뒤 다시 실행하십시오.`;
  let lock = null;
  if (dryRun) { const holder = await lockHolder(lockFile); if (holder) die(runningMsg(holder.pid)); }
  else {
    try { lock = await acquireLock(lockFile); }
    catch (e) { if (e instanceof LockError && e.code === 'running') die(runningMsg(e.detail?.pid)); throw e; }
    process.on('exit', () => { if (lock) rmSync(lockFile, { force: true }); }); // die()(process.exit) 로 끝나도 잠금을 남기지 않는다
  }
  const report = { institution, db: dbFile, dryRun, startedAt: new Date().toISOString(), steps: {} };
  // 드라이런: 사본에 적용. 원본 DB 파일은 만들지도 바꾸지도 않는다.
  let workFile = dbFile, scratch = null;
  if (dryRun) {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-migrate-dry-'));
    workFile = path.join(scratch, 'dry.sqlite');
    try { await fs.copyFile(dbFile, workFile); report.dryRunBase = 'existing'; } catch (e) { if (e.code !== 'ENOENT') throw e; report.dryRunBase = 'empty'; }
  }
  const sourceHashes = {};
  if (wants.v1) sourceHashes.v1 = await fileHash(path.resolve(wants.v1));
  let store;
  try { store = openStore(workFile, institution); }
  catch (e) { die(e instanceof StoreError ? `${e.message} (${e.code})` : e.message); }
  try {
    if (wants.v1) {
      const r = await importV1(store, path.resolve(wants.v1), { log });
      report.steps.v1 = { counts: r.counts, replayed: r.replayed };
    }
    if (wants.server) {
      const server = arg('server') || config.server || legacy?.기관?.서버 || '';
      const syncKey = process.env.TC_SYNC_KEY || config.syncKey || legacy?.기관?.동기화키 || arg('sync-key') || '';
      const approvalCode = arg('approval-code') || process.env.TC_APPROVAL_CODE || '';
      if (arg('sync-key')) log('[이행] 경고: 동기화 키를 명령줄로 넘기면 프로세스 목록에 남습니다. 환경변수 TC_SYNC_KEY 를 권장합니다.');
      // 설치 식별자: 서버(pcGate)는 **첫 요청의 X-PC-Install 을 그 기관에 묶는다**. 드라이런이 일회용 값을 보내면 실제 실행이
      // PC_INSTALL_MISMATCH 로 막히므로, 설정에 없을 땐 이 PC·기관·DB 경로에서 결정적으로 만든다(드라이런과 실행이 같은 값).
      let pcInstallId = config.pcInstallId || '';
      if (!pcInstallId) { pcInstallId = `pc-${createHash('sha256').update(`${os.hostname()}|${institution}|${dbFile}`).digest('hex').slice(0, 32)}`; if (!dryRun && configFile) { config.pcInstallId = pcInstallId; await saveJson(configFile, config); } }
      const backupDirectory = arg('backup-dir') ? path.resolve(arg('backup-dir')) : (config.backupDirectory ? path.resolve(config.backupDirectory) : '');
      let backup = null;
      if (!dryRun) {
        if (!backupDirectory) die('--backup-dir <백업 폴더> 가 필요합니다(부트스트랩은 백업 뒤에만 done 을 보냅니다).');
        if (!configFile) die('--config <설정 파일> 이 필요합니다(백업 키·설치 ID 보관).');
        backup = { backupDirectory, backupKey: await loadOrCreateBackupKey(configFile) };
        store.setMeta('pc_install_id', pcInstallId); store.setMeta('backup_folder', backupDirectory);
      }
      const client = createBootstrapClient({ baseUrl: server, syncKey, pcInstallId, approvalCode });
      report.steps.server = await runBootstrap({ store, client, backup, dryRun, log, resumeDone: flag('resume-done'), allowExisting: !!wants.v1 }); // v1 을 같은 실행에서 먼저 들여왔으면 행이 있는 게 정상
    }
    if (wants.csv) {
      const folder = path.resolve(wants.csv);
      const r = await importLegacyCsv(store, folder, { log });
      sourceHashes.csv = r.fingerprints;
      report.steps.csv = { counts: r.counts, replayed: r.replayed, writes: r.writes, review: { attendance: r.review.attendance.length, members: r.review.members.length, interventions: r.review.interventions.length } };
      const out = arg('out') ? path.resolve(arg('out')) : (dryRun ? '' : path.join(path.dirname(dbFile), '이관검토'));
      if (out) report.steps.csv.reviewFiles = await writeReviewFiles(out, r.review, { institution, folder, dryRun, counts: r.counts });
      else report.steps.csv.reviewFiles = '(드라이런 — --out 을 주면 검토 목록 파일을 씁니다)';
    }
    if (wants.review) report.steps.review = await applyReview(store, path.resolve(wants.review), { log });
    if (wants.mark) { // done 응답 유실 + 승인 코드 만료로 서버만 pc 모드인 경우 — 담당자가 웹에서 확인한 뒤 수동 표시(--commit 필요)
      if (store.getMeta('bootstrap_at')) report.steps.mark = { already: true };
      /* ★ 2026-10-14 X1 — 이 DB 가 실제로 done 을 보냈는데 확정을 못 받은 경우(미확정 표식)만 표시한다. 취소된 전환의 DB 나
         done 을 보낸 적 없는 DB(받다 만 것·빈 것)를 "이행 완료"로 표시하면 서버와 다른 원본으로 동기화가 시작된다. */
      else if (store.getMeta('migration_cancelled')) throw Object.assign(new Error('이 원본 DB 는 관리 화면에서 취소된 전환에서 만든 것이라 이행 완료로 표시할 수 없습니다. 새 원본 DB 파일로 다시 이행하십시오.'), { code: 'mark_refused' });
      else if (!store.getMeta('bootstrap_done_pending')) throw Object.assign(new Error('이 원본 DB 는 done 을 보낸 기록(미확정 표식)이 없어 이행 완료로 표시할 수 없습니다. --mark-bootstrapped 는 done 응답을 잃은 경우에만 씁니다 — 이행 명령을 다시 실행하십시오.'), { code: 'mark_refused' });
      else { store.transaction(st => { st.setMeta('bootstrap_at', new Date().toISOString()); st.setMeta('bootstrap_done_pending', null); st.audit('operator', 'bootstrap.mark', null, { reason: 'done 응답 유실 후 웹 관리 화면에서 pc 모드 확인' }); }); report.steps.mark = { marked: true }; }
    }
    report.integrity = store.integrity();
    report.counts = store.counts();
    if (report.integrity.integrity !== 'ok' || report.integrity.foreignKeys) throw new Error('이관 후 DB 무결성 검증 실패');
  } catch (e) {
    report.error = { code: e.code || (e instanceof ServerError ? 'server' : 'error'), message: e.message, ...(e instanceof BootstrapError && e.detail?.mismatches ? { mismatches: e.detail.mismatches } : {}) };
  } finally {
    store.close();
    if (lock) { await lock.release(); lock = null; }
    if (scratch) await fs.rm(scratch, { recursive: true, force: true });
  }
  if (wants.v1 && (await fileHash(path.resolve(wants.v1))) !== sourceHashes.v1) report.error ??= { code: 'source_changed', message: 'v1 DB 파일이 실행 중 바뀌었습니다.' };
  /* ★ 2026-10-14 X1 — --db 로 새 원본 파일에 이행했으면 설정 파일의 db 도 그 경로로(PC 프로그램이 옛 파일을 열고 준비 전 화면에 머물지 않게).
     성공한 --commit 에서만, 파일을 다시 읽어(그사이 저장된 backupKey·pcInstallId 보존) 원자 저장(saveJson — BOM 없음). */
  if (!report.error && !dryRun && configFile && arg('db')) {
    try {
      const fresh = await readJsonFile(configFile).catch(e => { if (e.code === 'ENOENT') return {}; throw e; });
      if (!fresh.db || path.resolve(fresh.db) !== dbFile) {
        report.steps.config = { db: { from: fresh.db || null, to: dbFile } };
        await saveJson(configFile, { ...fresh, db: dbFile });
        log(`[이행] 설정 파일의 원본 DB 경로를 새 파일로 바꿨습니다.`);
      }
    } catch (e) { report.error = { code: 'config_write', message: `이행은 끝났지만 설정 파일의 db 를 바꾸지 못했습니다(${readErr(e)}). 설정 파일 "db" 를 ${dbFile} 로 직접 고치십시오.` }; }
  }
  report.finishedAt = new Date().toISOString();
  report.message = report.error ? `실패: ${report.error.message}` : dryRun ? '드라이런: 원본 DB·원본 파일을 바꾸지 않았습니다. 실제 적용은 --commit.' : '이관·무결성 검증 완료';
  // process.exit 는 파이프 stdout 을 자르기도 한다 — exitCode 로 끝낸다.
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  process.exitCode = report.error ? 1 : 0;
}
main().catch(e => die(e.message, 3));
