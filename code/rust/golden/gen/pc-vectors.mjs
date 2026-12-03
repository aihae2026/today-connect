// PC 원본 모드 골든 생성기 (rust/spec/pc.md). node rust/golden/gen/pc-vectors.mjs (w15-rust 에서)
//   config-normalize.json · install-id.json · canonical.json · schema.json · backup/* · excel/* · routes.json
// 시각·난수는 고정(Date 는 인자로, AES IV·키는 고정 값). 데이터는 전부 가짜.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCipheriv, createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(ROOT, 'rust/golden/data/pc');
const imp = p => import(pathToFileURL(path.join(ROOT, p)).href);
const write = (rel, v) => { const f = path.join(OUT, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v, null, 1) + '\n'); console.log(rel); };

const cfg = await imp('agent/src/pc/app/config.mjs');
const store = await imp('agent/src/pc/store/index.mjs');
const schema = await imp('agent/src/pc/store/schema.mjs');
const backupMod = await imp('agent/src/pc/store/backup.mjs');
const excel = await imp('agent/src/pc/excel/index.mjs');
const lib = await imp('rust/conformance/pc-lib.mjs');

// ── config-normalize ────────────────────────────────────────────────
const A = '/fake-root';
const confCases = [
  ['full', { mode: 'pc', institution: 'inst-a', institutionName: '가짜기관', db: `${A}/db/inst-a.sqlite`, server: 'https://api.example.invalid', syncKey: 'tcsync_abc', pcInstallId: 'pc-fixed', backupDirectory: `${A}/bk`, backupKey: '', excelDirectory: `${A}/xl`, webOrigin: 'https://web.example.invalid/inst-a', bridgeToken: 'tok', port: 8790 }, {}],
  ['empty', {}, {}],
  ['legacy-keys', { mode: 'pc', 기관: { 이름: '옛기관', 서버: 'https://api.example.invalid', 동기화키: 'tcsync_old', 주소: 'https://web.example.invalid/Old-Inst' }, 연결: { 토큰: 'oldtok' }, 화면: { 포트: 9000 }, 폴더: { 경로: `${A}/oldxl` }, db: `${A}/db/x.sqlite`, backupDirectory: `${A}/bk` }, {}],
  ['env-key', { institution: 'inst-a', db: `${A}/db/a.sqlite`, server: 's', backupDirectory: `${A}/bk`, excelDirectory: `${A}/xl`, webOrigin: 'https://w.example.invalid/inst-a' }, { TC_SYNC_KEY: 'tcsync_env' }],
  ['problems', { institution: 'Inst_A!', db: `${A}/same/a.sqlite`, server: 's', syncKey: 'nottcsync', backupDirectory: `${A}/same`, excelDirectory: `${A}/same`, webOrigin: 'http://w.example.invalid/inst-b', port: 70000 }, {}],
  ['slug-mismatch', { institution: 'inst-a', db: `${A}/d/a.sqlite`, server: 's', syncKey: 'tcsync_x', backupDirectory: `${A}/b`, excelDirectory: `${A}/x`, webOrigin: 'https://w.example.invalid/inst-b' }, {}],
  ['port-string', { port: '8790', 화면: { 포트: 8791 } }, {}],
  ['whitespace', { institution: '  INST-A  ', syncKey: ' tcsync_x ', server: ' https://s ' }, {}],
];
write('config-normalize.json', confCases.map(([name, raw, env]) => {
  const out = cfg.normalizePcConfig(raw, { file: `${A}/config.json`, env });
  return { name, input: { raw, env, file: `${A}/config.json` }, output: out };
}));

