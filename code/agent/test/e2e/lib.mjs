// 종단 시험 공용(verifier-3 e3 를 편입, 2026-10-14): 실제 Worker(Hono app + D1 스텁 node:sqlite)를 node:http 로 띄우고 실제 PC 앱을 붙인다.
// ok() 는 node:test 의 assert 로 던진다(첫 실패에서 그 시나리오가 멈춘다). 실서버·실 D1 에는 붙지 않는다.
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
globalThis.__TC_PC_POLL_MS__ = 30;
globalThis.__TC_PC_QUERY_WAIT_MS__ = 3000;
globalThis.__TC_PC_QUERY_TICK_MS__ = 20;

const H = await import(ROOT + '/backend-base/worker/test/pcsync-helpers.mjs');
export const { kst, TODAY } = H;

export const ok = (label, cond, detail = '') => { assert.ok(cond, label + (detail === '' ? '' : '  → ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600))); return true; };
export const section = () => {};
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(fn, { timeout = 10000, step = 50, what = '조건' } = {}) {
  const end = Date.now() + timeout;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return null; await sleep(step); }
}
export async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; }

/** 실제 Worker 를 http 로. hook.down=true 면 503 으로 끊긴다(장애 흉내), hook.drop=true 면 소켓 파괴. */
export async function startWorker() {
  const S = await H.setup();
  const hook = { down: false, drop: false, log: [], before: null };
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const url = 'http://worker.local' + req.url;
    hook.log.push({ m: req.method, p: req.url.split('?')[0], q: req.url.split('?')[1] || '', at: Date.now() });
    if (hook.drop) { req.socket.destroy(); return; }
    if (hook.down) { res.statusCode = 503; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ ok: false, error: 'down', code: 'DOWN' })); return; }
    if (hook.before) { const r = await hook.before(req, url, body); if (r) { res.statusCode = r.status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(r.body)); return; } }
    const headers = {}; for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : v;
    try {
      const r = await S.app.fetch(new Request(url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), S.env);
      if (hook.dropAfter && hook.dropAfter(req)) { req.socket.destroy(); return; }
      /* 옛 서버 흉내 — push 결과에서 appliedAtSeq 를 뺀다(하위호환 확인용) */
      if (hook.strip && req.url.startsWith('/api/pc/push') && r.status === 200) { const j = await r.json(); for (const x of j.results || []) delete x.appliedAtSeq; res.statusCode = 200; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(j)); return; }
      res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v));
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch (e) { res.statusCode = 500; res.end(JSON.stringify({ ok: false, error: e.message })); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise(r => { server.closeAllConnections?.(); server.close(r); });
  return { ...S, base, server, hook, close };
}

export async function runCli(args, { env = {} } = {}) {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [ROOT + '/agent/scripts/migrate-to-pc-original.mjs', ...args], { env: { ...process.env, ...env }, cwd: ROOT + '/agent' });
    const killer = setTimeout(() => p.kill('SIGKILL'), 120e3); p.on('close', () => clearTimeout(killer));
    let out = '', err = '';
    p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
    p.on('close', code => { let json = null; try { json = JSON.parse(out); } catch { /* */ } resolve({ code, out, err, json }); });
  });
}

export async function tmpRoot(tag = 'e2e') { return fs.mkdtemp(path.join(os.tmpdir(), `v3-${tag}-`)); }
