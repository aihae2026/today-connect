// PC 원본 모드 적합성 시험 공용 도구 (rust/spec/pc.md §17).
//   TC_IMPL=js           → node agent/src/index.mjs --config <file>
//   TC_BIN_SYNC=<bin>    → <bin> --config <file>   (PC 모드는 같은 바이너리, 설정 mode:"pc")
//   TC_BIN_VECTORS=<cmd> → 순수 벡터 훅(바이너리 모드): `<cmd> <vector-file>` stdin {"fn","input"} → stdout output JSON (예: "<tc-sync> --vector")
//   local-first 벡터는 TC_BIN_LOCAL --vector <file> 로 간다(binVector kind 'local').
// 데이터는 전부 가짜(홍길동류·010-0000-xxxx). 실서버에 닿지 않는다.
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');            // w15-rust
export const AGENT = path.join(ROOT, 'agent');
export const GOLDEN = path.join(ROOT, 'rust/golden/data');
export const IMPL = process.env.TC_IMPL === 'js' ? 'js' : process.env.TC_BIN_SYNC ? 'bin' : null;
export const SKIP = IMPL ? false : 'TC_IMPL=js 또는 TC_BIN_SYNC 가 없다';
export const agentImport = rel => import(pathToFileURL(path.join(AGENT, rel)).href);
export const readGolden = async rel => JSON.parse(await fs.readFile(path.join(GOLDEN, rel), 'utf8'));

export const SYNC_KEY = 'tcsync_conformance_fake_key';
export const ORIGIN = 'https://inst.example.invalid';
export const SLUG = 'inst-a';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(fn, { timeout = 15000, step = 40, what = '조건' } = {}) {
  const end = Date.now() + timeout;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`${what} 기다리다 시간 초과`); await sleep(step); }
}
export async function freePort() {
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
}

/** 부록 C 모양 가짜 동기화 서버(inbox·ack·push·reply·retention·analysis). st 로 들여다본다. */
export async function fakeSyncServer(t, { syncKey = SYNC_KEY } = {}) {
  const st = { seq: 0, events: [], acks: [], pushes: [], requests: [], headers: [], waiters: [] };
  const json = (res, code, body) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
  const read = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(b ? JSON.parse(b) : {}); } catch { r({}); } }); });
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    st.requests.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams) }); st.headers.push(req.headers);
    if (req.headers.authorization !== `Bearer ${syncKey}`) return json(res, 401, { ok: false, error: 'key', code: 'SYNC_KEY' });
    if (st.ipBlock) return json(res, 403, { ok: false, code: 'IP_NOT_ALLOWED', error: '허용되지 않은 접속 IP 입니다.' });
    if (u.pathname === '/api/pc/inbox') {
      const after = Number(u.searchParams.get('after')), wait = Number(u.searchParams.get('wait'));
      const pick = () => st.events.filter(e => e.seq > after);
      if (!pick().length && wait > 0) await new Promise(r => { const tm = setTimeout(r, 300); st.waiters.push(() => { clearTimeout(tm); r(); }); });
      const evs = pick();
      return json(res, 200, { ok: true, events: evs, nextAfter: evs.length ? evs.at(-1).seq : after, headSeq: st.seq, queries: [] });
    }
    if (u.pathname === '/api/pc/ack') { const b = await read(req); st.acks.push(b); return json(res, 200, { ok: true, lastAckSeq: b.upTo }); }
    if (u.pathname === '/api/pc/push') {
      const b = await read(req); st.pushes.push(b);
      return json(res, 200, { ok: true, results: (b.ops || []).map(o => ({ opId: o.opId, status: 'applied', serverRev: 5 })), inbox: { events: [], nextAfter: b.after, headSeq: st.seq } });
    }
    if (u.pathname === '/api/pc/reply') { await read(req); return json(res, 200, { ok: true }); }
    if (u.pathname === '/api/pc/retention/proposal') return json(res, 200, { ok: true, proposalId: null, buckets: [] });
    if (u.pathname === '/api/pc/analysis/context') return json(res, 503, { ok: false, error: '시험 서버', code: 'ANALYSIS_DOWN' });
    return json(res, 404, { ok: false, error: 'no route', code: 'NOT_FOUND' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r); }));
  const add = (kind, key, payload = {}, extra = {}) => { const seq = ++st.seq; st.events.push({ seq, opId: `op-${seq}`, kind, key, payload, origin: 'web', createdAt: '2026-10-01T00:00:00.000Z', ...extra }); for (const w of st.waiters.splice(0)) w(); return seq; };
  return { st, base: `http://127.0.0.1:${server.address().port}`, add };
}

