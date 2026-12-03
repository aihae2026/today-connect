# 실제 Windows에서 실행할 수 있는 설치 검수 스크립트. 관리자 권한을 요구하지 않는다.
# ★ UTF-8 "BOM 포함"으로 저장해야 한다(한국어 Windows PowerShell 5.1 은 BOM 없는 .ps1 을 CP949 로 읽어 한글이 깨진다).
# 사용: agent 폴더에서 npm run package:local 로 ZIP 을 만든 뒤  powershell -ExecutionPolicy Bypass -File deploy\windows-install-check.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot   # = agent\
$zip = Join-Path $root 'dist\todaysconnection-local-first-windows.zip'
if (-not (Test-Path $zip)) { throw "설치 ZIP이 없습니다: $zip (agent 폴더에서 npm run package:local 을 먼저 실행하세요)" }
$already = $false
try { Invoke-RestMethod http://127.0.0.1:8789/api/status -TimeoutSec 2 | Out-Null; $already = $true } catch { }
if ($already) { throw '이미 8789 포트에서 로컬 서비스가 실행 중입니다. 끈 뒤 다시 실행하세요(검수 결과가 섞이지 않게).' }
$scratch = Join-Path $env:TEMP ('tc-install-check-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $scratch | Out-Null
$p = $null
try {
  Expand-Archive -Path $zip -DestinationPath $scratch -Force
  foreach ($file in @('install.bat','install.ps1','uninstall.bat','uninstall.ps1','todaysconnection-local.exe','web-local-first\local.html','web-local-first\web.html')) {
    if (-not (Test-Path (Join-Path $scratch $file))) { throw "필수 파일 없음: $file" }
  }
  $blocked = Get-ChildItem $scratch -Recurse -File | Get-Item -Stream Zone.Identifier -ErrorAction SilentlyContinue
  if ($blocked) { Write-Warning 'Zone.Identifier가 남아 있습니다. 설치 전 ZIP 속성에서 차단 해제를 확인하세요.' }
  $exe = Join-Path $scratch 'todaysconnection-local.exe'
  $p = Start-Process $exe -PassThru -WindowStyle Hidden -WorkingDirectory $scratch
  # 첫 실행은 SmartScreen·백신 검사로 늦을 수 있어 고정 대기 대신 최대 60초까지 응답을 기다린다.
  $ok = $false
  for ($i = 0; $i -lt 60 -and -not $ok; $i++) {
    if ($p.HasExited) { throw "실행파일이 즉시 종료되었습니다 (ExitCode=$($p.ExitCode))" }
    try { $r = Invoke-WebRequest http://127.0.0.1:8789/api/status -UseBasicParsing -TimeoutSec 2; $ok = ($r.StatusCode -eq 200) } catch { Start-Sleep -Seconds 1 }
  }
  if (-not $ok) { throw '로컬 상태 API가 60초 안에 응답하지 않습니다.' }
  Write-Host 'PASS: ZIP 압축 해제·실행·localhost 상태 API'
} finally {
  if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; try { [void]$p.WaitForExit(10000) } catch {} }
  Remove-Item $scratch -Recurse -Force -ErrorAction SilentlyContinue
}
