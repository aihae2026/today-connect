// PC 설치본(install.ps1·uninstall.ps1·reset-old-sync.ps1·안내.txt·web/pc)이 소유자 세션(src/pc/app/session.mjs) 방식에서 깨지지 않는지.
//   · /api/shutdown 에 Origin + X-TC-Local-Key(설정 파일 옆 pc-session.key) — 열쇠 파일이 없으면 헤더 없이(옛 판 호환), 거절되면 강제 종료로
//   · 설치 끝 화면 열기는 주소 직접이 아니라 설치된 exe --open · 바탕화면 "오늘의연결 화면 열기"(exe --open) 신설, 제거 때 지움
//   · PC 화면은 401 이면 바로가기로 다시 열라는 안내
//   pwsh 가 있으면 스크립트 조각을 실제로 돌린다(Windows API 만 스텁). 진짜 확인은 Windows 실기에서.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SRC = p => readFileSync(path.join(ROOT, p), 'utf8');
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
const skip = hasPwsh ? false : 'pwsh 없음';
const KEY = 'K'.repeat(43);

async function tmp(t) { const d = await fs.mkdtemp(path.join(os.tmpdir(), 'tc-pcinst-')); t.after(() => fs.rm(d, { recursive: true, force: true })); return d; }
/** start 문자열부터, end 문자열(시작 뒤 첫 등장)의 끝까지. */
function slice(src, start, end, { includeEnd = true } = {}) {
  const i = src.indexOf(start); assert.ok(i >= 0, `조각 시작을 못 찾음: ${start}`);
  const j = src.indexOf(end, i + start.length); assert.ok(j >= 0, `조각 끝을 못 찾음: ${end}`);
  return src.slice(i, includeEnd ? j + end.length : j);
}
const PRELUDE = String.raw`
$ErrorActionPreference = 'Continue'
function 알림($t) { Write-Host $t }
function 성공($t) { Write-Host "  [O] $t" }
function 경고($t) { Write-Host "  [!] $t" }
function 기록($t) { Write-Host $t }
$global:SimOut = $env:TC_SIM_OUT
function global:Invoke-RestMethod { param([Parameter(Position=0)]$Uri, $Method, $Headers, $ContentType, $Body, $TimeoutSec)
  if ($env:TC_SIM_REAL -eq '1') { return Microsoft.PowerShell.Utility\Invoke-RestMethod @PSBoundParameters }
  $h = @{}; if ($Headers) { foreach ($k in $Headers.Keys) { $h[$k] = $Headers[$k] } }
  Add-Content -LiteralPath $global:SimOut -Value (@{ uri = [string]$Uri; method = [string]$Method; headers = $h } | ConvertTo-Json -Compress) }
$global:SimDesktop = $env:TC_SIM_DESKTOP; $global:SimStartup = $env:TC_SIM_STARTUP
class FakeEnvironment { static [string] GetFolderPath([string]$n) { if ($n -eq 'Desktop') { return $global:SimDesktop }; if ($n -eq 'Startup') { return $global:SimStartup }; return $null } }
[void][psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')::Add('Environment', [FakeEnvironment])
function global:New-Object { param([Parameter(Position=0)][string]$TypeName, [string]$ComObject)
  if ($ComObject -eq 'WScript.Shell') { $sh = [pscustomobject]@{}; $sh | Add-Member ScriptMethod CreateShortcut { param($p)
      $o = [pscustomobject]@{ Path = $p; TargetPath = ''; Arguments = ''; WorkingDirectory = ''; WindowStyle = 1; Description = '' }
      $o | Add-Member ScriptMethod Save { $this | ConvertTo-Json -Compress | Set-Content -LiteralPath $this.Path }; $o }; return $sh }
  Microsoft.PowerShell.Utility\New-Object @PSBoundParameters }
`;
const require0 = createRequire(import.meta.url)('node:fs');
const q = s => `'${String(s).replace(/'/g, "''")}'`;
/* 조각은 **따로 된 파일**에 두고 점 소싱한다 — 같은 파일에 두면 PowerShell 이 파일 전체를 먼저 구문 분석해 [Environment] 를
   진짜 System.Environment 로 묶어 버려(가짜 바탕화면이 아니라) 이 PC 의 실제 바탕화면에 쓴다. 조각 앞에 그것을 막는 확인도 둔다. */
