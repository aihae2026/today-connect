import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { exec as pkgExec } from '@yao-pkg/pkg';
import { ZipArchive } from 'archiver';
import { createWriteStream } from 'node:fs';
import { INSTALL_BAT, PORTABLE_BAT, UNINSTALL_BAT, START_HERE, assertPs1Bom, FORBIDDEN_TEXT, notepadText, assertKnownDynamicRequires } from './local-first-bundle.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist/local-first');
await assertPs1Bom([path.join(root, 'installer/local-first-install.ps1'), path.join(root, 'installer/local-first-uninstall.ps1'), path.join(root, 'installer/설정-터미널.ps1')]);
await fs.rm(out, { recursive: true, force: true }); // 이전 빌드 잔여 파일이 ZIP 에 섞이지 않게
await fs.mkdir(out, { recursive: true });
const bundle = path.join(out, 'local-service.cjs');
await esbuild.build({ entryPoints: [path.join(root, 'src/local-first/service.mjs')], outfile: bundle, bundle: true, platform: 'node', target: 'node22', format: 'cjs', define: { 'import.meta.url': '__bundle_url' }, banner: { js: "const __bundle_url = require('node:url').pathToFileURL(__filename).href;" },
  // ★ 2026-11-25 build.mjs 와 같은 처리: 묶지 않는 node: 내장의 import()(service.mjs writeBackup 의 import('node:crypto'))가 CJS 묶음에 남으면
  // pkg 실행 파일에서 "A dynamic import callback was not specified." 로 죽을 수 있다. require 로 바꿔 묶게 한다.
  supported: { 'dynamic-import': false } });
// 위 supported 설정이 빠지면 import() 가 다시 남는다 — 묶음에 있으면 멈춘다(주석 속 타입 표기 import('…') 는 제외).
{
  const leftImports = (await fs.readFile(bundle, 'utf8')).split('\n').filter(line => /(?:^|[^\w$.'"`])import\(\s*["'`]/.test(line) && !/^\s*(?:\/\/|\*|\/\*)/.test(line) && !/@type|@param|@returns/.test(line));
  if (leftImports.length) throw new Error(`묶음에 import() 가 남았습니다 — pkg 실행 파일에서 "A dynamic import callback was not specified" 로 죽을 수 있습니다:\n${leftImports.slice(0, 5).join('\n')}`);
}
// pkg 의 "Cannot resolve 'mod'" 경고는 express 뷰 엔진 로더 한 곳뿐이어야 한다(local-first-bundle.mjs 주석). 다른 동적 require 가 생기면 멈춘다.
assertKnownDynamicRequires(await fs.readFile(bundle, 'utf8'));
await fs.cp(path.join(root, 'web-local-first'), path.join(out, 'web-local-first'), { recursive: true });
for (const target of ['node22-win-x64','node22-macos-arm64']) {
  const filename = target.includes('win') ? 'todaysconnection-local.exe' : 'todaysconnection-local-macos';
  await pkgExec([bundle, '--target', target, '--output', path.join(out, filename), '--no-bytecode', '--public']);
}
await fs.copyFile(path.join(root,'installer/local-first-install.ps1'),path.join(out,'install.ps1'));
await fs.writeFile(path.join(out,'install.bat'),INSTALL_BAT);
await fs.writeFile(path.join(out,'실행-휴대용.bat'),PORTABLE_BAT);
await fs.copyFile(path.join(root,'installer/local-first-uninstall.ps1'),path.join(out,'uninstall.ps1'));
await fs.writeFile(path.join(out,'uninstall.bat'),UNINSTALL_BAT);
// 메모장으로 여는 안내문은 UTF-8 BOM + CRLF(옛 메모장이 BOM 없는 UTF-8 을 CP949 로 읽고 LF 를 한 줄로 붙여 보인다).
// web-local-first/ 안의 매뉴얼은 화면(브라우저)용이라 원본 그대로 둔다.
await fs.writeFile(path.join(out,'START-HERE.txt'),notepadText(START_HERE));
await fs.writeFile(path.join(out,'사용매뉴얼.txt'),notepadText(await fs.readFile(path.join(root,'web-local-first','사용매뉴얼.txt'),'utf8')));
await fs.copyFile(path.join(root,'installer','설정-터미널.ps1'),path.join(out,'설정-터미널.ps1'));
for (const file of ['LICENSE','NOTICE','THIRD-PARTY-NOTICES.md']) await fs.copyFile(path.join(root,'..',file),path.join(out,file));
await assertPs1Bom([path.join(out,'install.ps1'), path.join(out,'uninstall.ps1'), path.join(out,'설정-터미널.ps1')]);
// 공개 배포본 문구 검사: 안내문·스크립트·화면 파일에 특정 기관코드·운영 주소·내부 검수 문구가 없어야 한다.
{
  const texts = ['install.bat','install.ps1','uninstall.bat','uninstall.ps1','실행-휴대용.bat','설정-터미널.ps1','START-HERE.txt','사용매뉴얼.txt'].map(f => path.join(out, f));
  for (const f of await fs.readdir(path.join(out,'web-local-first'))) texts.push(path.join(out,'web-local-first',f));
  const hits = [];
  for (const f of texts) { const t = await fs.readFile(f,'utf8'); for (const re of FORBIDDEN_TEXT) if (re.test(t)) hits.push(`${path.basename(f)}: ${re}`); }
  if (hits.length) throw new Error(`배포 ZIP 금지 문구: ${hits.join(' · ')}`);
}
const zipFile=path.join(root,'dist/todaysconnection-local-first-windows.zip');
await new Promise((resolve,reject)=>{
  const output=createWriteStream(zipFile), archive=new ZipArchive({zlib:{level:9}});
  output.on('close',resolve);output.on('error',reject);archive.on('error',reject);archive.pipe(output);
  for(const file of ['todaysconnection-local.exe','install.bat','install.ps1','uninstall.bat','uninstall.ps1','실행-휴대용.bat','설정-터미널.ps1','START-HERE.txt','사용매뉴얼.txt','LICENSE','NOTICE','THIRD-PARTY-NOTICES.md']) archive.file(path.join(out,file),{name:file});
  archive.directory(path.join(out,'web-local-first'),'web-local-first');archive.finalize();
});
const portableZip=path.join(root,'dist/todaysconnection-local-first-portable.zip');
await new Promise((resolve,reject)=>{
  const output=createWriteStream(portableZip), archive=new ZipArchive({zlib:{level:9}});
  output.on('close',resolve);output.on('error',reject);archive.on('error',reject);archive.pipe(output);
  for(const file of ['todaysconnection-local.exe','실행-휴대용.bat','설정-터미널.ps1','START-HERE.txt','사용매뉴얼.txt','LICENSE','NOTICE','THIRD-PARTY-NOTICES.md']) archive.file(path.join(out,file),{name:file});
  archive.directory(path.join(out,'web-local-first'),'web-local-first');archive.finalize();
});
console.log(`실행본 폴더: ${out}`);
console.log(`Windows 설치 ZIP: ${zipFile}`);
console.log(`Windows 휴대용 ZIP: ${portableZip}`);
