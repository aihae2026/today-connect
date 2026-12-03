// 배포 ZIP 구성물 재발 방지(WINSIM D1·D2·D9·D10·D12·D13 + 공개 배포 문구).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { INSTALL_BAT, PORTABLE_BAT, START_HERE, assertPs1Bom, hasBom, FORBIDDEN_TEXT } from '../scripts/local-first-bundle.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ps1 = ['installer/local-first-install.ps1', 'installer/설정-터미널.ps1'].map(f => path.join(root, f));

test('D1 ZIP 에 넣는 .ps1 은 모두 UTF-8 BOM 으로 시작하고, BOM 이 없으면 빌드 검사가 멈춘다', async t => {
  for (const f of ps1) assert.ok(hasBom(await readFile(f)), `${path.basename(f)} BOM 없음`);
  await assertPs1Bom(ps1);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-bom-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const bad = path.join(dir, 'nobom.ps1'); await writeFile(bad, "Write-Host '한글'\n");
  await assert.rejects(assertPs1Bom([...ps1, bad]), /BOM/);
});

test('D12 배치 파일은 ASCII 만(창 제목 포함) · CRLF', () => {
  for (const bat of [INSTALL_BAT, PORTABLE_BAT]) {
    assert.match(bat, /^[\x00-\x7f]*$/, '한국어 Windows 콘솔(CP949)에서 깨지지 않게 ASCII');
    assert.ok(!/[^\r]\n/.test(bat), 'CRLF');
  }
});