function simFile(dir, body) {
  const id = Math.random().toString(36).slice(2);
  const bodyFile = path.join(dir, `sim-body-${id}.ps1`), file = path.join(dir, `sim-${id}.ps1`);
  const guard = "if ($global:SimDesktop -and ([Environment]::GetFolderPath('Desktop') -ne $global:SimDesktop)) { Write-Host 'GUARD: 가짜 바탕화면이 아님'; exit 99 }\n";
  require0.writeFileSync(bodyFile, '﻿' + guard + body, 'utf8');
  require0.writeFileSync(file, '﻿' + PRELUDE + `\n. ${q(bodyFile)}\n`, 'utf8');
  return file;
}
function runPs(dir, body, env = {}) {
  const file = simFile(dir, body);
  const out = path.join(dir, 'calls.jsonl');
  const r = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TC_SIM_OUT: out, ...env } });
  const calls = existsSync(out) ? readFileSync(out, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  return { text: r.stdout + r.stderr, status: r.status, calls, reset: () => require0.rmSync(out, { force: true }) };
}
/** 같은 프로세스의 서버에 닿는 조각용 — spawnSync 는 이벤트 루프를 막아 서버가 답하지 못한다. */
function runPsAsync(dir, body, env = {}) {
  const file = simFile(dir, body);
  return new Promise(resolve => {
    const p = spawn('pwsh', ['-NoProfile', '-NonInteractive', '-File', file], { env: { ...process.env, TC_SIM_OUT: path.join(dir, 'calls.jsonl'), ...env } });
    let text = ''; p.stdout.on('data', c => { text += c; }); p.stderr.on('data', c => { text += c; });
    p.on('close', status => resolve({ text, status }));
  });
}

// ── 1. install.ps1 — 재설치 전 종료 요청 ───────────────────────────────────
test('install.ps1 종료 요청: 열쇠 파일이 있으면 Origin + X-TC-Local-Key, 없으면 Origin 만(옛 판 호환)', { skip }, async t => {
  const d = await tmp(t);
  const code = slice(SRC('installer/scripts/install.ps1'), '$종료헤더 = @{', '(최대 20초)."\n  } catch { }');
  assert.ok(code.includes('pc-session.key'));
  await fs.writeFile(path.join(d, 'pc-session.key'), KEY + '\r\n');
  let r = runPs(d, `$설치폴더 = ${q(d)}; $포트 = 18788\n${code}`);
  assert.equal(r.calls.length, 1, r.text);
  assert.equal(r.calls[0].uri, 'http://127.0.0.1:18788/api/shutdown'); assert.equal(r.calls[0].method, 'Post');
  assert.deepEqual(r.calls[0].headers, { Origin: 'http://127.0.0.1:18788', 'X-TC-Local-Key': KEY }, '열쇠는 앞뒤 공백 없이');
  r.reset();
  await fs.rm(path.join(d, 'pc-session.key'));
  r = runPs(d, `$설치폴더 = ${q(d)}; $포트 = 18788\n${code}`);
  assert.deepEqual(r.calls[0].headers, { Origin: 'http://127.0.0.1:18788' }, '열쇠 파일이 없으면 열쇠 헤더 없이');
  // 요청이 실패(401 등)해도 스크립트는 이어서 강제 종료 단계로 간다 — 종료 요청은 try/catch 안, 강제 종료는 그 뒤.
  const ps = SRC('installer/scripts/install.ps1');
  assert.ok(ps.indexOf('-Headers $종료헤더') < ps.indexOf('Stop-Process -Force'), '요청 먼저, 강제 종료는 뒤');
});

