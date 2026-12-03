// 로컬 원본 DB 배포 ZIP 에 들어가는 안내문·배치 파일 문구와 검사. build-local-first.mjs 와 시험(test/local-first-bundle.test.mjs)이 함께 쓴다.
// ★ 다른 기관이 ZIP 을 받아 그대로 쓰는 공개 배포본이다. 특정 기관코드·운영 주소를 기본값·예시로 넣지 않는다.
import fs from 'node:fs/promises';

const crlf = lines => lines.join('\r\n') + '\r\n';
const STATUS_WAIT = "powershell.exe -NoProfile -ExecutionPolicy Bypass -Command \"for($i=0;$i -lt 30;$i++){try{Invoke-RestMethod -Uri http://127.0.0.1:8789/api/status -TimeoutSec 2 -UseBasicParsing|Out-Null;break}catch{Start-Sleep -Seconds 1}}\"";

// .bat 은 콘솔 코드페이지(한국어 Windows = CP949)로 읽히므로 ASCII 만 쓴다(창 제목 포함).
export const INSTALL_BAT = crlf(['@echo off', 'title TodaysConnection Local - Install', 'powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File "%~dp0install.ps1"', 'pause']);
export const PORTABLE_BAT = crlf([
  '@echo off',
  'title TodaysConnection Local',
  'start "TodaysConnection Local" "%~dp0todaysconnection-local.exe"',
  'rem Wait until the local service answers (up to about 60 seconds), then open the screen.',
  STATUS_WAIT,
  'rem The screen needs a one-time launch token from the program itself (not a plain http://127.0.0.1 or http://localhost address).',
  '"%~dp0todaysconnection-local.exe" --open',
]);
// 제거: 같은 줄의 "& exit /b" 는 uninstall.ps1 이 이 .bat 파일 자신을 지운 뒤에도 cmd 가 다음 줄을 읽으러 가지 않게 한다
// ("배치 파일을 찾을 수 없습니다" 방지). 결과를 읽을 시간은 uninstall.ps1 의 마지막 Enter 대기가 준다.
export const UNINSTALL_BAT = crlf([
  '@echo off',
  'title TodaysConnection Local - Uninstall',
  'rem Removes the shortcuts and program files only. Database, backups and settings are kept.',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" & exit /b',
]);

export const START_HERE = crlf([
  '오늘의연결 로컬 DB (로컬 원본 DB 방식) — 처음 읽어 주세요',
  '',
  '[설치용 ZIP] 압축을 푼 폴더의 install.bat 을 실행합니다. 설치 위치를 고르면 프로그램을 복사하고 바탕화면·시작프로그램 바로가기를 만든 뒤 로컬 화면을 엽니다.',
  '  "Windows의 PC 보호"(SmartScreen) 창이 뜨면: 받은 곳(기관 담당자·공식 저장소)을 확인한 뒤 [추가 정보] → [실행]을 누릅니다. 실행 파일에 코드 서명이 없어 나오는 경고입니다.',
  '[휴대용 ZIP] 설치하지 않고 쓰려면 실행-휴대용.bat 을 실행합니다. 바로가기를 만들지 않습니다.',
  '[화면 열기] 로컬 화면은 항상 바탕화면의 TodaysConnection Local 바로가기(휴대용은 실행-휴대용.bat)로 엽니다. 주소(http://127.0.0.1:8789 또는 http://localhost:8789)를 직접 열거나 즐겨찾기로 열면 조회·설정이 막힙니다(이 PC 의 다른 Windows 계정이 명부를 보지 못하게 하는 보호).',
  '',
  '[처음 설정] 열린 화면에서 기관코드·중계 서버 주소·중계 연결키·운영 DB 폴더·백업 폴더를 입력합니다.',
  '  운영 DB 폴더는 이 PC 의 로컬 폴더(예: D:\\기관자료\\운영DB)로, 클라우드 동기화·공유 폴더 밖에 둡니다. 백업 폴더는 기관 클라우드 폴더를 써도 됩니다(암호화 사본).',
  '  이 값들은 각 기관의 중계 서버 운영자(기관 담당자)에게 받습니다. 프로그램에는 기본값이 없습니다.',
  '  화면 대신 설정-터미널.ps1 을 마우스 오른쪽 버튼 → "PowerShell에서 실행"으로 실행해 값을 붙여 넣을 수도 있습니다.',
  '[업무 입력] 기관 업무 화면(https://<중계 서버 주소>/<기관코드>)에서 합니다. 로컬 화면은 조회 전용입니다.',
  '[설정 파일] 사용자 홈의 .todaysconnection-local\\settings.json 에 기기 암호화키와 백업 복구키가 들어 있습니다. 보호된 별도 장소에 사본을 보관하십시오.',
  '[자세한 안내] 사용매뉴얼.txt',
  '',
  '알려진 한계',
  '- 실행 파일에 코드 서명이 없어 Windows SmartScreen·백신이 경고하거나 첫 실행을 늦출 수 있습니다. 받은 곳을 확인한 뒤 "추가 정보 → 실행"을 선택하십시오.',
  '- 설정 파일과 원본 DB 의 보호는 Windows 계정과 폴더 권한에 의존합니다. 공용 계정 PC·여러 사람이 쓰는 공유 폴더에 DB 를 두지 마십시오.',
  '- 여러 사람이 Windows 계정을 나눠 쓰는 PC 에서는 사용을 제한하십시오. 다른 계정의 접근은 세션으로 막습니다.',
  '- 프로그램을 켜 둔 콘솔 창을 닫으면 서비스가 멈춥니다. 다시 켜려면 바탕화면의 TodaysConnection Local 을 실행합니다.',
  '- 제거: 설치 폴더(또는 압축을 푼 폴더)의 uninstall.bat 을 실행합니다. 바로가기와 프로그램 파일만 지우고 운영 DB·백업·설정 파일은 지우지 않습니다. 휴대용은 압축을 푼 폴더를 지우면 됩니다.',
  '- 이 배포본은 Windows 가상 시험(macOS 에서 빌드·PowerShell 5.1 인코딩·설치 모의 실행)으로 확인했습니다. 실제 Windows 기기 검수는 하지 않았으며, 확인한 범위와 실제 기기에서 남은 확인 사항은 소스 저장소의 docs/local-first-runtime.md 를 참조하십시오.',
]);

