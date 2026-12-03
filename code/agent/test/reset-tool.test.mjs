// 현장 초기화 도구(installer/reset) 정적 점검 (2026-10-30, W14).
//   실제 동작(점검만·실행·거부 시나리오)은 pwsh 모의(winsim-out/r4/scripts/run-reset-sim.sh)로 확인한다. 여기서는 맥에서도 늘 도는
//   인코딩·안전장치 존재·배포 경로만 지킨다 — 이것이 깨지면 한국어 Windows 5.1 에서 스크립트가 통째로 깨지거나 안전장치가 빠진다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const dir = new URL('../installer/reset/', import.meta.url);
const read = (n) => readFile(new URL(n, dir));

test('초기화 도구 .ps1 은 UTF-8 BOM + CRLF, .bat 는 ASCII 전용 + CRLF(한국어 Windows 의 CP949·cmd 코드페이지)', async () => {
  const ps = await read('reset-old-sync.ps1');
  assert.deepEqual([...ps.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM 이 없으면 PowerShell 5.1 이 CP949 로 읽어 한글 경로·이름이 깨진다');
  assert.ok(!/(^|[^\r])\n/.test(ps.toString('utf8')), 'LF 단독 줄이 없다');
  for (const n of ['초기화.bat', '초기화-실행.bat']) {
    const b = await read(n);
    assert.ok([...b].every((x) => x < 0x80), `${n} 는 ASCII 만`);
    assert.ok(!/(^|[^\r])\n/.test(b.toString('latin1')), `${n} 는 CRLF 만`);
    assert.match(b.toString('latin1'), /reset-old-sync\.ps1/);
  }
  assert.doesNotMatch((await read('초기화.bat')).toString('latin1'), /-Execute/, '기본 .bat 는 점검만');
  assert.match((await read('초기화-실행.bat')).toString('latin1'), /-Execute/);
});

test('초기화 도구의 안전장치 문장이 남아 있다(PC 원본 거부 · 확인 뒤 삭제 · 위치 거부 · 확인 낱말 · takeown 안 함)', async () => {
  const s = (await read('reset-old-sync.ps1')).toString('utf8');
  for (const [이름, re] of [
    ['PC 원본 모드 근거(mode=pc)', /\$c\.mode -eq "pc"/],
    ['PC 원본 모드 근거(backupKey·db)', /-contains "backupKey"[\s\S]*-contains "db"/],
    ['PC 원본 DB 파일', /Join-Path \$r \$하위[\s\S]*\*\.sqlite/],
    ['PC 원본이면 끝내기 2', /if \(\$거부\.Count -gt 0\) \{[\s\S]{0,400}끝내기 2/],
    ['확인 실패면 끝내기 4', /if \(\$확인오류\.Count -gt 0\) \{[\s\S]{0,300}끝내기 4/],
    ['백업 위치가 지울 자리 안이면 끝내기 3', /if \(\$문제\.Count\) \{[\s\S]{0,400}끝내기 3/],
    ['확인 낱말', /if \(\$답 -ne "초기화"\)/],
    ['재귀 삭제(-Recurse) 없음', null],
  ]) {
    if (re) assert.match(s, re, 이름);
  }
  assert.doesNotMatch(s, /Remove-Item[^\r\n]*-Recurse/, '재귀 삭제를 쓰지 않는다(링크를 따라 바깥을 지우는 5.1 동작 회피)');
  assert.doesNotMatch(s, /^\s*(?:&\s*)?takeown(?:\.exe)?\s/im, 'takeown 을 실행하지 않는다');
  assert.doesNotMatch(s, /^\s*(?:&\s*)?icacls(?:\.exe)?\s/im, 'icacls 로 권한을 바꾸지 않는다');
  // 확인(ZIP 재열기·해시)이 삭제 단계보다 앞에 있다.
  assert.ok(s.indexOf('[IO.Compression.ZipFile]::OpenRead') < s.indexOf('[4/4] 지웁니다'));
  assert.ok(s.indexOf('if ($답 -ne "초기화")') < s.indexOf('Unregister-ScheduledTask'));
});

test('초기화 도구는 설치본 ZIP(사이트 공개용)에 넣지 않는다 — 현장 키트에만 따로 싣는다', async () => {
  const build = await readFile(fileURLToPath(new URL('../scripts/build.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(build, /installer\/reset|reset-old-sync|초기화\.bat/);
});