// ── 2. 실제 PC 원본 프로그램(준비 전 화면 — 세션 검사는 같다)에 스크립트 조각을 그대로 보낸다 ──────────────
test('★ 실제 서버: install.ps1·uninstall.ps1 종료 요청 조각이 새 세션 서버를 통과한다(열쇠 없으면 401 → 종료 안 됨)', { skip }, async t => {
  const d = await tmp(t);
  const { startPcApp } = await import('../src/pc/app/index.mjs');
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise(r => s.close(r));
  const conf = path.join(d, 'config.json');
  await fs.writeFile(conf, JSON.stringify({ mode: 'pc', port }));
  const quiet = { log() {}, warn() {}, error() {} };
  const app = await startPcApp({ configFile: conf, log: quiet });
  t.after(() => app.stop());
  assert.equal(app.mode, 'setup');
  const asked = []; app.requestShutdown = why => asked.push(why);
  const ins = SRC('installer/scripts/install.ps1'), un = SRC('installer/scripts/uninstall.ps1');
  const close = '\n} catch { Write-Host "ERR $($_.Exception.Message)" }\n';
  const insCode = slice(ins, '$종료헤더 = @{', 'Out-Null') + close;
  const unCode = slice(un, '$종료헤더 = @{', 'Out-Null') + close;
  for (const [name, code] of [['install', insCode], ['uninstall', unCode]]) {
    asked.length = 0;
    let r = await runPsAsync(d, `$설치폴더 = ${q(d)}; $포트 = ${port}\n${code}`, { TC_SIM_REAL: '1' });
    assert.equal(r.status, 0, `${name}: ${r.text}`);
    await new Promise(res => setTimeout(res, 50));
    assert.deepEqual(asked, ['API'], `${name}: 같은 계정의 열쇠 파일로 종료 요청이 받아진다`);
    asked.length = 0;
    const other = path.join(d, `빈-${name}`); await fs.mkdir(other);
    r = await runPsAsync(d, `$설치폴더 = ${q(other)}; $포트 = ${port}\n${code}`, { TC_SIM_REAL: '1' });
    assert.match(r.text, /401|Unauthorized|세션/, `${name}: 열쇠가 없으면 401`);
    assert.deepEqual(asked, [], `${name}: 열쇠 없으면 종료 안 됨`);
  }
});

// ── 3. uninstall.ps1 전체 흐름(스텁) ────────────────────────────────────────
test('uninstall.ps1: 바탕화면 "오늘의연결 화면 열기" 를 지우고, 종료 요청에 열쇠·Origin 을 싣는다', { skip }, async t => {
  const d = await tmp(t);
  const inst = path.join(d, '프로그램'), desk = path.join(d, 'Desktop'), start = path.join(d, 'Startup');
  for (const x of [inst, desk, start]) await fs.mkdir(x, { recursive: true });
  await fs.writeFile(path.join(inst, '오늘의연결-동기화.exe'), 'x');
  await fs.writeFile(path.join(inst, 'config.json'), JSON.stringify({ mode: 'pc', port: 18790 }));
  await fs.writeFile(path.join(inst, 'pc-session.key'), KEY);
  await fs.writeFile(path.join(desk, '오늘의연결 화면 열기.lnk'), '{}');
  await fs.writeFile(path.join(desk, '다른 바로가기.lnk'), '{}');
  const stubs = String.raw`
function global:Get-ScheduledTask { $null }
function global:Get-CimInstance { @() }
function global:Get-Process { param([string]$Name, $Id, $ErrorAction) if ($Name) { ,([pscustomobject]@{ Id = 999999 }) } else { @() } }
function global:Read-Host { param([Parameter(Position=0)][string]$Prompt) 'N' }
`;
  const r = runPs(d, `${stubs}\n& ${q(path.join(ROOT, 'installer/scripts/uninstall.ps1'))} -설치폴더 ${q(inst)}`, { TC_SIM_DESKTOP: desk, TC_SIM_STARTUP: start });
  assert.match(r.text, /바탕화면 '오늘의연결 화면 열기' 바로가기를 지웠습니다/, r.text);
  assert.equal(existsSync(path.join(desk, '오늘의연결 화면 열기.lnk')), false);
  assert.ok(existsSync(path.join(desk, '다른 바로가기.lnk')), '다른 바로가기는 그대로');
  const sd = r.calls.find(c => c.uri.endsWith('/api/shutdown'));
  assert.ok(sd, r.text);
  assert.deepEqual(sd.headers, { Origin: 'http://127.0.0.1:18790', 'X-TC-Local-Key': KEY });
  assert.ok(existsSync(path.join(inst, '오늘의연결-동기화.exe')), 'N 이면 프로그램 파일 그대로');
});

