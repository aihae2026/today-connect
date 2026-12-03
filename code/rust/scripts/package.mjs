#!/usr/bin/env node
// Rust 판 Windows 배포 ZIP 만들기 — agent/scripts/build.mjs · build-local-first.mjs 와 **같은 배치**에 실행 파일만 Rust 로 바꾼다.
//
//   node rust/scripts/package.mjs [--out <폴더>] [--no-build] [--reset-kit]
//
// 만드는 것(<폴더>, 기본 rust/dist):
//   todaysconnection-pc-original-installer.zip   동기화 프로그램 설치본(설치.bat = server 모드 · pc-original-install.bat = PC 원본 모드)
//                                                 오늘의연결-동기화-설치본/오늘의연결-동기화.exe ← Rust todaysconnection-sync.exe 이름만 바꿈
//   todaysconnection-local-first-windows.zip     local-first 설치용(install.bat) — Rust todaysconnection-local.exe
//   todaysconnection-local-first-portable.zip    local-first 휴대용(실행-휴대용.bat)
//   todaysconnection-reset-kit.zip (--reset-kit) 옛 동기화 프로그램 초기화 도구(현장 키트 — 설치본 ZIP 에는 절대 넣지 않는다)
//   SHA256SUMS.txt
//
// ★ 설치 스크립트(agent/installer/*)는 **바꾸지 않고** 그대로 싣는다. Rust 실행 파일은 JS 판과 같은 이름·같은 인자
//   (--background → logs\오늘의연결.log, --config, --migrate, --runtime-version 의 pcOk)·같은 포트(8788/8789)·같은 화면 API
//   (/api/shutdown, /api/status)를 지키므로 install.ps1·uninstall.ps1·local-first-*.ps1·reset-old-sync.ps1 이 그대로 맞는다.
// ★ Node 런타임이 없다 — pkg·esbuild 단계가 없고, 화면 파일(agent/web, agent/web-local-first)은 실행 파일에 들어 있다.
//   local-first ZIP 의 web-local-first/ 폴더는 install.ps1 이 Copy-Item 으로 복사하므로(없으면 설치가 멈춘다) 그대로 싣는다.
// ★ .ps1 은 UTF-8 BOM 필수(Windows PowerShell 5.1 + 한국어 Windows 는 BOM 없는 파일을 CP949 로 읽는다) — 빌드가 검사한다.
// ★ ZIP 안 한글 이름은 UTF-8 플래그(범용 비트 11) + NFC — 빌드가 중앙 디렉터리를 직접 읽어 검사한다(build.mjs 와 같은 이유).
import fs from 'node:fs/promises';
import { createWriteStream, readFileSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const RUST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = path.resolve(RUST, '..');
const AGENT = path.join(ROOT, 'agent');
const arg = (name, def = null) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : def; };
const OUT = path.resolve(arg('--out', path.join(RUST, 'dist')));
const TARGET = 'x86_64-pc-windows-gnu';
const EXE_DIR = path.join(RUST, 'target', TARGET, 'release');
const log = t => console.log(t);

// archiver 는 agent/ 의 의존성을 빌려 쓴다(build.mjs 와 같은 압축기 — UTF-8 이름 플래그를 세운다).
const req = createRequire(path.join(AGENT, 'package.json'));
const { ZipArchive } = await import(pathToFileURL(req.resolve('archiver')).href);
const { INSTALL_BAT, PORTABLE_BAT, UNINSTALL_BAT, START_HERE, assertPs1Bom, FORBIDDEN_TEXT, notepadText, hasBom } =
  await import(pathToFileURL(path.join(AGENT, 'scripts/local-first-bundle.mjs')).href);

// ── 1. Windows 실행 파일 빌드 ───────────────────────────────────────────
if (!process.argv.includes('--no-build')) {
  log(`[1/5] cargo build --release --target ${TARGET}`);
  const cargo = process.env.CARGO || '/opt/homebrew/opt/rustup/bin/cargo';
  execFileSync(cargo, ['build', '--release', '--target', TARGET], { cwd: RUST, stdio: 'inherit',
    env: { ...process.env, PATH: `/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:${process.env.PATH}` } });
} else log('[1/5] 빌드 건너뜀(--no-build)');
const SYNC_EXE = path.join(EXE_DIR, 'todaysconnection-sync.exe');
const LOCAL_EXE = path.join(EXE_DIR, 'todaysconnection-local.exe');
for (const f of [SYNC_EXE, LOCAL_EXE]) {
  const b = readFileSync(f);
  if (b[0] !== 0x4d || b[1] !== 0x5a) throw new Error(`Windows 실행 파일(MZ)이 아닙니다: ${f}`);
  const pe = b.readUInt32LE(0x3c);
  if (b.readUInt16LE(pe + 4) !== 0x8664) throw new Error(`x64 실행 파일이 아닙니다: ${f}`);
  log(`      ${path.basename(f)} ${(b.length / 1024 / 1024).toFixed(1)} MB (PE x64)`);
}

