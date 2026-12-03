import express from 'express';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { backup } from 'node:sqlite';
import { LocalDatabase, CommandError } from './database.mjs';
import pkg from '../../package.json' with { type: 'json' };
import { open, seal, randomKey, digest, id } from './crypto.mjs';
import { restrictToCurrentUser } from './acl.mjs';
import { createAuth, keyFileFor, readKey, launchUrl, setCookieValue, KEY_HEADER, AUTH_REQUIRED, LAUNCH_INVALID } from './session.mjs';
import { quietSqliteExperimentalWarning } from '../quiet-sqlite-warning.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const defaultWebRoot = process.pkg ? path.join(path.dirname(process.execPath), 'web-local-first') : path.join(root, '../../web-local-first');
const SETTINGS_DIR = '.todaysconnection-local';

// Windows 는 백신·OneDrive·검색 인덱서가 대상 파일을 잠깐 잡고 있으면 rename 이 EPERM/EBUSY/EACCES 로 실패한다.
// 그런 일시 오류만 짧게 물러섰다 다시 시도한다(그 밖의 오류는 즉시 그대로 던진다).
const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);
export async function renameWithRetry(from, to, { rename = fs.rename, delays = [50, 100, 200, 400, 800] } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await rename(from, to); }
    catch (e) {
      if (!TRANSIENT.has(e?.code) || attempt >= delays.length) throw e;
      await new Promise(r => setTimeout(r, delays[attempt]));
    }
  }
}
async function save(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${id()}.tmp`;
  try { await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' }); await renameWithRetry(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}
// 같은 폴더인지 비교. Windows 경로는 대소문자를 구분하지 않으므로 win32 규칙으로 정규화해 비교한다.
export function samePath(a, b, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = v => { let r = p.resolve(String(v)); if (r.length > p.parse(r).root.length) r = r.replace(/[\\/]+$/, ''); return platform === 'win32' ? r.toLowerCase() : r; };
  return norm(a) === norm(b);
}
// 사용자에게 돌려줄 오류 문구. 의도적으로 만든 안내(CommandError·코드 없는 Error)만 그대로 보이고,
// 파일 시스템·SQLite 등 시스템 오류는 절대경로가 섞일 수 있으므로 일반 문구로 바꾼다.
export function publicError(err) {
  if (err instanceof CommandError) return err.message;
  if (err instanceof Error && !err.code && !err.syscall && !err.path && !err.type) return err.message;
  if (err?.syscall) return '폴더를 만들거나 열 수 없습니다. 경로와 쓰기 권한을 확인해 주세요.';
  return '설정·경로·입력값을 확인해 주세요.';
}
export async function createLocalService({ configFile = path.join(os.homedir(), SETTINGS_DIR, 'settings.json'), fetchImpl = fetch, webRoot = defaultWebRoot, protect = restrictToCurrentUser, protectKey = restrictToCurrentUser } = {}) {
  let config;
  try { config = JSON.parse(await fs.readFile(configFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error('설정 파일을 확인해 주세요.'); }
  let database = config ? new LocalDatabase(config.databasePath, config.institution) : null;
  let online = false, lastError = null, stopped = false, timer, inFlight = false;
  let backupTimer, backupTask = null, backupState = { at: null, error: null }, configurationTask = Promise.resolve();
  let permissionWarning = null;
  // 다른 OS 계정 차단(session.mjs): 켤 때마다 소유자 전용 열쇠 파일을 새로 만든다(이전 세션·토큰은 모두 무효).
  const auth = await createAuth(keyFileFor(configFile), { protect: protectKey });
  if (auth.warning) console.warn(`[권한] ${auth.warning}`);
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const allowed = [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];
    if (!allowed.includes(req.get('host')) || (req.get('origin') && req.get('origin') !== `http://${req.get('host')}`)) return res.sendStatus(403);
    if (req.method !== 'GET' && req.get('origin') !== `http://${req.get('host')}`) return res.sendStatus(403);
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });
  // /api/* 는 이 계정의 세션 쿠키 또는 열쇠 헤더가 있어야 한다. Host·Origin 검사 다음, 본문을 읽기 전에 거른다.
  app.use((req, res, next) => {
    req.authed = auth.check(req.get('cookie'), req.get(KEY_HEADER));
    const p = req.path.toLowerCase().replace(/(.)\/$/, '$1');
    const isApi = p === '/api' || p.startsWith('/api/');
    if (isApi && !req.authed && !(p === '/api/status' && ['GET', 'HEAD'].includes(req.method))) return res.status(401).json({ error: AUTH_REQUIRED });
    next();
  });
  app.get('/launch', (req, res) => {
    const sid = typeof req.query.t === 'string' ? auth.redeem(req.query.t) : null;
    if (!sid) return res.status(401).type('text/plain; charset=utf-8').send(LAUNCH_INVALID);
    res.set('Set-Cookie', setCookieValue(sid)).redirect(303, '/');
  });
  app.use(express.json({ limit: '32kb' }));
  const guarded = fn => (req, res, next) => {
    if (req.method === 'GET') return Promise.resolve().then(() => fn(req, res)).catch(next);
    const task = configurationTask.then(() => fn(req,res));
    configurationTask = task.catch(() => {}); task.catch(next);
  };
  // 세션 없는 상태 확인: 실행 중인지·설정됐는지만(설치 스크립트 기동 대기·중복 실행 판별용).
  app.get('/api/status', (req, res, next) => req.authed ? next() : res.json({ configured: !!config, authenticated: false, devices: [] }));
  app.get('/api/status', (req, res) => res.json({ configured: !!config, online, error: lastError,
    institution: config?.institution, databasePath: config?.databasePath, backupDirectory: config?.backupDirectory, backup: backupState,
    webUrl: config ? `${config.relayUrl}/${config.institution}` : null, permissionWarning,
    devices: (config?.devices || []).map(({ key, relayToken, ...d }) => d) }));
  app.post('/api/setup', guarded(async (req, res) => {
    if (config) throw new Error('기존 설정은 유지됩니다. 위치 변경은 서비스 종료 후 이관 절차를 이용해 주세요.');
    const { institution, relayUrl, agentToken, databaseDirectory, backupDirectory = '' } = req.body;
    if (!/^[a-z0-9-]{1,40}$/.test(institution) || typeof agentToken !== 'string' || agentToken.length < 32) throw new Error('기관코드와 중계 연결키를 확인해 주세요.');
    let url;
    try { url = new URL(String(relayUrl || '').trim()); } catch { throw new Error('중계 서버 주소를 https://로 시작하는 전체 주소로 입력해 주세요.'); }
    // 기관 화면 주소(https://중계주소/<기관코드>)를 붙여 넣어도 받되, 저장은 origin 만 한다(relayPost·webUrl·페어링이 경로를 직접 붙인다).
    if (url.username || url.password || url.search || url.hash || !['/', `/${institution}`, `/${institution}/`].includes(url.pathname) || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1'].includes(url.hostname)))) throw new Error('중계 서버 주소는 https://중계주소 또는 https://중계주소/<기관코드> 형식으로 입력해 주세요.');
    if (typeof databaseDirectory !== 'string' || !path.isAbsolute(databaseDirectory) || (backupDirectory && !path.isAbsolute(backupDirectory))) throw new Error('폴더의 전체 경로를 입력해 주세요.');
    if (backupDirectory && samePath(backupDirectory, databaseDirectory)) throw new Error('백업 폴더는 운영 DB와 다른 폴더를 선택해 주세요.');
    const databasePath = path.join(databaseDirectory, 'institution.sqlite');
    const databaseDirectoryExisted = await fs.stat(databaseDirectory).then(() => true, () => false);
    const db = new LocalDatabase(databasePath, institution);
    const next = { institution, relayUrl: url.origin, agentToken, databasePath, backupDirectory, backupKey: randomKey(), devices: [] };
    try { await save(configFile, next); } catch (e) { db.close(); throw e; }
    database = db; config = next;
    permissionWarning = await protectFiles(databaseDirectory, databaseDirectoryExisted, databasePath);
    res.json({ ok: true, ...(permissionWarning ? { warning: permissionWarning } : {}) });
  }));
  // Windows: 설정 폴더와 원본 DB 를 현재 사용자(+SYSTEM) 전용으로 좁힌다. 실패해도 서비스는 계속하고 경고만 남긴다.
  //  - 설정 폴더는 기본 위치(사용자 홈의 .todaysconnection-local)일 때만 폴더째 잠근다(다른 위치는 파일만).
  //  - 운영 DB 는 이번 설정에서 새로 만든 폴더면 폴더째, 이미 있던 폴더면 DB 파일만 잠근다
  //    (기존 폴더에는 다른 사람의 자료가 있을 수 있으므로 그 폴더 권한은 바꾸지 않는다).
  async function protectFiles(databaseDirectory, databaseDirectoryExisted, databasePath) {
    const warnings = [];
    const settingsDir = path.dirname(configFile);
    const results = [
      path.basename(settingsDir) === SETTINGS_DIR ? await protect(settingsDir, { folder: true }) : await protect(configFile, { folder: false }),
      databaseDirectoryExisted ? await protect(databasePath, { folder: false }) : await protect(databaseDirectory, { folder: true }),
    ];
    for (const r of results) if (r?.warning && !warnings.includes(r.warning)) warnings.push(r.warning);
    if (warnings.length) console.warn(`[권한] ${warnings.join(' ')}`);
    return warnings.join(' ') || null;
  }
  app.post('/api/devices', guarded(async (req, res) => {
    if (!config) throw new Error('기관을 먼저 연결해 주세요.');
    const { role, programs = [] } = req.body;
    if (!['admin','teacher'].includes(role) || !Array.isArray(programs) || programs.some(p => typeof p !== 'string' || p.length > 200) || (role === 'teacher' && !programs.length) || config.devices.length >= 100) throw new Error('기기 역할과 프로그램 권한을 확인해 주세요.');
    const device = { id: id(), role, programs: [...new Set(programs)], key: randomKey(), relayToken: randomKey() };
    const next = { ...config, devices: [...config.devices, device] };
    await save(configFile, next); config = next;
    res.json({ pairing: JSON.stringify({ v: 1, institution: config.institution, relayUrl: config.relayUrl, deviceId: device.id, role: device.role, key: device.key, relayToken: device.relayToken }) });
  }));
  app.post('/api/devices/revoke', guarded(async (req, res) => {
    if (!config) throw new Error('기관 설정이 필요합니다.');
    const next = { ...config, devices: config.devices.filter(d => d.id !== req.body.id) };
    await save(configFile, next); config = next; res.json({ ok: true });
  }));
  app.get('/api/view', guarded(async (req, res) => {
    if (!database) throw new Error('기관 설정이 필요합니다.');
    const action = req.query.action || 'catalog.read';
    res.json(database.read(action, req.query, { role: 'admin' }, { history: true }));
  }));
  app.post('/api/backup', guarded(async (req, res) => {
    res.json(await makeBackup());
  }));
  function makeBackup() {
    if (backupTask) return backupTask;
    backupTask = writeBackup().finally(() => { backupTask = null; });
    return backupTask;
  }
  async function writeBackup() {
    if (!database || !config.backupDirectory) throw new Error('백업 폴더를 먼저 지정해 주세요.');
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-backup-'));
    try {
      const file = path.join(scratch, 'snapshot.sqlite');
      await backup(database.db, file); await fs.chmod(file, 0o600);
      // Backup uses its own key, never a browser pairing key.
      const { createCipheriv, randomBytes } = await import('node:crypto');
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', Buffer.from(config.backupKey, 'base64'), iv);
      cipher.setAAD(Buffer.from(`tc-backup-v1:${config.institution}`));
      const bytes = await fs.readFile(file);
      const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
      await fs.mkdir(config.backupDirectory, { recursive: true });
      const target = path.join(config.backupDirectory, `${config.institution}-${Date.now()}.tcbackup`);
      await save(target, { v: 1, institution: config.institution, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: encrypted.toString('base64') });
      backupState = { at: new Date().toISOString(), error: null };
      return { ok: true, path: target, message: '암호화 사본 생성 완료. 클라우드 업로드 완료 여부는 클라우드 앱에서 확인하세요.' };
    } finally { await fs.rm(scratch, { recursive: true, force: true }); }
  }
  function scheduleBackup() {
    if (!config?.backupDirectory) return;
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => { makeBackup().catch(() => { backupState.error = '백업 폴더의 연결·권한을 확인해 주세요.'; }); }, 2000);
    backupTimer.unref();
  }
  // root 옵션을 써서 설치 경로(상위 폴더 이름에 . 이 있어도)와 무관하게 화면 파일만 보낸다. 실패해도 경로를 노출하지 않는다.
  const screenMissing = '화면 파일을 찾지 못했습니다. 프로그램 폴더의 web-local-first 폴더가 실행 파일 옆에 있는지 확인해 주세요.';
  app.get('/', (req, res) => res.sendFile('local.html', { root: webRoot, dotfiles: 'allow' }, err => { if (err && !res.headersSent) res.status(500).json({ error: screenMissing }); }));
  app.use('/assets', express.static(webRoot, { etag: false }));
  app.use((err, req, res, next) => res.status(400).json({ error: publicError(err) }));

  async function relayPost(endpoint, body) {
    const response = await fetchImpl(`${config.relayUrl}/api/relay/${config.institution}/${endpoint}`, {
      method: 'POST', headers: { Authorization: `Bearer ${config.agentToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000), redirect: 'error',
    });
    if (!response.ok) throw new Error('relay unavailable');
    return response.json();
  }
  async function tick() {
    if (stopped || !config || inFlight) return;
    inFlight = true;
    try {
      const devices = await Promise.all(config.devices.map(async d => ({ id: d.id, tokenHash: await digest(d.relayToken) })));
      const { messages } = await relayPost('poll', { devices }); online = true; lastError = null;
      if (!Array.isArray(messages) || messages.length > 20) throw new Error('invalid relay');
      for (const envelope of messages) {
        const device = config.devices.find(d => d.id === envelope.deviceId);
        if (!device) continue;
        let command;
        try { command = await open(device.key, envelope, { institution: config.institution, deviceId: device.id, direction: 'request' }); } catch { continue; }
        if (!config.devices.some(d => d.id === device.id)) continue;
        let result;
        try { result = { ok: true, data: database.execute(command, device) }; if (result.data.status === 'committed') scheduleBackup(); }
        catch (e) { result = { ok: false, code: e instanceof CommandError ? e.code : 'invalid', error: e instanceof CommandError ? e.message : '요청을 처리하지 못했습니다.' }; }
        const response = await seal(device.key, { institution: config.institution, deviceId: device.id, requestId: envelope.requestId, direction: 'response', expiresAt: Date.now() + 30000 }, result);
        await relayPost('result', response).catch(() => {});
      }
    } catch { online = false; lastError = '중계 서버 연결을 확인해 주세요.'; }
    finally { inFlight = false; }
  }
  timer = setInterval(tick, 750); timer.unref();
  return { app, tick, keyFile: auth.keyFile, get database() { return database; }, async close() { stopped = true; clearInterval(timer); clearTimeout(backupTimer); while (inFlight) await new Promise(r => setTimeout(r, 20)); clearTimeout(backupTimer); await configurationTask; if (backupTask) await backupTask.catch(() => {}); database?.close(); } };
}
// 기본 브라우저로 주소를 연다(실패해도 무시 — 사용자가 직접 열 수 있다).
export function openBrowserDefault(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  const [cmd, args] = platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { const child = spawnImpl(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); child.on?.('error', () => {}); child.unref?.(); } catch {}
}

/**
 * 서비스를 띄운다. 이미 같은 포트에서 오늘의연결 로컬 서비스가 돌고 있으면 새로 띄우지 않고(안내 + open 이면 브라우저만 연다) 정상 종료한다.
 * @returns {Promise<{ alreadyRunning?: true, error?: string, server?: import('node:http').Server, service?: object, url?: string, shutdown?: () => Promise<void> }>}
 */
export async function startLocalService({ port = Number(process.env.TC_LOCAL_PORT || 8789), configFile = process.env.TC_LOCAL_CONFIG || undefined, open = false, openBrowser = openBrowserDefault, log = console, signals = false, serviceOptions = {} } = {}) {
  // 화면 주소는 127.0.0.1 로 고정한다. localhost 는 브라우저가 [::1] 을 먼저 시도하므로, 다른 OS 계정이 [::1]:<포트> 를
  // 선점하면 1회용 실행 토큰을 가로챌 수 있다(쿠키도 127.0.0.1 호스트에만 붙는다).
  const url = `http://127.0.0.1:${port}`;
  const isOurs = async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return false;
      const j = await r.json();
      return !!j && typeof j.configured === 'boolean';
    } catch { return false; }
  };
  const keyFile = keyFileFor(configFile || path.join(os.homedir(), SETTINGS_DIR, 'settings.json'));
  // 이미 실행 중이면 그 서비스의 열쇠(같은 OS 계정만 읽을 수 있다)로 1회용 실행 토큰을 만들어 연다.
  const already = () => { log.log(`오늘의연결 로컬 DB가 이미 실행 중입니다. 화면 주소: ${url}`); if (open) openBrowser(launchUrl(url, readKey(keyFile))); return { alreadyRunning: true, url }; };
  if (await isOurs()) return already();
  let service;
  try { service = await createLocalService({ ...(configFile ? { configFile } : {}), ...serviceOptions }); }
  catch { log.error('로컬 DB를 열지 못했습니다. 설정·경로·실행 환경을 확인해 주세요.'); return { error: 'open_failed' }; }
  const server = http.createServer(service.app);
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
  } catch (e) {
    await service.close().catch(() => {});
    if (e?.code === 'EADDRINUSE') {
      if (await isOurs()) return already();
      log.error(`포트 ${port}을(를) 다른 프로그램이 사용하고 있어 시작하지 못했습니다. 그 프로그램을 종료하거나 PC를 다시 시작한 뒤 다시 실행해 주세요.`);
      return { error: 'port_in_use' };
    }
    log.error('로컬 서비스를 시작하지 못했습니다. PC를 다시 시작한 뒤 다시 실행해 주세요.');
    return { error: 'listen_failed' };
  }
  // [::1]:<포트> 도 함께 잡아 다른 계정이 그 자리를 선점하지 못하게 한다(주소창에 localhost 를 직접 쳐도 이 서비스로 온다).
  // IPv6 가 없거나 이미 다른 프로그램이 잡았으면 안내만 남기고 계속한다 — 화면 주소는 127.0.0.1 이라 영향이 없다.
  const server6 = await listenIpv6(http.createServer(service.app), server.address().port, log);
  let closing = null;
  const shutdown = () => closing ??= (async () => {
    try { await service.close(); } catch {}
    await Promise.all([server, server6].filter(Boolean).map(s => new Promise(r => { s.close(() => r()); s.closeAllConnections?.(); })));
  })();
  if (signals) {
    // Windows 는 SIGTERM 을 보내지 않는다. 콘솔 창 닫기 = SIGHUP, Ctrl+C = SIGINT, Ctrl+Break = SIGBREAK.
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
      try { process.on(sig, () => { shutdown().finally(() => process.exit(0)); }); } catch {}
    }
  }
  log.log(`로컬 DB 뷰어: ${url}`);
  if (open) openBrowser(launchUrl(url, readKey(service.keyFile)));
  return { server, server6, service, url, shutdown };
}