// ── install-id ──────────────────────────────────────────────────────
const iid = (h, i, d) => `pc-${createHash('sha256').update(`${h}|${i}|${d}`).digest('hex').slice(0, 32)}`;
const idCases = [['fake-host', 'inst-a', '/fake-root/db/inst-a.sqlite'], ['DESKTOP-FAKE01', 'yh', 'C:\\오늘의연결\\원본\\yh.sqlite'], [os.hostname(), 'inst-a', '/x/a.sqlite']];
const ids = idCases.map(([h, i, d]) => ({ name: `${h}|${i}`, input: { hostname: h, institution: i, db: d }, output: iid(h, i, d) }));
if (cfg.derivePcInstallId('inst-a', '/x/a.sqlite') !== ids[2].output) throw new Error('install id 식 불일치');
write('install-id.json', ids.slice(0, 2));

// ── canonical / hashOf / canonicalizeEvent ──────────────────────────
const canonCases = [
  ['null', null], ['num', 1], ['str-num', '1'], ['float', 1.5], ['neg-zero', -0], ['str', '홍길동 "따옴표"\n'], ['bool', true],
  ['arr-with-null', [1, null, 'a']], ['obj-sorted', { b: 1, a: 2, c: null }], ['nested', { z: [{ y: 1, x: [] }], a: { d: null, c: 'v' } }], ['empty-obj', {}], ['unicode-key', { 이름: '김가짜', a: 0 }],
];
const canon = canonCases.map(([name, v]) => ({ name, input: { fn: 'canonical', value: v }, output: { canonical: store.canonical(v), hash: store.hashOf(v) } }));
const ev = { seq: 9, opId: 'op-9', kind: 'attendance.set', key: 'k1|90001|2026-09-07', payload: { status: '출석', roundNo: 36, recordedBy: null, extra: undefined, list: [undefined, 1] }, origin: 'web', createdAt: 'x' };
canon.push({ name: 'canonicalizeEvent', input: { fn: 'canonicalizeEvent', event: JSON.parse(JSON.stringify(ev)) }, output: store.canonicalizeEvent(JSON.parse(JSON.stringify(ev))) });
canon.push({ name: 'event-request-hash', input: { fn: 'hashOf', value: store.canonicalizeEvent(ev) }, output: { hash: store.hashOf(store.canonicalizeEvent(ev)) } });
write('canonical.json', canon);

