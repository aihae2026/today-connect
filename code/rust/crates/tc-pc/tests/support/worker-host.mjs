// e2e 시험용: 실제 Worker app(backend-base/worker/src/index.js · D1 스텁)을 http 로 띄우고 /__ctl/* 조종 창구를 연다.
// agent/test/pc-e2e.test.mjs 의 startWorker() 와 같은 것 — Rust 시험(tests/app_e2e.rs)이 자식 프로세스로 부른다.
// 첫 줄 stdout 에 {"port":n,"key":"..."} 를 찍는다. 이름은 전부 가짜.
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../../..');   // w15-rust
// 워크트리에 node_modules 가 없으면 이웃 integration 워크트리의 것을 쓴다(읽기만).
const bases = [path.join(ROOT, 'backend-base/worker'), path.join(ROOT, '../integration/backend-base/worker')].filter(b => fs.existsSync(path.join(b, 'node_modules', 'hono')));
if (bases.length) {
  const base = pathToFileURL(path.join(bases[0], 'package.json')).href;
  registerHooks({ resolve(s, c, next) { try { return next(s, c); } catch (e) { if (/^[a-z@]/i.test(s) && !s.startsWith('node:')) return next(s, { ...c, parentURL: base }); throw e; } } });
}
const H = await import(pathToFileURL(path.join(ROOT, 'backend-base/worker/test/pcsync-helpers.mjs')).href);
const { classSnapshot } = await import(pathToFileURL(path.join(ROOT, 'backend-base/worker/src/pc-queries.js')).href);
const { dbFor } = await import(pathToFileURL(path.join(ROOT, 'backend-base/worker/src/db.js')).href);

const S = await H.setup();
const hook = { down: false, before: null };
const race = { orig: null, fired: null };
const BEFORE = {
  'block-push': req => (req.url.startsWith('/api/pc/push') ? { status: 503, body: { ok: false, error: 'push 막음', code: 'TEST_BLOCK' } } : null),
  'reject-c2-push': (req, url, body) => {
    if (!req.url.startsWith('/api/pc/push')) return null;
    const b = JSON.parse(body.toString('utf8'));
    if (!b.ops.some(o => String(o.key).startsWith('c2|'))) return null;
    return { status: 200, body: { ok: true, results: b.ops.map(o => ({ opId: o.opId, status: 'rejected', code: 'TEST_REJECT', error: '시험 거절' })), inbox: { events: [], nextAfter: b.after, headSeq: b.after, queries: [] } } };
  },
};
const ctl = {
  call: async b => { const r = await S.call(b.method, b.path, { auth: b.auth, body: b.body }); return { status: r.status, json: r.json }; },
  seed: async b => { await S.seed(b.slug, b.data); return { ok: true }; },
  approval: async () => (await S.call('POST', '/api/admin/pc-mode/start', { auth: 'adm:sample', body: {} })).json,
  sql: async b => S.insts[b.slug || 'sample'].db._raw.prepare(b.sql).all(...(b.params || [])).map(r => ({ ...r })),
  count: async b => S.count(b.slug, b.table),
  mode: async b => S.getMode(b.slug),
  state: async b => S.state(b.slug),
  hook: async b => { hook.down = !!b.down; hook.before = b.before ? BEFORE[b.before] : null; return { ok: true }; },
  /* done 경합(pc-e2e 둘째 시험): 모드 전환 UPDATE 직전에 웹 개입을 끼워 넣는다. */
  armRace: async b => {
    const orig = S.env.CONTROL.prepare; race.orig = orig; race.fired = null;
    S.env.CONTROL.prepare = sql => {
      const st = orig(sql);
      if (/SET data_mode = 'pc',/.test(sql) && !race.fired) {
        const run = st.run.bind(st), bind = st.bind.bind(st);
        st.bind = (...a) => { bind(...a); return st; };
        st.run = async () => { race.fired = await S.call('POST', '/api/interventions', { auth: 'adm:sample', body: b.body }); return run(); };
      }
      return st;
    };
    return { ok: true };
  },
  disarmRace: async () => { if (race.orig) S.env.CONTROL.prepare = race.orig; return { fired: race.fired ? { status: race.fired.status, json: race.fired.json } : null }; },
  snapshot: async b => { const r = await classSnapshot(S.env, dbFor(S.env, { instId: S.insts.sample.id, slug: 'sample' }).db, S.insts.sample.id, b.classId); return { hash: r.hash, counts: r.counts }; },
};
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const send = (status, j) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(j)); };
  if (req.url.startsWith('/__ctl/')) {
    const name = req.url.slice(7);
    try { return send(200, await ctl[name](body ? JSON.parse(body.toString('utf8')) : {})); } catch (e) { return send(500, { error: e.message }); }
  }
  if (hook.down) return send(503, { ok: false, error: 'down', code: 'DOWN' });
  if (hook.before) { const r = await hook.before(req, req.url, body); if (r) return send(r.status, r.body); }
  const headers = {}; for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : v;
  try {
    const r = await S.app.fetch(new Request('http://worker.local' + req.url, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body }), S.env);
    res.statusCode = r.status; r.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) { send(500, { ok: false, error: e.message }); }
});
server.listen(0, '127.0.0.1', () => { process.stdout.write(JSON.stringify({ port: server.address().port, key: S.insts.sample.key }) + '\n'); });
process.stdin.on('end', () => process.exit(0)); process.stdin.resume();
