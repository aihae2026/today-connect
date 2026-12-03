// Standalone volatile relay. No DB, request logging, durable queues or body cache.
import express from 'express';
import { timingSafeEqual, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const same = (a, b) => {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};
const tokenOf = req => (req.get('authorization') || '').replace(/^Bearer /, '');
const hash = v => createHash('sha256').update(v).digest('base64');
const here = path.dirname(fileURLToPath(import.meta.url));
export function createRelay({ agents, ttl = 20000 } = {}) {
  if (!agents || !Object.keys(agents).length || Object.entries(agents).some(([slug, token]) => !/^[a-z0-9-]{1,40}$/.test(slug) || typeof token !== 'string' || token.length < 32)) throw new Error('기관별 중계 인증 설정이 필요합니다.');
  const app = express(), stations = new Map(), pending = new Map();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    next();
  });
  app.use(express.json({ limit: '750kb' }));
  const stationAuth = (req, res, next) => {
    if (!Object.hasOwn(agents, req.params.slug) || !same(tokenOf(req), agents[req.params.slug])) return res.status(403).json({ error: 'forbidden' });
    next();
  };
  app.post('/api/relay/:slug/poll', stationAuth, (req, res) => {
    const devices = req.body?.devices;
    if (!Array.isArray(devices) || devices.length > 100 || devices.some(d => typeof d.id !== 'string' || !/^[a-f0-9-]{36}$/.test(d.id) || typeof d.tokenHash !== 'string' || d.tokenHash.length !== 44)) return res.sendStatus(400);
    const slug = req.params.slug;
    stations.set(slug, { seen: Date.now(), devices: new Map(devices.map(d => [d.id, d.tokenHash])) });
    const messages = [];
    for (const entry of pending.values()) {
      if (entry.slug !== slug) continue;
      if (!stations.get(slug).devices.has(entry.envelope.deviceId)) { entry.finish(403, { error: 'revoked' }); continue; }
      if (!entry.delivered) { entry.delivered = true; messages.push(entry.envelope); }
    }
    res.json({ messages });
  });
  app.post('/api/relay/:slug/result', stationAuth, (req, res) => {
    const e = req.body;
    const entry = pending.get(`${req.params.slug}:${e?.requestId}`);
    if (!entry || !validEnvelope(e, req.params.slug, 'response') || e.deviceId !== entry.envelope.deviceId) return res.status(409).json({ error: 'expired' });
    entry.finish(200, e); res.json({ ok: true });
  });
  app.post('/api/relay/:slug/request', (req, res) => {
    const slug = req.params.slug, e = req.body, station = stations.get(slug);
    if (!validEnvelope(e, slug, 'request')) return res.status(400).json({ error: 'invalid' });
    if (!station || Date.now() - station.seen > 5000) return res.status(503).json({ error: '원본 PC가 연결되지 않았습니다. 저장되지 않았습니다.' });
    if (!same(hash(tokenOf(req)), station.devices.get(e.deviceId))) return res.status(403).json({ error: '기기 승인이 필요합니다.' });
    const key = `${slug}:${e.requestId}`;
    if (pending.has(key)) return res.status(409).json({ error: 'duplicate' });
    if (pending.size >= 200 || [...pending.values()].filter(p => p.slug === slug).length >= 20) return res.status(429).json({ error: '잠시 후 다시 시도해 주세요.' });
    let timer;
    const finish = (status, body) => {
      clearTimeout(timer); pending.delete(key);
      if (!res.destroyed && !res.writableEnded) res.status(status).json(body);
    };
    timer = setTimeout(() => finish(504, { error: '저장 결과를 확인하지 못했습니다. 같은 작업으로 재시도해 주세요.' }), Math.min(ttl, e.expiresAt - Date.now()));
    pending.set(key, { slug, envelope: e, delivered: false, finish });
    res.on('close', () => { clearTimeout(timer); pending.delete(key); });
  });
  app.get('/assets/crypto.mjs', (req, res) => res.sendFile(path.join(here, 'crypto.mjs')));
  app.get('/sw.js', (req, res) => res.sendFile(path.join(here, '../../web-local-first/sw.js')));
  app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send({ name: '오늘의연결 기관 업무', short_name: '오늘의연결', start_url: '/', display: 'standalone', background_color: '#f2f6f5', theme_color: '#143e40', icons: [{src:'/assets/icon.svg',sizes:'any',type:'image/svg+xml',purpose:'any'}] }));
  app.get('/', (req, res) => {
    const slugs = Object.keys(agents);
    if (slugs.length === 1) return res.redirect(`/${slugs[0]}`);
    res.type('text/plain').send('기관코드를 포함한 주소로 접속해 주세요.');
  });
  app.use('/assets', express.static(path.join(here, '../../web-local-first'), { etag: false, maxAge: 0 }));
  app.get('/:slug', (req, res) => {
    if (!Object.hasOwn(agents, req.params.slug)) return res.sendStatus(404);
    res.sendFile(path.join(here, '../../web-local-first/web.html'));
  });
  app.use((err, req, res, next) => res.status(400).json({ error: 'invalid request' }));
  return { app, close() { for (const p of [...pending.values()]) p.finish(503, { error: 'offline' }); stations.clear(); }, stats: () => ({ pending: pending.size, stations: stations.size }) };
}
function validEnvelope(e, slug, direction) {
  const fields = ['v','institution','deviceId','requestId','direction','expiresAt','iv','ciphertext'];
  return e && Object.keys(e).length === fields.length && Object.keys(e).every(k => fields.includes(k)) && e.v === 1 && e.institution === slug && e.direction === direction &&
    /^[a-f0-9-]{36}$/.test(e.deviceId) && /^[a-f0-9-]{36}$/.test(e.requestId) && Number.isSafeInteger(e.expiresAt) && e.expiresAt > Date.now() && e.expiresAt <= Date.now() + 60000 &&
    typeof e.iv === 'string' && /^[A-Za-z0-9+/]{16}$/.test(e.iv) && typeof e.ciphertext === 'string' && e.ciphertext.length >= 24 && e.ciphertext.length < 710000 && /^[A-Za-z0-9+/]+=*$/.test(e.ciphertext);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const relay = createRelay({ agents: JSON.parse(process.env.TC_RELAY_AGENTS || '{}') });
  const port = Number(process.env.PORT || 8790);
  const server = relay.app.listen(port, process.env.HOST || '127.0.0.1', () => console.log(`암호화 중계 서버 실행: ${port}`));
  process.on('SIGTERM', () => { relay.close(); server.close(); });
}