export const IPV6_IN_USE = port => `[주의] [::1]:${port} 를 다른 프로그램이 사용하고 있습니다. 화면은 바로가기(127.0.0.1 주소)로만 여세요.`;
export const IPV6_UNAVAILABLE = port => `[안내] 이 PC 에서 [::1]:${port} 를 열 수 없어 127.0.0.1 로만 서비스합니다.`;
async function listenIpv6(server6, port, log) {
  try {
    await new Promise((resolve, reject) => { server6.once('error', reject); server6.listen({ port, host: '::1', ipv6Only: true }, () => { server6.off('error', reject); resolve(); }); });
    server6.on('error', () => {});
    return server6;
  } catch (e) {
    log.error(e?.code === 'EADDRINUSE' ? IPV6_IN_USE(port) : IPV6_UNAVAILABLE(port));
    return null;
  }
}

if (process.pkg || (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))) {
  if (process.argv.includes('--version')) { console.log(pkg.version); process.exit(0); }
  // D16: 콘솔 창에 "ExperimentalWarning: SQLite …" 영문 경고가 뜨지 않게 그 경고 하나만 거른다(다른 경고는 그대로).
  quietSqliteExperimentalWarning();
  startLocalService({ open: process.argv.includes('--open'), signals: true }).then(async result => {
    if (!result.error) return;
    process.exitCode = 1;
    // 실행 파일을 바로가기로 켰다면 창이 곧바로 닫혀 문구를 못 읽는다. 잠시 보여 준 뒤 닫는다.
    if (process.pkg) { console.error('이 창은 1분 뒤 닫힙니다.'); await new Promise(r => setTimeout(r, 60000)); }
  });
}
