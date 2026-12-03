#!/usr/bin/env node
// PC 원본 백업 복원 CLI (2026-10-14 G4). 설치된 PC 에서는 실행 파일로:  오늘의연결-동기화.exe --restore-backup <백업파일> --to <새 DB 경로> [--config <설정>] [--use]
//   node scripts/restore-pc-backup.mjs --restore-backup D:\오늘의연결-백업\yh-20261014-0900.tcbackup --to C:\오늘의연결\원본\yh-복원.sqlite --config C:\오늘의연결\프로그램\config.json [--use] [--accept-loss]
//
//   · 설정 파일의 institution·backupKey 로 복호한다(키는 출력하지 않는다). 키가 없거나 모양이 틀리면 멈춘다(새 키를 만들지 않는다).
//   · --to 는 **새 파일**이어야 한다 — 이미 있으면 거절(기존 원본을 덮지 않는다). 복원 뒤 무결성·외래키·스키마·기관 표식을 검사한다.
//   · PC 원본 프로그램이 켜져 있으면(<설정 db>.lock 의 pid 생존) 거절한다 — 프로그램을 끈 뒤 실행.
//   · --use 를 주면 성공 뒤 설정 파일의 db 를 복원한 파일로 바꾼다(원자 저장·BOM 없음·다른 키 보존). 옛 원본 파일은 그대로 둔다.
//   · 결과는 JSON(건수·커서·백업 시각만, 실명·키 없음). 실패 종료 코드 1(복원 실패) · 2(인자·설정 문제) · 4(뒤처진 백업 거절).
//   · ★ 뒤처진 백업 거절(2026-10-14 D1): 복원본을 지금 원본 DB(설정의 db)와 비교한다. 지금 원본에만 있는 자료(백업 뒤 웹에서 받아
//     ack 까지 끝낸 개입·출결, PC·엑셀에서 고쳐 서버에 올린 것 등)가 있거나 지금 원본의 ack 가 백업 커서보다 앞서면 기본 거절한다 —
//     서버는 ack 한 사건을 지우므로 그 뒤 자료는 복원본으로 다시 받을 수 없다. 사라질 자료를 종류별 줄 수로 보여 주고, 백업 폴더에 더 새
//     백업이 있으면 그 파일을 제안한다. 알고도 진행하려면 --accept-loss(그때도 사라지는 건수를 그대로 적는다).
//   · 재해 복구 경로: 지금 원본 DB 가 없거나 열리지 않거나 무결성 검사에 실패하면 비교할 수 없다 — 고른 백업이 폴더에서 가장 새 것이면
//     막지 않는다(백업 뒤 자료는 복원본에 없다는 사실만 경고). 더 새 백업이 있으면 그걸 제안하며 거절(--accept-loss 로 진행).
//   · 서버에는 묻지 않는다 — /api/pc/inbox 조회는 조회 전달 표시 등 부작용이 있어서 복원 도구가 부르지 않는다. 서버 ack 는 지금 원본 DB 의
//     meta.last_ack_seq(PC 가 서버에 보낸 마지막 ack)로 본다.
import fs from 'node:fs/promises';
import path from 'node:path';
import { restoreBackup, saveJson, StoreError } from '../src/pc/store/index.mjs';
import { lockHolder } from '../src/pc/app/lock.mjs';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';

// 비교할 자료 표(사람이 아는 이름). 커서·백업 기록·감사 기록처럼 복원 뒤 다시 생기는 표는 빼고, 사람이 남긴 자료만 센다.
const DATA_TABLES = [['attendance', '출결'], ['interventions', '개입 기록'], ['memos', '메모'], ['absence_notices', '결석 사유'],
  ['members', '회원'], ['classes', '수업'], ['enrollments', '수강 등록'], ['enrollment_events', '수강 변동 이력'], ['analysis_actions', '분석 조치'],
  ['terms', '학기'], ['class_terms', '수업 기간'], ['term_breaks', '휴강 기간'], ['sms_log', '문자 기록'], ['pc_outbox', 'PC 에서 서버로 올린 변경'],
  // ★ 2026-10-14 R2 — PC 화면에서 사람이 처리할 일(충돌 기록·삭제 대기)도 복원하면 예전 상태로 돌아간다.
  ['conflicts', '충돌 기록'], ['pending_deletes', '삭제 대기']];
/* R1 — 사라지는 것과 다시 받는 것을 나눠 적기 위한 서버 규칙(backend-base/worker/src/pc-outbox.js purgePolicyOf):
   개입(intervention.*)·분석 조치(action.*) 사건은 PC 가 확인(ack)하는 즉시 서버에서 지운다 → 복원본으로는 다시 못 받는다.
   그 밖의 웹 사건(출결·명단·수업 등)은 ack 뒤 14일 동안 서버에 남는다 → 복원본 커서 뒤라 PC 를 켜면 다시 받는다(그 기한 안이면).
   PC·엑셀에서 고쳐 올린 변경은 서버에 이미 있지만 서버가 PC 로 되돌려 보내지 않는다 → 복원본에서 사라지고 서버와 어긋난다. */
