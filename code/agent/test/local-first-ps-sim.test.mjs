// 3차 가상 시험(WINSIM R3) — 로컬 원본 DB 의 PowerShell 스크립트를 pwsh 로 실제 실행해 본다(Windows API 만 스텁, 원문 무수정).
// pwsh 가 없는 PC 에서는 건너뛴다(구문만은 test/ps-syntax.test.mjs·local-first-bundle.test.mjs 가 본다). 진짜 확인은 Windows 실기에서.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, mkdir, writeFile, readFile, readdir, cp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasPwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' }).status === 0;
const skip = hasPwsh ? false : 'pwsh 없음';

// Windows 전용 API 스텁: 바탕화면·시작프로그램 위치, WScript.Shell 바로가기(.lnk 대신 JSON 파일), Read-Host 답 큐, Get-Process(없음), Invoke-RestMethod(고정 응답)
const HARNESS = String.raw`param([string]$Script, [string]$Desktop, [string]$Startup, [string]$AnswersJson, [string]$StatusJson)
$global:Answers = [System.Collections.Queue]::new(); foreach ($a in (ConvertFrom-Json $AnswersJson)) { $global:Answers.Enqueue([string]$a) }
$global:SimDesktop = $Desktop; $global:SimStartup = $Startup; $global:StatusJson = $StatusJson
class FakeEnvironment { static [string] GetFolderPath([string]$n) { if ($n -eq 'Desktop') { return $global:SimDesktop }; if ($n -eq 'Startup') { return $global:SimStartup }; return $null } }
[void][psobject].Assembly.GetType('System.Management.Automation.TypeAccelerators')::Add('Environment', [FakeEnvironment])
function global:New-Object { param([string]$TypeName, [string]$ComObject)
  if ($ComObject -eq 'WScript.Shell') { $sh = [pscustomobject]@{}; $sh | Add-Member ScriptMethod CreateShortcut { param($p) $t = $null; if (Test-Path -LiteralPath $p) { $t = (Get-Content -LiteralPath $p -Raw | ConvertFrom-Json).TargetPath }; [pscustomobject]@{ TargetPath = $t } }; return $sh }
  Microsoft.PowerShell.Utility\New-Object @PSBoundParameters }
function global:Read-Host { param([Parameter(Position=0)][string]$Prompt, [switch]$AsSecureString) $v = if ($global:Answers.Count) { $global:Answers.Dequeue() } else { '' }; Write-Output "READ-HOST[$Prompt]" | Out-Host; if ($AsSecureString) { $s = [Security.SecureString]::new(); foreach ($c in $v.ToCharArray()) { $s.AppendChar($c) }; return $s }; return $v }
function global:Get-Process { param([string]$Name, $ErrorAction) @() }
function global:Invoke-RestMethod { param([Parameter(Position=0)]$Uri, $TimeoutSec, $Method, $Headers, $ContentType, $Body) if (-not $global:StatusJson) { throw 'connection refused' }; ConvertFrom-Json $global:StatusJson }
& $Script
"END exit=$LASTEXITCODE"`;

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tc-ps-sim-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const harness = path.join(dir, 'harness.ps1'); await writeFile(harness, HARNESS);
  const desktop = path.join(dir, 'Desktop'), startup = path.join(dir, 'Startup'), home = path.join(dir, 'home');
  const inst = path.join(dir, 'Local', 'TodaysConnection-Local');
  for (const d of [desktop, startup, path.join(inst, 'web-local-first'), path.join(home, '.todaysconnection-local')]) await mkdir(d, { recursive: true });
  for (const f of ['todaysconnection-local.exe', '설정-터미널.ps1', 'uninstall.bat']) await writeFile(path.join(inst, f), 'x');
  await cp(path.join(root, 'installer/local-first-uninstall.ps1'), path.join(inst, 'uninstall.ps1'));
  for (const f of ['local.html', 'local.mjs', 'style.css', 'icon.svg', '사용매뉴얼.txt']) await writeFile(path.join(inst, 'web-local-first', f), 'x');
  const exe = path.join(inst, 'todaysconnection-local.exe');
  for (const d of [desktop, startup]) await writeFile(path.join(d, 'TodaysConnection Local.lnk'), JSON.stringify({ TargetPath: exe }));
  await writeFile(path.join(home, '.todaysconnection-local', 'settings.json'), JSON.stringify({ institution: 'tst', databasePath: path.join(dir, 'D', '운영DB', 'institution.sqlite'), backupDirectory: path.join(dir, 'cloud') }));
  const runPs = (script, answers = [], status = '') => {
    const r = spawnSync('pwsh', ['-NoProfile', '-File', harness, '-Script', script, '-Desktop', desktop, '-Startup', startup, '-AnswersJson', JSON.stringify(answers), '-StatusJson', status], { encoding: 'utf8', env: { ...process.env, USERPROFILE: home }, timeout: 60000 });
    return r.stdout + r.stderr;
  };
  return { dir, inst, desktop, startup, home, runPs, uninstall: path.join(inst, 'uninstall.ps1') };
}