// ── 4. reset-old-sync.ps1 정상종료 함수 ───────────────────────────────────
test('reset-old-sync.ps1 정상종료: 열쇠 파일 목록에서 처음 읽히는 열쇠 + Origin, 없으면 Origin 만', { skip }, async t => {
  const d = await tmp(t);
  const src = SRC('installer/reset/reset-old-sync.ps1').replace(/\r\n/g, '\n');
  const fn = slice(src, 'function 정상종료(', '\n}\n');
  assert.ok(/정상종료 \(\[IO\.Path\]::GetFileNameWithoutExtension\(\$실행파일이름\)\) @\(\$포트\) @\(\) \$PC열쇠들/.test(src), 'PC 쪽 호출이 설치 폴더의 pc-session.key 를 넘긴다');
  assert.ok(/\$PC열쇠들 = @\(\$설치폴더들 \| ForEach-Object \{ Join-Path \$_ "pc-session\.key" \}\)/.test(src));
  assert.ok(/@\(8789\) @\(\$LF설치들\) @\(\$\(if \(\$LF설정폴더\) \{ Join-Path \$LF설정폴더 "local-session\.key" \}\)\)/.test(src), 'local-first 는 local-session.key');
  await fs.writeFile(path.join(d, 'b.key'), KEY);
  const stubs = String.raw`
function global:Get-Process { param([string]$Name, $Id, $ErrorAction) if ($Name) { ,([pscustomobject]@{ Id = 999999 }) } else { @() } }
`;
  let r = runPs(d, `${stubs}\n${fn}\n정상종료 "x" @(18788) @() @(${q(path.join(d, '없음.key'))}, ${q(path.join(d, 'b.key'))})\n`);
  assert.deepEqual(r.calls.map(c => c.headers), [{ Origin: 'http://127.0.0.1:18788', 'X-TC-Local-Key': KEY }], r.text);
  r.reset();
  r = runPs(d, `${stubs}\n${fn}\n정상종료 "x" @(18788) @()\n`);
  assert.deepEqual(r.calls.map(c => c.headers), [{ Origin: 'http://127.0.0.1:18788' }], r.text);
});

