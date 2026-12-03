import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createLocalService } from '../src/local-first/service.mjs';
import { randomKey } from '../src/local-first/crypto.mjs';
import { readKey } from '../src/local-first/session.mjs';
const auth = service => ({ 'x-tc-local-key': readKey(service.keyFile) });

const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })); });
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

// 새 서비스 하나에 /api/setup 을 한 번 보내고, 응답·저장된 설정·status 를 돌려준다.
async function setup(institution, relayUrl) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-setup-'));
  const configFile = path.join(dir, 'settings.json');
  const service = await createLocalService({ configFile, fetchImpl: async () => { throw new Error('offline'); } });
  const l = await listen(service.app);
  try {
    const response = await fetch(l.url + '/api/setup', { method: 'POST', headers: { ...auth(service), Origin: l.url, 'Content-Type': 'application/json' },
      body: JSON.stringify({ institution, relayUrl, agentToken: randomKey(), databaseDirectory: path.join(dir, 'db') }) });
    const body = await response.json();
    if (response.status !== 200) return { status: response.status, error: body.error };
    const saved = JSON.parse(await readFile(configFile, 'utf8'));
    const status = await (await fetch(l.url + '/api/status', { headers: auth(service) })).json();
    return { status: response.status, saved, webUrl: status.webUrl };
  } finally { await stop(l.server); await service.close(); await rm(dir, { recursive: true, force: true }); }
}

const accepted = [
  ['abc', 'https://relay.example.org/abc', 'https://relay.example.org'],
  ['abc', 'https://relay.example.org/abc/', 'https://relay.example.org'],
  ['abc', 'https://relay.example.org', 'https://relay.example.org'],
  ['abc', 'https://relay.example.org/', 'https://relay.example.org'],
  ['sample', 'https://relay.example.org/sample', 'https://relay.example.org'],
  ['sample', 'https://relay.example.org/sample/', 'https://relay.example.org'],
  ['abc', 'http://localhost:8787/abc', 'http://localhost:8787'],
  ['abc', 'http://localhost', 'http://localhost'],
];
for (const [institution, relayUrl, origin] of accepted) {
  test(`setup accepts ${relayUrl} for ${institution} and stores only the origin`, async () => {
    const r = await setup(institution, relayUrl);
    assert.equal(r.status, 200, r.error);
    assert.equal(r.saved.relayUrl, origin);
    assert.equal(r.webUrl, `${origin}/${institution}`, 'no doubled institution path');
  });
}

const rejected = [
  ['abc', 'https://relay.example.org/sample', 'other institution path'],
  ['sample', 'https://relay.example.org/abc', 'other institution path'],
  ['abc', 'https://relay.example.org/abc/x', 'deeper path'],
  ['abc', 'https://relay.example.org/abcd', 'prefix-only path'],
  ['abc', 'https://relay.example.org/abc?x=1', 'query'],
  ['abc', 'https://relay.example.org/abc#top', 'hash'],
  ['abc', 'https://user:pw@relay.example.org/abc', 'userinfo'],
  ['abc', 'https://user@relay.example.org', 'username only'],
  ['abc', 'http://relay.example.org/abc', 'plain http to non-local host'],
];
for (const [institution, relayUrl, why] of rejected) {
  test(`setup rejects ${relayUrl} for ${institution} (${why})`, async () => {
    const r = await setup(institution, relayUrl);
    assert.equal(r.status, 400);
    assert.match(r.error, /https:\/\/중계주소 또는 https:\/\/중계주소\/<기관코드>/);
  });
}

test('setup keeps the existing institution slug rule', async () => {
  const r = await setup('ABC', 'https://relay.example.org/ABC');
  assert.equal(r.status, 400);
  assert.match(r.error, /기관코드/);
});