const SERVER_KEEP_DAYS = 14;
const IMMEDIATE_TABLES = new Set(['interventions', 'analysis_actions']);
const PC_LOCAL_TABLES = new Set(['conflicts', 'pending_deletes']);
const SYNC_MARKS = new Set(['server_rev', 'local_rev', 'dirty', 'version', 'pushed_at', 'result']);
/** 지금 원본 DB 와 복원본을 견준다. {status:'opened'|'missing'|'unreadable', lastSeq, lastAckSeq, loss:{total, byKind}} */
function compareWithCurrent(currentFile, restoredFile) {
  if (!currentFile || !existsSync(currentFile)) return { status: 'missing' };
  let db;
  try { db = new DatabaseSync(currentFile, { readOnly: true }); }
  catch { return { status: 'unreadable' }; }
  try {
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') return { status: 'unreadable' };
    const cur = db.prepare('SELECT last_seq, acked_seq FROM inbox_cursor WHERE id=1').get();
    const lastAck = db.prepare("SELECT value FROM meta WHERE key='last_ack_seq'").get()?.value;
    db.prepare('ATTACH DATABASE ? AS bk').run(restoredFile);
    const byKind = {}; let total = 0;
    const split = { pcChanges: 0, webGone: {}, webGoneTotal: 0, pcLocal: 0, other: 0 };
    for (const [t, label] of DATA_TABLES) {
      // 지금 원본에 있는데 복원본에 똑같은 줄이 없는 것 = 복원하면 사라지거나 예전 값으로 돌아가는 줄
      //   동기화 표식(server_rev·local_rev·dirty·version·pushed_at·result)만 다른 줄은 자료 손실이 아니라 빼고 견준다(올린 뒤 표식만 바뀐 줄을
      //   손실로 세면 최신 백업도 거절된다). PC 올림 대기열은 op_id 로만 — 백업 뒤 새로 생긴 변경 건수다.
      const cols = t === 'pc_outbox' ? ['op_id'] : db.prepare(`PRAGMA main.table_info(${t})`).all().map(c => c.name).filter(c => !SYNC_MARKS.has(c));
      const list = cols.map(c => `"${c}"`).join(', ');
      const n = Number(db.prepare(`SELECT COUNT(*) n FROM (SELECT ${list} FROM main.${t} EXCEPT SELECT ${list} FROM bk.${t})`).get().n);
      if (!n) continue;
      byKind[label] = n; total += n;
      if (t === 'pc_outbox') split.pcChanges += n;
      else if (PC_LOCAL_TABLES.has(t)) split.pcLocal += n;
      else if (IMMEDIATE_TABLES.has(t)) {
        // 개입 기록 중 PC 에서 적은 것(source='pc')은 PC 변경(올림 기록)으로 이미 세었다 — 웹에서 받은 것만 '서버에서 지워짐'.
        const web = t === 'interventions'
          ? Number(db.prepare(`SELECT COUNT(*) n FROM (SELECT ${list} FROM main.${t} WHERE COALESCE(source,'') <> 'pc' EXCEPT SELECT ${list} FROM bk.${t})`).get().n)
          : n;
        if (web) { split.webGone[label] = web; split.webGoneTotal += web; }
        split.other += n - web;
      } else split.other += n;
    }
    db.exec('DETACH DATABASE bk');
    return { status: 'opened', lastSeq: cur?.last_seq ?? 0, lastAckSeq: lastAck == null ? null : Number(lastAck), loss: { total, byKind, ...split } };
  } catch (e) {
    if (e?.code === 'ENOENT' || /unable to open|not a database|malformed|no such table/i.test(String(e?.message))) return { status: 'unreadable' };
    throw e;
  } finally { try { db.close(); } catch {} }
}