const STAGE = path.join(OUT, 'stage');
await fs.rm(STAGE, { recursive: true, force: true });
await fs.mkdir(STAGE, { recursive: true });
const crlf = t => t.replace(/\r?\n/g, '\r\n');
const bomCrlf = t => '﻿' + crlf(t.replace(/^﻿/, ''));
async function put(to, data) { await fs.mkdir(path.dirname(to), { recursive: true }); await fs.writeFile(to, data); }
async function copy(from, to) { await fs.mkdir(path.dirname(to), { recursive: true }); await fs.copyFile(from, to); }

// ── 2. 동기화 프로그램 설치본(build.mjs 4단계와 같은 배치) ──────────────────
log('[2/5] 동기화 프로그램 설치본 폴더(오늘의연결-동기화-설치본)');
const PC = path.join(STAGE, '오늘의연결-동기화-설치본');
await copy(SYNC_EXE, path.join(PC, '오늘의연결-동기화.exe'));
for (const [from, to] of [
  ['installer/설치.bat', '설치.bat'], ['installer/pc-original-install.bat', 'pc-original-install.bat'], ['installer/제거.bat', '제거.bat'],
  ['installer/회원명부-양식.csv', '회원명부-양식.csv'], ['../LICENSE', 'LICENSE'], ['../NOTICE', 'NOTICE'], ['../THIRD-PARTY-NOTICES.md', 'THIRD-PARTY-NOTICES.md'],
]) await copy(path.join(AGENT, from), path.join(PC, to));
await put(path.join(PC, '안내.txt'), bomCrlf(await fs.readFile(path.join(AGENT, 'installer/안내.txt'), 'utf8')));
for (const n of ['install.ps1', 'uninstall.ps1']) await put(path.join(PC, 'scripts', n), bomCrlf(await fs.readFile(path.join(AGENT, 'installer/scripts', n), 'utf8')));
await put(path.join(PC, 'config.example.json'), crlf(await fs.readFile(path.join(AGENT, 'config.example.json'), 'utf8'))); // BOM 없음(그대로 config.json 으로 복사하는 경로)
await assertPs1Bom([path.join(PC, 'scripts/install.ps1'), path.join(PC, 'scripts/uninstall.ps1')]);
for (const b of ['설치.bat', 'pc-original-install.bat', '제거.bat']) {
  if (/[^\x00-\x7F]/.test(await fs.readFile(path.join(PC, b), 'latin1'))) throw new Error(`.bat 에 ASCII 밖 문자가 있습니다(cmd 코드페이지): ${b}`);
}