// ── 5. install.ps1 바탕화면 바로가기(5-2) ───────────────────────────────────
test('install.ps1 5-2: PC 원본 모드면 바탕화면 "오늘의연결 화면 열기" = 설치된 exe --open, server 모드면 만들지 않는다', { skip }, async t => {
  const d = await tmp(t);
  const desk = path.join(d, 'Desktop'); await fs.mkdir(desk);
  const ps = SRC('installer/scripts/install.ps1');
  const code = slice(ps, '$PC모드 = [bool]$원본모드', '# ── 6. 마무리 안내', { includeEnd: false });
  const conf = path.join(d, 'config.json'), exe = path.join(d, '오늘의연결-동기화.exe'), lnk = path.join(desk, '오늘의연결 화면 열기.lnk');
  const env = { TC_SIM_DESKTOP: desk, TC_SIM_STARTUP: d };
  const go = (원본모드, mode) => { require0.rmSync(lnk, { force: true }); require0.writeFileSync(conf, JSON.stringify({ mode })); return runPs(d, `$원본모드 = $${원본모드}; $설정 = ${q(conf)}; $exe = ${q(exe)}; $설치폴더 = ${q(d)}\n${code}\n"PCMODE=$PC모드"`, env); };
  let r = go(true, 'server');
  assert.ok(existsSync(lnk), r.text);
  const s = JSON.parse(readFileSync(lnk, 'utf8'));
  assert.equal(s.TargetPath, exe); assert.equal(s.Arguments, '--open'); assert.equal(s.WorkingDirectory, d); assert.equal(s.WindowStyle, 7);
  assert.match(r.text, /PCMODE=True/);
  r = go(false, 'pc');
  assert.ok(existsSync(lnk), '설치.bat 재실행이라도 설정이 pc 모드면 만든다'); assert.match(r.text, /PCMODE=True/);
  r = go(false, 'server');
  assert.equal(existsSync(lnk), false, 'server 모드(옛 동기화 프로그램 — 세션·--open 없음)는 만들지 않는다'); assert.match(r.text, /PCMODE=False/);
});