test('D13 휴대용 실행은 고정 대기 대신 /api/status 응답을 기다린 뒤 브라우저를 연다 · 설치 스크립트도 같다', async () => {
  assert.doesNotMatch(PORTABLE_BAT, /timeout \/t/);
  // 화면은 1회용 실행 토큰이 필요하므로 주소를 직접 열지 않고 프로그램(--open)이 연다(session.mjs).
  assert.ok(PORTABLE_BAT.indexOf('/api/status') < PORTABLE_BAT.indexOf('"%~dp0todaysconnection-local.exe" --open'));
  assert.doesNotMatch(PORTABLE_BAT, /start "" http/);
  const install = await readFile(ps1[0], 'utf8');
  assert.match(install, /Start-Process -FilePath \$exe -ArgumentList '--open'/);
  assert.doesNotMatch(install, /Start-Process 'http/);
  const term = await readFile(ps1.find(f => f.includes('설정-터미널')), 'utf8');
  assert.match(term, /local-session\.key/); assert.match(term, /'X-TC-Local-Key' = \$key/);
  assert.doesNotMatch(install, /Start-Sleep -Seconds 2\r?\nStart-Process 'http/);
  assert.match(install, /Invoke-RestMethod -Uri \$statusUrl/);
  assert.match(install, /Get-Process -Name 'todaysconnection-local'/, 'D3 실행 중 프로세스 종료');
  assert.match(install, /-ieq \$fullExe/, 'D3 설치 대상 경로의 exe 만');
});

test('D2·D7·D8·D9·D10 터미널 설정: 기본값 없음 · .ProviderPath · ${label} · 항상 Enter 대기 · 연결키 숨김 입력', async () => {
  const src = await readFile(ps1[1], 'utf8');
  assert.doesNotMatch(src, /Ask '[^']+' '[^']+'\s*$/m, '기본값 인자 없음');
  assert.match(src, /\.ProviderPath/); assert.doesNotMatch(src, /\)\.Path\b/);
  assert.doesNotMatch(src, /"\$label[은에을]/, '$label 뒤에 한글이 붙지 않는다');
  assert.match(src, /finally \{[\s\S]*Read-Host 'Enter/);
  assert.match(src, /-AsSecureString/);
  assert.doesNotMatch(src, /W:\\/);
});

test('공개 배포 문구: 안내문·스크립트·매뉴얼에 특정 기관코드·운영 주소·내부 검수 문구가 없다', async () => {
  const texts = { 'START-HERE.txt': START_HERE, 'install.bat': INSTALL_BAT, '실행-휴대용.bat': PORTABLE_BAT };
  for (const f of [...ps1, path.join(root, 'web-local-first/사용매뉴얼.txt'), path.join(root, 'web-local-first/local.html'), path.join(root, 'web-local-first/web.html')]) texts[path.basename(f)] = await readFile(f, 'utf8');
  for (const [name, text] of Object.entries(texts)) for (const re of FORBIDDEN_TEXT) assert.doesNotMatch(text, re, `${name}: ${re}`);
  assert.match(START_HERE, /알려진 한계/); assert.match(START_HERE, /SmartScreen/); assert.match(START_HERE, /docs\/local-first-runtime\.md/);
});

// ── 3차 가상 시험(WINSIM R3) 보완 ───────────────────────────────────────────────
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import * as esbuild from 'esbuild';
import { UNINSTALL_BAT, notepadText, dynamicRequires, assertKnownDynamicRequires } from '../scripts/local-first-bundle.mjs';
import { quietSqliteExperimentalWarning, isSqliteExperimentalWarning } from '../src/quiet-sqlite-warning.mjs';

const run = (args, opts = {}) => new Promise(resolve => {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  let out = '', err = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
  child.on('exit', code => resolve({ code, out, err }));
  opts.onChild?.(child);
});
const warn = (name, message) => Object.assign(new Error(message), { name });

test('D16 SQLite 실험 경고 하나만 거르고 다른 경고는 기본 리스너로 그대로 보낸다', () => {
  const proc = new EventEmitter(); const seen = [];
  proc.on('warning', w => seen.push(w.message));
  assert.equal(quietSqliteExperimentalWarning(proc), true);
  assert.equal(quietSqliteExperimentalWarning(proc), false, '두 번 감싸지 않는다');
  proc.emit('warning', warn('ExperimentalWarning', 'SQLite is an experimental feature and might change at any time'));
  proc.emit('warning', warn('ExperimentalWarning', 'VM Modules is an experimental feature'));
  proc.emit('warning', warn('DeprecationWarning', 'Buffer() is deprecated'));
  proc.emit('warning', warn('Warning', 'SQLite file is busy'));
  assert.deepEqual(seen, ['VM Modules is an experimental feature', 'Buffer() is deprecated', 'SQLite file is busy']);
  assert.equal(isSqliteExperimentalWarning(warn('ExperimentalWarning', 'SQLite is an experimental feature')), true);
  assert.equal(isSqliteExperimentalWarning(null), false);
});

test('D16 실제 Node 프로세스: 기본 출력에서 SQLite 실험 경고만 사라진다(같은 틱에 내보낸 것도)', async () => {
  const mod = path.join(root, 'src/quiet-sqlite-warning.mjs');
  const code = `const m = await import(${JSON.stringify(mod)});
process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
m.quietSqliteExperimentalWarning();
process.emitWarning('Something else is experimental', 'ExperimentalWarning');`;
  const r = await run(['--input-type=module', '-e', code]);
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.err, /SQLite/);
  assert.match(r.err, /ExperimentalWarning: Something else is experimental/);
});

test('D16 로컬 서비스 실행 파일 진입점이 경고 필터를 건다(서비스 기동 뒤 나온 SQLite 경고도 숨김) · PC 프로그램 진입점도 건다', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-d16-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const port = await new Promise(r => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const preload = path.join(dir, 'late-warning.cjs');
  await writeFile(preload, `setTimeout(() => { process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning'); process.emitWarning('control warning', 'ExperimentalWarning'); }, 400).unref();`);
  let child;
  const done = run(['--require', preload, path.join(root, 'src/local-first/service.mjs')], { env: { ...process.env, TC_LOCAL_PORT: String(port), TC_LOCAL_CONFIG: path.join(dir, 'cfg/settings.json') }, onChild: c => { child = c; } });
  await new Promise(r => setTimeout(r, 1500));
  child.kill('SIGINT');
  const r = await done;
  assert.match(r.out, /로컬 DB 뷰어/);
  assert.match(r.err, /control warning/, '다른 경고는 남는다');
  assert.doesNotMatch(r.err, /SQLite is an experimental/);
  assert.match(await readFile(path.join(root, 'src/index.mjs'), 'utf8'), /^quietSqliteExperimentalWarning\(\);$/m);
});

test("pkg 경고 \"Cannot resolve 'mod'\": 묶음의 동적 require 는 express 뷰 로더 하나뿐이고, 로컬 서비스는 render 를 쓰지 않는다", async () => {
  const built = await esbuild.build({ entryPoints: [path.join(root, 'src/local-first/service.mjs')], bundle: true, platform: 'node', target: 'node22', format: 'cjs', write: false, logLevel: 'silent', define: { 'import.meta.url': '__bundle_url' } });
  const code = built.outputFiles[0].text;
  assert.deepEqual(dynamicRequires(code).map(d => d.arg), ['mod']);
  assertKnownDynamicRequires(code);
  assert.throws(() => assertKnownDynamicRequires(code + '\nconst plugin = require(name);\n'), /동적 require/);
  assert.throws(() => assertKnownDynamicRequires('var fn = require(mod).__express;\nrequire(mod);'), /동적 require/, '같은 이름이라도 뷰 로더 줄이 아니면 거절');
  for (const f of await readdir(path.join(root, 'src/local-first'))) {
    assert.doesNotMatch(await readFile(path.join(root, 'src/local-first', f), 'utf8'), /\.render\(|app\.engine\(|view engine/, `${f}: render 를 쓰면 'mod' 동적 require 에 닿는다`);
  }
  const buildSrc = await readFile(path.join(root, 'scripts/build-local-first.mjs'), 'utf8');
  assert.match(buildSrc, /assertKnownDynamicRequires\(await fs\.readFile\(bundle/);
});

test('제거: uninstall.bat 은 ASCII·CRLF 이고 같은 줄에서 끝난다 · uninstall.ps1 은 BOM · ZIP·설치 폴더·안내문에 들어간다', async () => {
  assert.match(UNINSTALL_BAT, /^[\x00-\x7f]*$/); assert.ok(!/[^\r]\n/.test(UNINSTALL_BAT));
  assert.match(UNINSTALL_BAT, /-File "%~dp0uninstall\.ps1" & exit \/b\r\n$/, '자기 자신이 지워져도 cmd 가 다음 줄을 읽지 않는다');
  const un = path.join(root, 'installer/local-first-uninstall.ps1');
  await assertPs1Bom([un]);
  const src = await readFile(un, 'utf8');
  assert.doesNotMatch(src, /Remove-Item[^\n]*-Recurse/, '재귀 삭제 없음');
  assert.doesNotMatch(src, /Remove-Item[^\n]*(settings|\$settings|databasePath|backupDirectory)/i, '설정·DB·백업은 지우지 않는다');
  assert.match(src, /Read-Host '제거할까요\? \(Y\/N\)'/);
  assert.match(src, /finally \{[\s\S]*Read-Host 'Enter/);
  const install = await readFile(ps1[0], 'utf8');
  assert.match(install, /'uninstall\.ps1', 'uninstall\.bat', '설정-터미널\.ps1'/, '설치 폴더에도 제거 도구를 복사');
  assert.match(START_HERE, /uninstall\.bat/);
  const buildSrc = await readFile(path.join(root, 'scripts/build-local-first.mjs'), 'utf8');
  assert.match(buildSrc, /'install\.ps1','uninstall\.bat','uninstall\.ps1'/, '설치용 ZIP 에 포함');
  assert.match(await readFile(path.join(root, 'web-local-first/사용매뉴얼.txt'), 'utf8'), /uninstall\.bat/);
});

test('메모장용 안내문(START-HERE·ZIP 의 사용매뉴얼)은 UTF-8 BOM + CRLF 로 쓴다', async () => {
  const t = notepadText('가\n나\r\n다');
  assert.equal(t, '\uFEFF가\r\n나\r\n다'); assert.equal(notepadText(t), t, 'BOM 두 번 안 붙음');
  const buildSrc = await readFile(path.join(root, 'scripts/build-local-first.mjs'), 'utf8');
  assert.match(buildSrc, /'START-HERE\.txt'\),notepadText\(START_HERE\)/);
  assert.match(buildSrc, /'사용매뉴얼\.txt'\),notepadText\(/);
});

test('저장소의 모든 .ps1 은 한글 등 비ASCII 가 있으면 UTF-8 BOM 으로 시작한다(PowerShell 5.1 CP949 오독 방지) · 검수 스크립트 ZIP 경로', async () => {
  const found = [];
  const walk = async dir => { for (const e of await readdir(dir, { withFileTypes: true })) { if (e.name === 'node_modules' || e.name === 'dist' || e.name === 'build') continue; const p = path.join(dir, e.name); if (e.isDirectory()) await walk(p); else if (e.name.endsWith('.ps1')) found.push(p); } };
  await walk(root);
  assert.ok(found.length >= 6, `찾은 .ps1: ${found.length}`);
  for (const f of found) { const b = await readFile(f); if ([...b].some(x => x > 127)) assert.ok(hasBom(b), `${path.relative(root, f)} BOM 없음`); }
  const check = await readFile(path.join(root, 'deploy/windows-install-check.ps1'), 'utf8');
  assert.match(check, /Join-Path \$root 'dist\\todaysconnection-local-first-windows\.zip'/, 'agent\\dist 의 ZIP(예전 ..\\dist 는 없는 경로)');
});

test('D6 안내 일치: 운영 DB 는 로컬 폴더 — 터미널·매뉴얼·README 에 공유 드라이브·클라우드 DB 예시가 없다 · 이미 설정된 PC 는 다시 묻지 않는다', async () => {
  const term = await readFile(ps1[1], 'utf8');
  assert.doesNotMatch(term, /W:\\/);
  assert.match(term, /운영 DB 폴더 — 이 PC 의 로컬 폴더/);
  assert.match(term, /\$status\.configured\)[\s\S]{0,200}이미 설정되어 있습니다[\s\S]{0,400}return/, '연결키를 다시 묻기 전에 멈춘다');
  assert.ok(term.indexOf('$status.configured') < term.indexOf("AskRequired '기관코드'"));
  const manual = await readFile(path.join(root, 'web-local-first/사용매뉴얼.txt'), 'utf8');
  assert.doesNotMatch(manual, /NAS, 공유폴더 안의 폴더도 선택할 수 있습니다|동기화 폴더를 선택할 수 있습니다/);
  assert.doesNotMatch(await readFile(path.join(root, 'README.md'), 'utf8'), /기관 클라우드 동기화 폴더도 고를 수 있습니다/);
  assert.match(await readFile(path.join(root, 'web-local-first/local.html'), 'utf8'), /로컬 폴더/);
});

test('서명 없음 안내: README·START-HERE 가 SmartScreen [추가 정보] → [실행] 을 안내한다 · PC 원본 설치본 ZIP 에 라이선스 파일', async () => {
  assert.match(START_HERE, /\[추가 정보\] → \[실행\]/);
  assert.match(await readFile(path.join(root, 'README.md'), 'utf8'), /코드 서명\(Authenticode\) 없음[\s\S]*\[추가 정보\] → \[실행\]/);
  const b = await readFile(path.join(root, 'scripts/build.mjs'), 'utf8');
  for (const f of ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']) assert.match(b, new RegExp(`\\["\\.\\./${f.replace('.', '\\.')}",\\s+"${f.replace('.', '\\.')}"\\]`));
});

test('PC 원본 설치(install.ps1 사용자전용): icacls 는 현재 사용자 SID 를 먼저 쓰고, 못 읽을 때만 계정 이름으로 물러난다', async () => {
  const src = await readFile(path.join(root, 'installer/scripts/install.ps1'), 'utf8');
  const fn = src.slice(src.indexOf('function 사용자전용'), src.indexOf('if ($원본모드) {'));
  assert.match(fn, /\[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)\.User\.Value/);
  assert.ok(fn.indexOf('$나 = "$env:USERDOMAIN') < fn.indexOf('WindowsIdentity'), '이름은 기본값, SID 가 있으면 덮어쓴다');
  assert.match(fn, /\$나 = "\*\$sid"/);
});