// ── schema ──────────────────────────────────────────────────────────
const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'tc-pc-gen-'));
try {
  const dbf = path.join(tmp, 'fresh.sqlite');
  store.openStore(dbf, 'inst-a').close();
  const d = new DatabaseSync(dbf, { readOnly: true });
  const master = d.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all().map(r => ({ ...r }));
  const meta = d.prepare('SELECT key, value FROM meta ORDER BY key').all().map(r => ({ ...r }));
  const cursor = { ...d.prepare('SELECT * FROM inbox_cursor').get() };
  const uv = d.prepare('PRAGMA user_version').get().user_version;
  const jm = d.prepare('PRAGMA journal_mode').get().journal_mode;
  const cols = Object.fromEntries(schema.TABLES.map(t => [t, d.prepare(`PRAGMA table_info(${t})`).all().map(c => ({ name: c.name, type: c.type, notnull: c.notnull, dflt: c.dflt_value, pk: c.pk }))]));
  d.close();
  write('schema.json', { version: schema.SCHEMA_VERSION, pragmas: schema.PRAGMAS, ddl: schema.DDL, tables: schema.TABLES, userVersion: uv, journalMode: jm, meta, inboxCursor: cursor, sqliteMaster: master, columns: cols });

  // ── backup ────────────────────────────────────────────────────────
  const key = Buffer.alloc(32, 7).toString('base64'), iv = Buffer.alloc(12, 1);
  const aes = [];
  for (const [name, inst, pt] of [['short', 'inst-a', 'SQLite format 3\0가짜'], ['empty', 'inst-a', ''], ['other-inst', 'yh', 'abc']]) {
    const c = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv); c.setAAD(Buffer.from(`tc-backup-v2:${inst}`));
    const ct = Buffer.concat([c.update(Buffer.from(pt, 'utf8')), c.final()]);
    aes.push({ name, input: { keyB64: key, ivB64: iv.toString('base64'), aad: `tc-backup-v2:${inst}`, plaintextB64: Buffer.from(pt, 'utf8').toString('base64') }, output: { ciphertextB64: ct.toString('base64'), tagB64: c.getAuthTag().toString('base64') } });
  }
  write('backup/aes-gcm.json', aes);
  const names = ['2026-10-01T00:00:00.000Z', '2026-10-14T09:05:30.123Z'].map(at => ({ name: at, input: { institution: 'inst-a', at }, output: `inst-a-${at.replace(/[:.]/g, '-')}.tcbackup` }));
  write('backup/filename.json', names);
  // 표본 .tcbackup (가짜 DB) + 복원 기대값
  const sdb = path.join(tmp, 'sample', 'inst-a.sqlite');
  await lib.seedDb(sdb, { bootstrapped: true });
  const st = store.openStore(sdb, 'inst-a');
  st.advanceInbox(3);
  const bdir = path.join(tmp, 'bk');
  const rec = await backupMod.writeBackup(st, { backupDirectory: bdir, backupKey: key, now: () => new Date('2026-10-01T00:00:00.000Z') });
  st.close();
  const raw = await fsp.readFile(rec.path, 'utf8');
  write('backup/sample.tcbackup', raw);
  write('backup/sample-config.json', { mode: 'pc', institution: 'inst-a', backupKey: key });
  const restored = await backupMod.restoreBackup(rec.path, { institution: 'inst-a', backupKey: key }, path.join(tmp, 'restored.sqlite'));
  const header = JSON.parse(raw);
  write('backup/sample-expected.json', { keyOrder: Object.keys(header), header: { ...header, ciphertext: `(${header.ciphertext.length} chars)` }, restore: { lastSeq: restored.lastSeq, ackedSeq: restored.ackedSeq, lastAckSeq: restored.lastAckSeq, backupAt: restored.backupAt, dbHash: restored.dbHash } });

  // ── excel 파일 재생성 ───────────────────────────────────────────────
  const xdb = path.join(tmp, 'x', 'inst-a.sqlite');
  await lib.seedDb(xdb, { bootstrapped: true, excelExtras: true });
  const xs = store.openStore(xdb, 'inst-a');
  const adapter = new excel.PcStoreExcelAdapter(xs, { today: '2026-09-16' });
  const xdir = path.join(tmp, 'xl');
  const r = await excel.regenerateFiles({ store: adapter, dir: xdir, scope: 'term', prevSheets: null, now: new Date('2026-09-16T01:00:00.000Z'), institution: '가짜기관' });
  xs.close();
  const manifest = { input: { today: '2026-09-16', now: '2026-09-16T01:00:00.000Z', institution: '가짜기관', scope: 'term' }, result: JSON.parse(JSON.stringify(r)), files: {} };
  for (const n of ['수업.csv', '참여자.csv', '출결.csv', '읽어주세요.txt']) {
    const b = await fsp.readFile(path.join(xdir, n));
    write(`excel/${n}`, b);
    manifest.files[n] = { bytes: b.length, sha256: createHash('sha256').update(b).digest('hex'), bom: b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf, crlf: b.includes('\r\n') && !/[^\r]\n/.test(b.toString('utf8')) };
  }
  const xl = await fsp.readFile(path.join(xdir, '현재출석.xlsx'));
  manifest.files['현재출석.xlsx'] = { bytes: xl.length, zip: xl.subarray(0, 2).toString() === 'PK' };
  write('excel/manifest.json', manifest);
} finally { await fsp.rm(tmp, { recursive: true, force: true }); }

