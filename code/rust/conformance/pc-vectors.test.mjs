// 순수 벡터 적합성 — golden/data/shared/* 와 golden/data/pc/{canonical,config-normalize,install-id,backup/*}.
//   TC_IMPL=js : JS 함수(에이전트·서버·tc-xlsx)를 불러 비교.
//   바이너리   : TC_BIN_VECTORS 훅(pc.md §17) — 없으면 skip(TODO).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { createDecipheriv, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { IMPL, ROOT, readGolden, binVector, agentImport } from './pc-lib.mjs';

const vectorsAvailable = IMPL === 'js' || (IMPL === 'bin' && !!process.env.TC_BIN_VECTORS);
const SKIP = IMPL === null ? 'TC_IMPL=js 또는 TC_BIN_SYNC 가 없다' : !vectorsAvailable ? 'TODO: TC_BIN_VECTORS 훅 없음(바이너리 순수 벡터)' : false;

let J = null;
async function js() {
  if (J) return J;
  const imp = p => import(pathToFileURL(path.join(ROOT, p)).href);
  J = {
    contract: await imp('agent/src/pc/migration/contract.mjs'),
    apply: await imp('agent/src/pc/sync/apply.mjs'),
    rounds: await imp('agent/src/pc/rounds.mjs'),
    submit: await imp('agent/src/pc/analysis/submit.mjs'),
    sched: await imp('agent/src/pc/app/analysis-schedule.mjs'),
    proj: await imp('backend-base/worker/src/analysis-projection.js'),
    cfg: await agentImport('src/pc/app/config.mjs'),
    store: await agentImport('src/pc/store/index.mjs'),
    X: createRequire(import.meta.url)(path.join(ROOT, 'deploy/tc-xlsx.js')),
  };
  return J;
}
/** 벡터 하나를 구현으로 계산. */
async function run(file, fn, input) {
  if (IMPL === 'bin') return binVector(file, fn, input);
  const j = await js();
  const err = f => { try { return f(); } catch (e) { return { error: e.code || e.message }; } };
  switch (fn) {
    case 'hashRows': return { text: j.contract.rowsText(input.rows), hash: j.contract.hashRows(input.rows) };
    case 'handoverHash': return { hash: j.apply.handoverHashOf(input) };
    case 'retentionDatedHash': return { hash: j.apply.retentionDatedHashOf(input) };
    case 'sortHandoverAttendance': return j.apply.sortHandoverAttendance(input.rows);
    case 'sortRetentionAttendance': return j.apply.sortRetentionAttendance(input.rows);
    case 'roundNoOfDate': return j.rounds.roundNoOfDate(input.sessionDate, input.recurrence);
    case 'scheduledOn': return j.X.scheduledOn(input.cls, input.date);
    case 'recentScheduleDates': return j.X.recentScheduleDates(input.cls, input.today, input.count, null);
    case 'scheduleDatesBetween': return j.X.scheduleDatesBetween(input.cls, input.from, input.to, input.cal);
    case 'buildInput': return err(() => j.proj.buildInput(structuredClone(input)));
    case 'dueMonth': return j.sched.dueMonth(new Date(input.now), input.hour);
    case 'kstToday': return j.submit.kstToday(input.nowMs);
    case 'previousMonth': return j.submit.previousMonth(input.today);
    case 'monthEnd': return j.submit.monthEnd(input.month);
    case 'asOfFor': return err(() => j.submit.asOfFor(input.month, input.serverAsOf));
    case 'normalizePcConfig': return j.cfg.normalizePcConfig(input.raw, { file: input.file, env: input.env });
    case 'installId': return `pc-${createHash('sha256').update(`${input.hostname}|${input.institution}|${input.db}`).digest('hex').slice(0, 32)}`;
    case 'canonical': return { canonical: j.store.canonical(input.value), hash: j.store.hashOf(input.value) };
    case 'canonicalizeEvent': return j.store.canonicalizeEvent(input.event);
    case 'hashOf': return { hash: j.store.hashOf(input.value) };
    default: throw new Error(`모르는 fn ${fn}`);
  }
}
const fnOf = (file, v) => v.input?.fn || { 'contract-hash.json': 'hashRows', 'rounds.json': 'roundNoOfDate', 'analysis-build-input.json': 'buildInput', 'config-normalize.json': 'normalizePcConfig', 'install-id.json': 'installId' }[file]
  || (file === 'handover-hash.json' ? (v.name === 'retention-dated-hash' ? 'retentionDatedHash' : 'handoverHash') : null);

const FILES = [['shared', 'contract-hash.json'], ['shared', 'handover-hash.json'], ['shared', 'rounds.json'], ['shared', 'schedule.json'], ['shared', 'analysis-build-input.json'], ['shared', 'analysis-schedule.json'],
  ['pc', 'canonical.json'], ['pc', 'config-normalize.json'], ['pc', 'install-id.json']];
for (const [dir, file] of FILES) {
  test(`벡터 ${dir}/${file}`, { skip: SKIP }, async () => {
    const vs = await readGolden(`${dir}/${file}`);
    assert.ok(vs.length > 0);
    for (const v of vs) {
      const fn = fnOf(file, v);
      const { fn: _drop, ...rest } = v.input || {};
      const input = v.input?.fn ? rest : v.input;
      // canonical 벡터의 value 는 JSON 왕복 — -0 은 0 이 된다(정본 JS 도 같다).
      assert.deepEqual(await run(file, fn, input), v.output, `${file} :: ${v.name}`);
    }
  });
}

test('벡터 pc/backup/aes-gcm.json + 표본 .tcbackup 헤더', { skip: SKIP }, async () => {
  const vs = await readGolden('pc/backup/aes-gcm.json');
  for (const v of vs) {
    if (IMPL === 'bin') { assert.deepEqual(binVector('aes-gcm.json', 'aesGcmEncrypt', v.input), v.output, v.name); continue; }
    const d = createDecipheriv('aes-256-gcm', Buffer.from(v.input.keyB64, 'base64'), Buffer.from(v.input.ivB64, 'base64'));
    d.setAAD(Buffer.from(v.input.aad)); d.setAuthTag(Buffer.from(v.output.tagB64, 'base64'));
    const pt = Buffer.concat([d.update(Buffer.from(v.output.ciphertextB64, 'base64')), d.final()]);
    assert.equal(pt.toString('base64'), v.input.plaintextB64, v.name);
  }
  const exp = await readGolden('pc/backup/sample-expected.json');
  const raw = fs.readFileSync(path.join(ROOT, 'rust/golden/data/pc/backup/sample.tcbackup'), 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(raw)), exp.keyOrder);
  assert.match(raw.slice(0, 1024), /"dbHash":"[0-9a-f]{64}"/, 'markAcked 가 앞 1024바이트에서 dbHash 를 찾는다');
  const names = await readGolden('pc/backup/filename.json');
  for (const n of names) assert.equal(`${n.input.institution}-${n.input.at.replace(/[:.]/g, '-')}.tcbackup`, n.output);
});