/** 가짜 원본 DB(JS 저장소로 만든다 — SQLite 파일 자체가 계약). */
export async function seedDb(db, { bootstrapped = true, installId = null, excelExtras = false } = {}) {
  const { openStore } = await agentImport('src/pc/store/index.mjs');
  const st = openStore(db, SLUG);
  st.putTerms({ terms: [{ id: 't1', name: '가짜학기', start: '2026-01-01', end: '2099-12-31', breaks: [] }], classOverrides: {} });
  st.upsertClass({ id: 'k1', name: '가짜 노래교실', day: '월', recurrence: 'weekly', time: '10:00', place: '1층', tch: '강사A', mgr: '담당B', cap: 10 }, { source: 'bootstrap' });
  st.upsertMember({ memberNo: '90001', name: '홍길동', phone: '010-0000-0001' }, { source: 'bootstrap' });
  st.upsertMember({ memberNo: '90002', name: '김가짜', phone: '010-0000-0002' }, { source: 'bootstrap' });
  st.upsertEnrollment({ classId: 'k1', memberNo: '90001', status: 'active' }, { source: 'bootstrap', effective: '2026-01-01' });
  st.upsertEnrollment({ classId: 'k1', memberNo: '90002', status: 'active' }, { source: 'bootstrap', effective: '2026-01-01' });
  st.setAttendance({ classId: 'k1', memberNo: '90001', sessionDate: '2026-09-07', roundNo: 36, status: '출석', recordedBy: 'b' }, { source: 'bootstrap' });
  st.setAttendance({ classId: 'k1', memberNo: '90002', sessionDate: '2026-09-07', roundNo: 36, status: '결석', recordedBy: 'b' }, { source: 'bootstrap' });
  if (excelExtras) { // 골든 excel/* 와 같은 표본(수식 주입 방어·따옴표 칸)
    st.upsertMember({ memberNo: '90003', name: '=SUM(A1)', phone: '010-0000-0003' }, { source: 'bootstrap' });
    st.upsertEnrollment({ classId: 'k1', memberNo: '90003', status: 'active' }, { source: 'bootstrap', effective: '2026-01-01' });
    st.upsertClass({ id: 'k2', name: '가짜 "체조", 교실', day: '수', recurrence: 'weekly', time: '14:00', place: '', tch: '', mgr: '', cap: null }, { source: 'bootstrap' });
  }
  if (installId) st.setMeta('pc_install_id', installId);
  if (bootstrapped) st.setMeta('bootstrap_at', '2026-10-01T00:00:00Z');
  st.close();
}

/** 임시 루트 + 설정 파일 (+ 원본 DB). */
export async function fixture(t, { server = null, createDb = true, bootstrapped = true, excelExtras = false, confPatch = {}, raw = null } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pc-conf-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const db = path.join(root, '원본', `${SLUG}.sqlite`);
  const conf = raw ?? { mode: 'pc', institution: SLUG, institutionName: '가짜기관', db, server: server?.base || 'http://127.0.0.1:9', syncKey: SYNC_KEY,
    backupDirectory: path.join(root, '백업'), excelDirectory: path.join(root, '엑셀'), webOrigin: `${ORIGIN}/${SLUG}`, port: await freePort(), ...confPatch };
  const file = path.join(root, 'config.json');
  await fs.writeFile(file, typeof conf === 'string' ? conf : JSON.stringify(conf));
  if (createDb) await seedDb(db, { bootstrapped, excelExtras });
  return { root, db, file, conf, home: path.join(root, 'home') };
}