/** 고른 백업과 같은 폴더(+설정의 백업 폴더)에서 같은 기관의 더 새 백업(머리의 at·ackSeq 만 읽는다 — 복호 안 함). */
async function newerBackups(chosenFile, chosenAt, institution, dirs) {
  const seen = new Set(), out = [];
  for (const dir of dirs.filter(Boolean)) {
    let names = [];
    try { names = await fs.readdir(dir); } catch { continue; }
    for (const name of names.filter(n => n.endsWith('.tcbackup'))) {
      const file = path.resolve(dir, name);
      if (seen.has(file) || file === path.resolve(chosenFile)) continue;
      seen.add(file);
      try {
        const h = JSON.parse(await fs.readFile(file, 'utf8'));
        if (h?.institution === institution && typeof h.at === 'string' && h.at > chosenAt) out.push({ file, at: h.at, ackSeq: h.ackSeq ?? null });
      } catch { /* 읽지 못하는 파일은 제안하지 않는다 */ }
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(`--${name}`); return i < 0 ? '' : argv[i + 1] || ''; };
const flag = name => argv.includes(`--${name}`);
const die = (msg, code = 2) => { console.error(`[복원] 오류: ${msg}`); process.exitCode = code; };
const readErr = e => (e instanceof SyntaxError ? 'JSON 형식이 틀립니다' : (e.code || '읽기 실패'));

async function main() {
  const snapshot = arg('restore-backup'), to = arg('to');
  if (!snapshot || !to) return die('--restore-backup <백업 파일> --to <새 DB 파일 경로> 가 필요합니다.');
  const configFile = path.resolve(arg('config') || process.env.TC_CONFIG || path.join(path.dirname(process.execPath), 'config.json'));
  let config;
  try { config = JSON.parse((await fs.readFile(configFile, 'utf8')).replace(/^\uFEFF/, '')); }
  catch (e) { return die(`설정 파일을 읽지 못했습니다(${configFile}): ${readErr(e)}`); }
  const institution = config.institution;
  if (!/^[a-z0-9-]{1,40}$/.test(String(institution || ''))) return die('설정 파일에 institution(기관 코드)이 없습니다.');
  if (typeof config.backupKey !== 'string' || Buffer.from(config.backupKey, 'base64').length !== 32) return die('설정 파일의 backupKey 가 없거나 모양이 틀립니다. 백업을 만든 때의 키를 되살려 주세요(새 키로는 열 수 없습니다).');
  const dest = path.resolve(to);
  if (config.db && path.resolve(config.db) === dest) return die('--to 가 지금 원본 DB 와 같습니다. 새 파일 경로를 주십시오(기존 원본을 덮지 않습니다).');
  const lockOf = config.db ? `${path.resolve(config.db)}.lock` : null;
  const holder = lockOf ? await lockHolder(lockOf) : null;
  if (holder) return die(`PC 원본 프로그램이 실행 중입니다(pid ${holder.pid}). 프로그램을 끈 뒤 다시 실행하십시오.`);
  let info;
  try { info = await restoreBackup(path.resolve(snapshot), { institution, backupKey: config.backupKey }, dest); }
  catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: e instanceof StoreError ? e.code : (e.code || 'error'), message: e.message } }, null, 2) + '\n');
    process.exitCode = 1; return;
  }
  // ── D1: 뒤처진 백업인지 견준다(복원본은 방금 새로 만든 파일이라 거절하면 지운다 — 기존 파일은 건드리지 않는다).
  const acceptLoss = flag('accept-loss');
  const current = compareWithCurrent(config.db ? path.resolve(config.db) : null, dest);
  const newer = await newerBackups(snapshot, info.backupAt, institution, [path.dirname(path.resolve(snapshot)), config.backupDirectory && path.resolve(config.backupDirectory)]);
  const ackAhead = current.status === 'opened' && current.lastAckSeq != null && current.lastAckSeq > info.lastSeq;
  const behind = current.status === 'opened' ? (current.loss.total > 0 || ackAhead) : newer.length > 0;
  const comparedWith = { db: config.db ? path.resolve(config.db) : null, status: current.status, lastSeq: current.lastSeq ?? null, lastAckSeq: current.lastAckSeq ?? null };
  const suggestion = newer.length ? { file: newer[0].file, at: newer[0].at, ackSeq: newer[0].ackSeq, newerCount: newer.length } : null;
  const ageDays = Math.max(0, Math.floor((Date.now() - Date.parse(info.backupAt)) / 86400000));
  const keepNote = ageDays < SERVER_KEEP_DAYS
    ? `서버가 확인(ack) 뒤 ${SERVER_KEEP_DAYS}일 보관하므로 PC 를 켜면 다시 받습니다(이 백업은 ${ageDays}일 전)`
    : `이 백업은 ${ageDays}일 전이라 서버 보관 기한(ack 뒤 ${SERVER_KEEP_DAYS}일)이 지난 것은 다시 받지 못할 수 있습니다`;
  /* R1 — 사실대로: ① 다시 못 받는 것(웹 개입·조치 — 서버가 ack 즉시 지움) ② 서버와 어긋나는 것(PC·엑셀 변경 — 서버가 되돌려 보내지 않음)
     ③ 다시 받는 것(그 밖의 웹 변경 — 서버 보관 기한 안) ④ PC 화면의 처리할 일. 한 덩어리로 "다시 받을 수 없다" 고 과대 표기하지 않는다. */
  const lossText = () => {
    const parts = [];
    if (current.status === 'opened') {
      const L = current.loss;
      if (L.total) parts.push(`지금 원본에만 있는 자료 ${L.total}줄(${Object.entries(L.byKind).map(([k, n]) => `${k} ${n}`).join(', ')})이 복원본에 없습니다`);
      if (L.webGoneTotal) parts.push(`그중 웹에서 받은 ${Object.entries(L.webGone).map(([k, n]) => `${k} ${n}`).join(', ')}건은 서버가 확인 즉시 지워 다시 받을 수 없습니다`);
      if (L.pcChanges) parts.push(`PC·엑셀에서 고쳐 서버에 올린 변경 ${L.pcChanges}건은 서버에는 있지만 PC 로 되돌아오지 않아 복원본이 서버와 어긋납니다`);
      if (L.other) parts.push(`나머지 ${L.other}줄(출결·명단 등) 중 웹에서 온 변경은 ${keepNote}`);
      if (L.pcLocal) parts.push(`PC 화면에서 처리할 일(충돌 기록·삭제 대기) ${L.pcLocal}줄은 백업 때 상태로 돌아갑니다`);
      if (ackAhead && !L.total) parts.push(`서버가 확인받은 사건 seq ${info.lastSeq + 1}~${current.lastAckSeq} 가 백업 뒤에 있습니다 — 개입·조치 사건은 서버에서 이미 지워졌고, 그 밖의 사건은 ${keepNote}`);
    } else {
      parts.push(`지금 원본 DB 를 열 수 없어(${current.status === 'missing' ? '파일 없음' : '열기·검사 실패'}) 사라지는 건수를 셀 수 없습니다. 백업 시각(${info.backupAt}) 뒤에 PC·엑셀에서 고친 것과 웹에서 받은 개입·조치 기록은 복원본에 없고 다시 받을 수 없습니다. 그 밖의 웹 변경(출결·명단 등)은 ${keepNote}`);
    }
    return parts.join(' · ');
  };
  if (behind && !acceptLoss) {
    await fs.rm(dest, { force: true });
    const message = (current.status === 'opened' ? `이 백업(${info.backupAt})은 지금 원본보다 뒤처졌습니다. ${lossText()}.` : `폴더에 이 백업(${info.backupAt})보다 새 백업이 ${newer.length}개 있습니다.`)
      + (suggestion ? ` 더 새 백업을 쓰십시오: ${suggestion.file}` : ' 지금 원본을 그대로 쓰는 것이 안전합니다.')
      + ' 알고도 이 백업으로 되돌리려면 --accept-loss 를 붙여 다시 실행하십시오.';
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'backup_behind', message }, backupAt: info.backupAt, lastSeq: info.lastSeq, lastAckSeq: info.lastAckSeq,
      comparedWith, loss: current.loss || null, suggestion }, null, 2) + '\n');
    process.exitCode = 4; return;
  }
  const report = { ok: true, restoredTo: dest, backupAt: info.backupAt, lastSeq: info.lastSeq, ackedSeq: info.ackedSeq, lastAckSeq: info.lastAckSeq, used: false,
    comparedWith, loss: current.loss || null, backupAgeDays: ageDays, serverKeepDays: SERVER_KEEP_DAYS, acceptedLoss: behind && acceptLoss, suggestion };
  if (behind || current.status !== 'opened') report.warning = lossText() + (suggestion ? ` 더 새 백업: ${suggestion.file}` : '');
  if (flag('use')) {
    const fresh = JSON.parse((await fs.readFile(configFile, 'utf8')).replace(/^\uFEFF/, ''));
    await saveJson(configFile, { ...fresh, db: dest });
    report.used = true; report.previousDb = fresh.db || null;
  }
  // 사실대로: 서버는 ack 받은 사건을 지운다. 다시 받는 것은 서버가 아직 확인받지 않은(복원본 커서 뒤에 남아 있는) 사건뿐이다.
  const resend = `PC 프로그램을 켜면 서버에 아직 남아 있는 사건(복원본 커서 seq ${info.lastSeq} 뒤 중 서버가 지우지 않은 것)만 다시 받습니다.`;
  report.next = report.used
    ? `설정의 원본 DB 를 복원한 파일로 바꿨습니다(옛 원본 파일은 그대로 남아 있습니다). ${resend}` + (report.warning ? ' 위 warning 에서 "다시 받을 수 없다"·"서버와 어긋난다" 고 적은 자료는 웹·엑셀에서 그 기간 기록을 확인해 다시 입력하십시오.' : '')
    : '복원만 했습니다. 이 파일을 원본으로 쓰려면 --use 를 붙여 다시 하거나 설정 파일의 db 를 이 경로로 바꾸십시오.';
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}
main().catch(e => die(e.message, 3));