// ── 6. 문구·흐름(정적) ─────────────────────────────────────────────────────
test('install.ps1 마무리: PC 원본 모드는 주소를 직접 열지 않고 포트가 열린 뒤 exe --open · 안내 문구도 바로가기', () => {
  const ps = SRC('installer/scripts/install.ps1');
  const end = ps.slice(ps.indexOf('$답 = Read-Host "지금 바로 켜 볼까요? (Y/N)"'));
  const pcBranch = slice(end, 'if ($PC모드) {', '} else {');
  assert.ok(pcBranch.includes('Start-Process -FilePath $exe -ArgumentList "--open" -WorkingDirectory $설치폴더'), 'exe --open');
  assert.ok(!/Start-Process "http/.test(pcBranch), 'PC 원본 모드에서 주소 직접 열기 없음');
  assert.ok(pcBranch.indexOf('TcpClient') >= 0 && pcBranch.indexOf('TcpClient') < pcBranch.indexOf('-ArgumentList "--open"'), '포트가 열린 뒤에 --open(두 번째 프로그램 방지)');
  assert.ok(/\} else \{\s*Start-Sleep -Seconds 3\s*Start-Process "http:\/\/localhost:\$포트"/.test(end), 'server 모드는 예전대로');
  assert.ok(ps.indexOf('$PC모드 = [bool]$원본모드') < ps.indexOf('# ── 6. 마무리 안내'), 'PC모드 판정은 안내보다 먼저');
  const g = ps.slice(ps.indexOf('# ── 6. 마무리 안내'));
  assert.ok(!/알림 "   [24]\)[^\n]*http:\/\/localhost/.test(g), '원본 모드 이행 안내 ②④ 에 주소 직접 없음');
  const txt = SRC('installer/안내.txt');
  const pcPart = txt.slice(txt.indexOf('PC 원본으로 전환하는 기관'));
  assert.ok(/'오늘의연결 화면 열기' 바로가기로만/.test(pcPart) && !/^\s*http:\/\/localhost:8788 화면/m.test(pcPart) && !/끌 때는 http:\/\/localhost/.test(pcPart), '안내.txt PC 원본 부분');
  const dep = readFileSync(path.join(ROOT, '..', 'deploy', 'index.html'), 'utf8');
  const near = dep.slice(dep.indexOf('>PC 프로그램 열기</a>'), dep.indexOf('>PC 프로그램 열기</a>') + 400);
  assert.match(near, /오늘의연결 화면 열기<\/b> 바로가기로 여세요/, '웹 관리 화면 링크 옆 안내');
});

// ── 7. PC 화면 401 → 바로가기 안내 (JSDOM) ──────────────────────────────────
test('web/pc: /api/state 401 이면 화면을 비우고 "오늘의연결 화면 열기" 로 다시 열라는 안내 · 다시 200 이면 안내 숨김', async t => {
  let JSDOM;
  try { ({ JSDOM } = createRequire(path.join(ROOT, '..', 'backend-base', 'package.json'))('jsdom')); } catch { t.skip('jsdom 없음'); return; }
  const html = SRC('web/pc/index.html');
  let mode = 401;
  const AUTH = '이 화면을 연 계정의 세션이 없습니다. 시험 문구 — 오늘의연결 화면 열기 바로가기로 다시 여세요.';
  const dom = new JSDOM(html, { runScripts: 'dangerously', url: 'http://localhost:8788/', pretendToBeVisual: true, beforeParse(w) {
    w.fetch = async (url, init = {}) => {
      const body = mode === 401 ? { ok: false, error: AUTH, code: 'AUTH_REQUIRED' } : { 준비: false, 이유: '시험 — 준비 전', 설정필요: { 빠짐: [], 문제: [] }, 이행: { 안내: {} } };
      return { ok: mode === 200, status: mode, json: async () => body };
    };
  } });
  t.after(() => dom.window.close());
  const w = dom.window, $ = id => w.document.getElementById(id);
  const tick = () => new Promise(r => setTimeout(r, 30));
  await tick();
  assert.equal($('authNote').classList.contains('hide'), false, '안내 보임');
  assert.equal($('authNote').textContent, AUTH, '서버 문구 그대로');
  assert.ok($('setup').classList.contains('hide') && $('main').classList.contains('hide'), '화면 비움(S 가 401 본문으로 그려지지 않음)');
  mode = 200; await w.eval('load()'); await tick();
  assert.equal($('authNote').classList.contains('hide'), true, '200 이면 안내 숨김');
  assert.equal($('setup').classList.contains('hide'), false);
  mode = 401;
  await w.eval('call("/api/sync").catch(e => { window.__err = e; })'); await tick();
  assert.equal(w.__err.code, 'AUTH_REQUIRED'); assert.equal(w.__err.message, AUTH);
  assert.equal($('authNote').classList.contains('hide'), false);
  assert.ok($('setup').classList.contains('hide'));
  // 서버가 문구를 주지 않아도 기본 안내
  await w.eval('authLost()');
  assert.match($('authNote').textContent, /바탕화면의 '오늘의연결 화면 열기' 바로가기로 화면을 다시 여세요/);
});

// ── 8. 설치본 빌드 — pkg 실행 파일에서 죽는 import() 를 남기지 않는다 ─────────────────────────
test('build.mjs: esbuild dynamic-import 끔(session.mjs openBrowser 의 import(node:child_process) → require) · 남으면 빌드 중단', async () => {
  const b = SRC('scripts/build.mjs');
  const opts = b.slice(b.indexOf('await esbuild.build({'), b.indexOf('});', b.indexOf('await esbuild.build({')));
  assert.match(opts, /supported: \{ "dynamic-import": false \}/);
  assert.ok(b.includes('묶음에 import() 가 남았습니다'), '빌드 후 검사');
  // 묶음 대상인 PC 화면 열기 코드가 node: 내장을 import() 로 부른다는 전제(바뀌면 이 시험·빌드 설정을 다시 볼 것)
  assert.match(SRC('src/pc/app/session.mjs'), /await import\('node:child_process'\)/);
  // 같은 설정으로 실제로 묶으면 import() 가 require 로 바뀐다(esbuild — 실행 파일까지는 만들지 않는다)
  const esbuild = await import('esbuild');
  const r = await esbuild.build({ stdin: { contents: "export async function f(){ const { spawn } = await import('node:child_process'); return spawn; }", loader: 'js' }, bundle: true, platform: 'node', target: 'node22', format: 'cjs', write: false, supported: { 'dynamic-import': false } });
  const out = r.outputFiles[0].text;
  assert.ok(!/import\("node:child_process"\)/.test(out) && /require\("node:child_process"\)/.test(out), out);
});