// ── routes (화면·브릿지 문구 정본) ─────────────────────────────────
const web = await imp('agent/src/pc/app/web.mjs');
write('routes.json', {
  localGuard403: '이 PC의 프로그램 화면에서 사용해 주세요.',
  notReady: { status: 409, code: 'NOT_READY', error: '아직 준비가 끝나지 않았습니다. 화면의 안내를 따라 주세요.' },
  offline: { status: 503, code: 'OFFLINE', error: '서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 눌러 주세요.' },
  fileLocked: web.FILE_LOCKED_TEXT,
  setupReason: { config: '설정 파일에 빠진 값이 있습니다.', 'no-db': '원본 DB 가 아직 없습니다. 초기 이행을 먼저 해 주세요.', 'not-bootstrapped': '원본 DB 는 있지만 서버에서 자료를 다 받지 못했습니다(이행 전 또는 중단). 초기 이행을 마쳐 주세요.' },
  api: [
    { method: 'POST', path: '/api/shutdown', ok: { 종료: true } },
    { method: 'GET', path: '/api/state' },
    { method: 'POST', path: '/api/sync', okKeys: ['받은사건'] },
    { method: 'POST', path: '/api/backup/now', okKeys: ['시각'] },
    { method: 'POST', path: '/api/conflicts/resolve', bad: { status: 400, error: '충돌 번호와 선택(pc/web)이 필요합니다.' }, missing: { status: 404, error: '그 충돌 항목이 없습니다.' } },
    { method: 'POST', path: '/api/pending-deletes/decide', bad: { status: 400, error: '키들과 결정(delete/keep)이 필요합니다.' }, stale: { status: 409, code: 'PENDING_STALE', error: '화면에 보인 삭제 대기 목록이 바뀌었습니다. 다시 확인해 주세요.' } },
    { method: 'POST', path: '/api/pending-deletes/later', okKeys: ['미룬시각'] },
    { method: 'POST', path: '/api/handover/retry', bad: { status: 400, error: 'classId 가 필요합니다.' } },
    { method: 'POST', path: '/api/handover/unsynced', bad: { status: 400, error: 'classId·key·선택(pc/server)이 필요합니다.' } },
    { method: 'POST', path: '/api/retention/check' },
    { method: 'POST', path: '/api/retention/confirm', bad: { status: 400, error: '확인한 정리 제안 번호가 필요합니다.' } },
    { method: 'POST', path: '/api/folder-sync' },
    { method: 'POST', path: '/api/folder-sync/apply', noPlan: { status: 409, code: 'NO_PLAN', error: '반영할 계획이 없습니다. [폴더 동기화]를 먼저 눌러 주세요.' } },
    { method: 'POST', path: '/api/folder-sync/discard', ok: {} },
    { method: 'POST', path: '/api/folder-sync/regenerate' },
    { method: 'POST', path: '/api/analysis/submit', bad: { status: 400, error: '달은 YYYY-MM 형식이어야 합니다.' } },
  ],
  bridge: {
    corsAllowHeaders: 'Authorization, Content-Type, X-TC-Version', corsAllowMethods: 'GET, POST, PUT, OPTIONS',
    badOrigin: { status: 403, error: '허용되지 않은 기관 화면입니다.' }, badToken: { status: 401, error: 'PC 연결 코드를 확인해 주세요.' }, badSlug: { status: 403, error: '다른 기관의 폴더입니다.' },
    badScope: { status: 400, code: 'BAD_SCOPE', error: "scope 는 'all' 또는 'term' 이어야 합니다." }, interventionsBad: { status: 400, error: 'date 또는 memberNo 가 필요합니다.' },
    fileNotAllowed: { status: 400, error: '허용되지 않은 파일입니다.' }, fileMissing: { status: 404, error: '파일이 없습니다.', missing: true }, fileVersion: { status: 409, error: '확인하는 동안 파일이 변경되었습니다. 다시 동기화해 주세요.' },
    files: ['현재출석.xlsx', '수업.csv', '참여자.csv', '출결.csv', '읽어주세요.txt'],
  },
});
