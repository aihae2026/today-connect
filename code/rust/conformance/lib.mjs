// sync(server 모드)·local-first 적합성 시험 공용 도구. pc-lib.mjs 의 범용 도구를 재사용한다.
//   TC_IMPL=js           → JS 구현(agent/src/index.mjs · agent/src/local-first/service.mjs)
//   TC_BIN_SYNC=<경로>    → Rust 동기화 실행 파일(`<bin> --config <file> [--once]`)
//   TC_BIN_LOCAL=<경로>   → Rust local-first 실행 파일(env TC_LOCAL_CONFIG·TC_LOCAL_PORT)
//   TC_GOLDEN_WRITE=1    → (JS 전용) 비교 대신 골든을 새로 쓴다 — rust/golden/gen/scenarios.mjs 가 쓴다.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { AGENT, GOLDEN, until, freePort, rawRequest, agentImport, sleep } from './pc-lib.mjs';
export { AGENT, GOLDEN, until, freePort, rawRequest, agentImport, sleep };

const JS = process.env.TC_IMPL === 'js';
export const SYNC_IMPL = JS ? 'js' : process.env.TC_BIN_SYNC ? 'bin' : null;
export const LOCAL_IMPL = JS ? 'js' : process.env.TC_BIN_LOCAL ? 'bin' : null;
export const SKIP_SYNC = SYNC_IMPL ? false : 'TC_IMPL=js 또는 TC_BIN_SYNC 가 없다';
export const SKIP_LOCAL = LOCAL_IMPL ? false : 'TC_IMPL=js 또는 TC_BIN_LOCAL 이 없다';
export const WRITE = JS && process.env.TC_GOLDEN_WRITE === '1';

export const kstDate = (offsetDays = 0) => new Date(Date.now() + 9 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);

/** 시각·난수·임시경로·포트를 자리표시자로 바꾼다(골든 비교용). */
export function normalize(value, { paths = [], ports = [] } = {}) {
  let s = typeof value === 'string' ? value : JSON.stringify(value);
  for (const [p, name] of paths) s = s.split(p).join(name).split(JSON.stringify(p).slice(1, -1)).join(name);
  for (const [p, name] of ports) s = s.split(String(p)).join(name);
  const days = new Map([[kstDate(0), '<D0>'], [kstDate(-1), '<D-1>'], [kstDate(-2), '<D-2>'], [kstDate(-60), '<D-60>']]);
  s = s.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/g, '<TS>');
  s = s.replace(/\d{4}-\d\d-\d\d[T ]\d\d\d\d\d\d\d*Z?/g, '<TS>');
  for (const [d, name] of days) s = s.split(d).join(name);
  s = s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>');
  s = s.replace(/\d{1,4}\. \d{1,2}\. \d{1,2}\. (?:오전|오후) \d{1,2}:\d\d:\d\d/g, '<KO-TIME>');
  return typeof value === 'string' ? s : JSON.parse(s);
}

/** 골든 비교(또는 쓰기). */
export async function golden(rel, actual) {
  const file = path.join(GOLDEN, rel);
  const text = typeof actual === 'string' ? actual : JSON.stringify(actual, null, 1) + '\n';
  if (WRITE) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, text); return; }
  const want = await fs.readFile(file, 'utf8');
  if (typeof actual === 'string') assert.equal(actual, want, `골든 불일치: ${rel}`);
  else assert.deepEqual(actual, JSON.parse(want), `골든 불일치: ${rel}`);
}

export async function tmpRoot(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const real = await fs.realpath(root);
  return real;
}

const readBody = req => new Promise(r => { let b = ''; req.setEncoding('utf8'); req.on('data', c => b += c); req.on('end', () => { try { r(b ? JSON.parse(b) : null); } catch { r(b); } }); });

/** 동기화 서버(가명 출결 API) 가짜. routes: { 'GET /api/x': (req,u,body,st)=>[status, json] } */
export async function fakeApi(t, routes) {
  const st = { requests: [] };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const body = await readBody(req);
    st.requests.push({ method: req.method, path: u.pathname, query: Object.fromEntries(u.searchParams), auth: req.headers.authorization || null, contentType: req.headers['content-type'] || null, body });
    const h = routes[`${req.method} ${u.pathname}`];
    const [code, json] = h ? await h(req, u, body, st) : [404, { ok: false, error: 'no route' }];
    res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(json));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => { server.closeAllConnections?.(); server.close(r); }));
  return { st, base: `http://127.0.0.1:${server.address().port}`, port: server.address().port };
}

/** 프로세스 띄우기. kind: 'sync' | 'local' */
export async function spawnImpl(t, kind, { args = [], env = {}, cwd, waitFor = null } = {}) {
  const impl = kind === 'sync' ? SYNC_IMPL : LOCAL_IMPL;
  const entry = kind === 'sync' ? 'src/index.mjs' : 'src/local-first/service.mjs';
  const cmd = impl === 'js' ? process.execPath : kind === 'sync' ? process.env.TC_BIN_SYNC : process.env.TC_BIN_LOCAL;
  const argv = impl === 'js' ? [path.join(AGENT, entry), ...args] : args;
  const child = spawn(cmd, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TC_CONFIG: '', TC_LOCAL_CONFIG: '', TC_LOCAL_PORT: '', ...env } });
  let buf = '';
  child.stdout.on('data', d => buf += d); child.stderr.on('data', d => buf += d);
  const exit = new Promise(r => child.once('exit', (code, sig) => r({ code, sig })));
  t.after(async () => { if (child.exitCode == null && child.signalCode == null) { child.kill('SIGKILL'); await exit; } });
  if (waitFor) await Promise.race([
    until(() => buf.includes(waitFor), { what: `기동 문구(${waitFor})\n${buf}`, timeout: 20000 }),
    exit.then(e => { throw new Error(`기동 전 종료 ${JSON.stringify(e)}\n${buf}`); })]);
  return { child, exit, out: () => buf };
}

/** 같은 출처 fetch 도우미(POST 는 Origin 을 붙인다). */
export function client(port, host = `127.0.0.1:${port}`) {
  return async (p, body, headers = {}) => {
    const init = body === undefined ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://${host}`, ...headers }, body: JSON.stringify(body) };
    const r = await fetch(`http://127.0.0.1:${port}${p}`, init);
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
}