// ── 3. local-first(build-local-first.mjs 와 같은 배치) ─────────────────────
log('[3/5] local-first 폴더');
const LF = path.join(STAGE, 'local-first');
await assertPs1Bom([path.join(AGENT, 'installer/local-first-install.ps1'), path.join(AGENT, 'installer/local-first-uninstall.ps1'), path.join(AGENT, 'installer/설정-터미널.ps1')]);
await copy(LOCAL_EXE, path.join(LF, 'todaysconnection-local.exe'));
await fs.cp(path.join(AGENT, 'web-local-first'), path.join(LF, 'web-local-first'), { recursive: true });
await copy(path.join(AGENT, 'installer/local-first-install.ps1'), path.join(LF, 'install.ps1'));
await put(path.join(LF, 'install.bat'), INSTALL_BAT);
await put(path.join(LF, '실행-휴대용.bat'), PORTABLE_BAT);
await copy(path.join(AGENT, 'installer/local-first-uninstall.ps1'), path.join(LF, 'uninstall.ps1'));
await put(path.join(LF, 'uninstall.bat'), UNINSTALL_BAT);
await put(path.join(LF, 'START-HERE.txt'), notepadText(START_HERE));
await put(path.join(LF, '사용매뉴얼.txt'), notepadText(await fs.readFile(path.join(AGENT, 'web-local-first/사용매뉴얼.txt'), 'utf8')));
await copy(path.join(AGENT, 'installer/설정-터미널.ps1'), path.join(LF, '설정-터미널.ps1'));
for (const f of ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']) await copy(path.join(ROOT, f), path.join(LF, f));
await assertPs1Bom([path.join(LF, 'install.ps1'), path.join(LF, 'uninstall.ps1'), path.join(LF, '설정-터미널.ps1')]);
{ // 공개 배포본 금지 문구(build-local-first.mjs 와 같은 검사)
  const texts = ['install.bat', 'install.ps1', 'uninstall.bat', 'uninstall.ps1', '실행-휴대용.bat', '설정-터미널.ps1', 'START-HERE.txt', '사용매뉴얼.txt'].map(f => path.join(LF, f));
  for (const f of await fs.readdir(path.join(LF, 'web-local-first'))) texts.push(path.join(LF, 'web-local-first', f));
  const hits = [];
  for (const f of texts) { const t = await fs.readFile(f, 'utf8'); for (const re of FORBIDDEN_TEXT) if (re.test(t)) hits.push(`${path.basename(f)}: ${re}`); }
  if (hits.length) throw new Error(`배포 ZIP 금지 문구: ${hits.join(' · ')}`);
}

// ── 4. 압축 + 검사 ─────────────────────────────────────────────────────
log('[4/5] 압축(UTF-8 이름 플래그·NFC 검사)');
async function walk(dir, prefix) {
  const out = [];
  for (const e of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const real = path.join(dir, e.name), name = (prefix ? `${prefix}/${e.name}` : e.name).normalize('NFC');
    if (e.isDirectory()) out.push(...await walk(real, name)); else out.push({ real, name });
  }
  return out;
}
async function zip(file, entries) {
  await fs.rm(file, { force: true });
  await new Promise((resolve, reject) => {
    const o = createWriteStream(file), z = new ZipArchive({ zlib: { level: 9 } });
    o.on('close', resolve); o.on('error', reject); z.on('error', reject); z.on('warning', e => log(`        ⚠ ${e.message}`));
    z.pipe(o);
    for (const e of entries) z.file(e.real, { name: e.name, date: new Date('2026-10-30T00:00:00Z'), mode: e.name.endsWith('.exe') ? 0o755 : 0o644 });
    z.finalize();
  });
  // 중앙 디렉터리를 EOCD 에서 정확히 걷는다(build.mjs 와 같은 검사).
  const buf = await fs.readFile(file);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error(`EOCD 없음: ${file}`);
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16); const names = [], bad = [];
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) { bad.push('중앙 디렉터리 이상'); break; }
    const flag = buf.readUInt16LE(p + 8), [ln, le, lc] = [buf.readUInt16LE(p + 28), buf.readUInt16LE(p + 30), buf.readUInt16LE(p + 32)];
    const name = buf.toString('utf8', p + 46, p + 46 + ln);
    if (/[^\x00-\x7F]/.test(name)) { if (!(flag & 0x800)) bad.push(`UTF-8 플래그 없음: ${name}`); if (name.normalize('NFC') !== name) bad.push(`NFC 아님: ${name}`); }
    names.push(name); p += 46 + ln + le + lc;
  }
  if (bad.length || n !== entries.length) { await fs.rm(file, { force: true }); throw new Error(`${path.basename(file)}: ${bad.join(' · ') || `항목 수 ${n} ≠ ${entries.length}`}`); }
  const ko = names.filter(x => /[^\x00-\x7F]/.test(x)).length;
  log(`      ${path.basename(file)} — 항목 ${n} · 한글 이름 ${ko}건 UTF-8 플래그·NFC 확인 · ${(buf.length / 1024 / 1024).toFixed(1)} MB`);
  return names;
}
await fs.mkdir(OUT, { recursive: true });
const made = [];
const pcZip = path.join(OUT, 'todaysconnection-pc-original-installer.zip');
await zip(pcZip, await walk(PC, '오늘의연결-동기화-설치본')); made.push(pcZip);
const lfFiles = n => [...n.map(f => ({ real: path.join(LF, f), name: f.normalize('NFC') }))];
const lfWeb = await walk(path.join(LF, 'web-local-first'), 'web-local-first');
const lfZip = path.join(OUT, 'todaysconnection-local-first-windows.zip');
await zip(lfZip, [...lfFiles(['todaysconnection-local.exe', 'install.bat', 'install.ps1', 'uninstall.bat', 'uninstall.ps1', '실행-휴대용.bat', '설정-터미널.ps1', 'START-HERE.txt', '사용매뉴얼.txt', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']), ...lfWeb]); made.push(lfZip);
const ptZip = path.join(OUT, 'todaysconnection-local-first-portable.zip');
await zip(ptZip, [...lfFiles(['todaysconnection-local.exe', '실행-휴대용.bat', '설정-터미널.ps1', 'START-HERE.txt', '사용매뉴얼.txt', 'LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES.md']), ...lfWeb]); made.push(ptZip);
if (process.argv.includes('--reset-kit')) {
  // 현장 초기화 도구 — 설치본 ZIP 과 **따로**(사이트 공개 설치본에 지우는 도구를 싣지 않는다).
  const R = path.join(AGENT, 'installer/reset');
  await assertPs1Bom([path.join(R, 'reset-old-sync.ps1')]);
  const rk = path.join(OUT, 'todaysconnection-reset-kit.zip');
  await zip(rk, await walk(R, '오늘의연결-초기화도구')); made.push(rk);
}
// 설치본 ZIP 에 초기화 도구가 섞이지 않았는지
for (const z of [pcZip, lfZip, ptZip]) if ((await fs.readFile(z)).includes(Buffer.from('reset-old-sync'))) throw new Error(`설치본에 초기화 도구가 들어갔습니다: ${z}`);

// ── 5. SHA256SUMS ─────────────────────────────────────────────────────
log('[5/5] SHA256SUMS.txt');
const sums = [];
for (const f of made) sums.push(`${crypto.createHash('sha256').update(await fs.readFile(f)).digest('hex')}  ${path.basename(f)}`);
await fs.writeFile(path.join(OUT, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
await fs.rm(STAGE, { recursive: true, force: true });
for (const s of sums) log(`      ${s}`);
log(`끝 — ${OUT}`);
export { hasBom };