const BOM = [0xef, 0xbb, 0xbf];
/** 메모장(옛 Windows 10 포함)에서 한글·줄바꿈이 깨지지 않게: UTF-8 BOM + CRLF. 이미 BOM 이 있으면 두 번 붙이지 않는다. */
export const notepadText = text => '\uFEFF' + String(text).replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n');
export const hasBom = bytes => bytes.length >= 3 && BOM.every((b, i) => bytes[i] === b);
/** ZIP 에 넣을 .ps1 이 UTF-8 BOM 으로 시작하지 않으면 빌드를 멈춘다(PowerShell 5.1 + 한국어 Windows 는 BOM 없는 파일을 CP949 로 읽는다). */
export async function assertPs1Bom(files) {
  const missing = [];
  for (const file of files) if (!hasBom(await fs.readFile(file))) missing.push(file);
  if (missing.length) throw new Error(`UTF-8 BOM 이 없는 PowerShell 파일: ${missing.join(', ')} — BOM 포함 UTF-8 로 저장하십시오.`);
}
// 공개 배포 ZIP 안 텍스트에 남으면 안 되는 것(특정 기관코드·운영 주소·내부 검수 문구).
export const FORBIDDEN_TEXT = [/\byh\b/i, /today\.connectnai/i, /workers\.dev/i, /검증용/, /검수는 아직/];

// pkg 빌드 경고 "Cannot resolve 'mod'" 의 출처를 고정한다. 묶음(local-service.cjs) 안에서 인자가 문자열이 아닌 require 는
// express 의 뷰 엔진 로더(lib/view.js: `require(mod).__express`) 하나뿐이어야 한다. 그 줄은 res.render/app.render 로만 닿는데
// 로컬 서비스는 render 를 쓰지 않으므로(시험이 확인) 실행 중에 닿지 않는다. 다른 동적 require 가 새로 생기면 빌드를 멈춘다
// — 실행 파일 안에 그 모듈이 없어 실행 중 죽을 수 있기 때문이다.
export function dynamicRequires(code) {
  const found = [];
  const re = /(?<![\w$.])require\(\s*([^'"`\s)][^)]*)\)/g;
  for (const m of String(code).matchAll(re)) {
    const lineStart = code.lastIndexOf('\n', m.index) + 1, lineEnd = code.indexOf('\n', m.index);
    found.push({ arg: m[1].trim(), line: code.slice(lineStart, lineEnd < 0 ? undefined : lineEnd).trim() });
  }
  return found;
}
export function assertKnownDynamicRequires(code) {
  const unknown = dynamicRequires(code).filter(d => !(d.arg === 'mod' && /require\(mod\)\.__express/.test(d.line)));
  if (unknown.length) throw new Error(`묶음에 알 수 없는 동적 require 가 있습니다(실행 파일에서 실패할 수 있음): ${unknown.map(d => d.line).join(' | ')}`);
}