/** 구현을 띄운다. 반환 { child, out(), exit, base, api, bridge }. */
export async function launch(t, f, { args = [], waitFor = '담당자 화면', env = {} } = {}) {
  await fs.mkdir(f.home, { recursive: true });
  const cmd = IMPL === 'js' ? process.execPath : process.env.TC_BIN_SYNC;
  const argv = IMPL === 'js' ? [path.join(AGENT, 'src/index.mjs'), '--config', f.file, ...args] : ['--config', f.file, ...args];
  const child = spawn(cmd, argv, { cwd: f.root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: f.home, USERPROFILE: f.home, TC_SYNC_KEY: '', TC_CONFIG: '', ...env } });
  let buf = '';
  child.stdout.on('data', d => buf += d); child.stderr.on('data', d => buf += d);
  const exit = new Promise(r => child.once('exit', (code, sig) => r({ code, sig })));
  t.after(async () => { if (child.exitCode == null && child.signalCode == null) { child.kill('SIGKILL'); await exit; } });
  const out = () => buf;
  if (waitFor) await Promise.race([until(() => buf.includes(waitFor), { what: `기동 문구(${waitFor})\n${buf}`, timeout: 20000 }), exit.then(e => { throw new Error(`기동 전 종료 ${JSON.stringify(e)}\n${buf}`); })]);
  const port = typeof f.conf === 'object' ? f.conf.port : null;
  const base = `http://127.0.0.1:${port}`;
  /* 화면 세션(rust/crates/tc-pc/src/app/session.rs · agent/src/pc/app/session.mjs): 같은 계정의 스크립트처럼
     설정 파일 옆 pc-session.key 를 X-TC-Local-Key 로 싣고, POST 는 브라우저처럼 Origin 을 싣는다. headers 로 덮어쓸 수 있다. */
  const key = () => { try { return readFileSync(path.join(path.dirname(f.file), 'pc-session.key'), 'utf8').trim(); } catch { return ''; } };
  const api = async (p, body, headers = {}) => {
    headers = { 'x-tc-local-key': key(), ...headers };
    const r = await fetch(base + p, body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body: JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* 텍스트 */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  return { child, out, exit, base, api, port, key };
}

/** 원시 HTTP(Host·Origin 헤더를 마음대로) — fetch 는 Host 를 못 바꾼다. */
export function rawRequest(port, { method = 'GET', path: p = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers, setHost: !('host' in Object.fromEntries(Object.keys(headers).map(k => [k.toLowerCase(), 1]))) }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', c => b += c);
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, text: b, body: json }); });
    });
    req.on('error', reject);
    if (body != null) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
}

/** 바이너리 모드 순수 벡터 훅. 없으면 null.
 *  kind 'local' → `TC_BIN_LOCAL --vector <file>`(local-first 벡터는 local-first 실행 파일이 계산한다)
 *  그 밖     → TC_BIN_VECTORS(= `<tc-sync> --vector`; sync·PC·shared 벡터) */
export function binVector(file, fn, input, kind = 'sync') {
  const local = kind === 'local';
  const cmd = local ? process.env.TC_BIN_LOCAL : process.env.TC_BIN_VECTORS;
  if (!cmd) return null;
  const r = local
    ? spawnSync(cmd, ['--vector', file], { input: JSON.stringify({ fn, input }) + '\n', encoding: 'utf8' })
    : spawnSync(cmd, [file], { input: JSON.stringify({ fn, input }) + '\n', encoding: 'utf8', shell: true });
  if (r.status !== 0) throw new Error(`${local ? 'TC_BIN_LOCAL --vector' : 'TC_BIN_VECTORS'} 실패(${r.status}): ${r.stderr}`);
  return JSON.parse(r.stdout);
}