test('제거: N 이면 아무것도 지우지 않는다', { skip }, async t => {
  const f = await fixture(t);
  const out = f.runPs(f.uninstall, ['N']);
  assert.match(out, /취소했습니다/);
  assert.ok(existsSync(path.join(f.inst, 'todaysconnection-local.exe')) && existsSync(path.join(f.desktop, 'TodaysConnection Local.lnk')));
});

test('제거: 바로가기·프로그램 파일만 지우고 사람이 둔 파일·DB 폴더·설정 파일은 남긴다(폴더도 남김)', { skip }, async t => {
  const f = await fixture(t);
  await mkdir(path.join(f.inst, '운영DB'), { recursive: true });
  await writeFile(path.join(f.inst, '운영DB', 'institution.sqlite'), 'db'); await writeFile(path.join(f.inst, '내 메모.txt'), 'memo');
  await writeFile(path.join(f.inst, 'web-local-first', 'institution.sqlite'), 'db-misplaced');
  const out = f.runPs(f.uninstall, ['Y']);
  assert.match(out, /END exit=0/, out);
  for (const d of [f.desktop, f.startup]) assert.equal(existsSync(path.join(d, 'TodaysConnection Local.lnk')), false);
  for (const gone of ['todaysconnection-local.exe', 'uninstall.ps1', 'uninstall.bat', '설정-터미널.ps1', 'web-local-first/local.html', 'web-local-first/사용매뉴얼.txt']) assert.equal(existsSync(path.join(f.inst, gone)), false, gone);
  for (const kept of ['운영DB/institution.sqlite', '내 메모.txt', 'web-local-first/institution.sqlite']) assert.ok(existsSync(path.join(f.inst, kept)), `남아야 함: ${kept}`);
  assert.ok(existsSync(path.join(f.home, '.todaysconnection-local', 'settings.json')), '설정 파일 유지');
  assert.match(out, /운영 DB {3}: .*운영DB/); assert.match(out, /남김: 운영DB/);
});

test('제거: 프로그램 파일뿐이면 설치 폴더까지 지운다 · 다시 실행하면 "찾지 못했습니다"', { skip }, async t => {
  const f = await fixture(t);
  const copy = path.join(f.dir, 'uninstall-copy.ps1'); await cp(f.uninstall, copy);
  f.runPs(f.uninstall, ['Y']);
  assert.equal(existsSync(f.inst), false, '빈 설치 폴더 삭제');
  assert.ok(existsSync(path.join(f.home, '.todaysconnection-local', 'settings.json')));
  assert.match(f.runPs(copy, ['Y']), /찾지 못했습니다/);
});

test('제거: 압축을 푼 폴더(이름이 TodaysConnection-Local 아님)에서 실행하고 바로가기가 없으면 그 폴더의 파일을 건드리지 않는다', { skip }, async t => {
  const f = await fixture(t);
  for (const d of [f.desktop, f.startup]) await rm(path.join(d, 'TodaysConnection Local.lnk'));
  const zipDir = path.join(f.dir, 'todaysconnection-sync-installer'); await mkdir(zipDir);
  for (const n of ['todaysconnection-local.exe', 'install.ps1']) await writeFile(path.join(zipDir, n), 'x');
  await cp(f.uninstall, path.join(zipDir, 'uninstall.ps1'));
  assert.match(f.runPs(path.join(zipDir, 'uninstall.ps1'), ['Y']), /찾지 못했습니다/);
  assert.ok(existsSync(path.join(zipDir, 'todaysconnection-local.exe')) && existsSync(path.join(f.inst, 'todaysconnection-local.exe')));
});

test('설정-터미널: 이미 설정된 PC 면 기관코드·연결키를 묻지 않고 알린 뒤 창을 유지한다 · 서비스가 꺼져 있으면 EXIT 1', { skip }, async t => {
  const f = await fixture(t);
  const term = path.join(root, 'installer/설정-터미널.ps1');
  // 세션 열쇠 파일이 없으면(이 계정에서 켠 서비스가 아님) 설정을 멈춘다.
  const nokey = f.runPs(term, [''], JSON.stringify({ configured: true, authenticated: false, devices: [] }));
  assert.match(nokey, /세션 열쇠를 읽지 못했습니다/); assert.match(nokey, /END exit=1/);
  await writeFile(path.join(f.home, '.todaysconnection-local', 'local-session.key'), 'k'.repeat(43));
  const out = f.runPs(term, [''], JSON.stringify({ configured: true, institution: 'abc', databasePath: 'D:\\기관자료\\운영DB\\institution.sqlite' }));
  assert.match(out, /이미 설정되어 있습니다\(기관코드: abc\)/);
  assert.doesNotMatch(out, /READ-HOST\[기관코드|READ-HOST\[중계 연결키/);
  assert.match(out, /READ-HOST\[Enter를 누르면 창을 닫습니다\]/);
  const down = f.runPs(term, ['']);
  assert.match(down, /로컬 서비스가 실행 중이 아닙니다/); assert.match(down, /END exit=1/);
});
