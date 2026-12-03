#requires -version 5.1
# ★ UTF-8 "BOM 포함"으로 저장해야 한다(한국어 Windows PowerShell 5.1 이 CP949 로 읽지 않도록). 빌드가 검사한다.
$ErrorActionPreference = 'Stop'
$statusUrl = 'http://127.0.0.1:8789/api/status'
function Fail([string]$message) {
  Write-Host $message -ForegroundColor Red
  exit 1
}
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '오늘의연결 프로그램 설치 위치를 선택하세요. 업무 DB 위치는 첫 화면에서 별도로 지정합니다.'
$dialog.SelectedPath = $env:LOCALAPPDATA
if ($dialog.ShowDialog() -ne 'OK') { exit }
$target = Join-Path $dialog.SelectedPath 'TodaysConnection-Local'
$exe = Join-Path $target 'todaysconnection-local.exe'
try { New-Item -ItemType Directory -Path $target -Force | Out-Null } catch { Fail "설치 폴더를 만들 수 없습니다: $target`n다른 위치를 고르거나 쓰기 권한을 확인한 뒤 install.bat 을 다시 실행하세요." }

# 재설치: 이 설치 위치의 실행 파일이 돌고 있으면 덮어쓰기가 막힌다(시작프로그램에 등록돼 있어 대개 실행 중).
# 같은 경로의 todaysconnection-local 프로세스만 종료한다(다른 위치·다른 사용자의 프로세스는 건드리지 않는다).
$fullExe = [IO.Path]::GetFullPath($exe)
$running = @(Get-Process -Name 'todaysconnection-local' -ErrorAction SilentlyContinue | Where-Object {
  try { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -ieq $fullExe) } catch { $false }
})
if ($running.Count -gt 0) {
  Write-Host '실행 중인 이전 판을 종료합니다...'
  foreach ($p in $running) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch {}
    try { [void]$p.WaitForExit(10000) } catch {}
  }
}
$copied = $false
for ($try = 1; $try -le 5 -and -not $copied; $try++) {
  try {
    Copy-Item (Join-Path $PSScriptRoot 'todaysconnection-local.exe') $target -Force
    Copy-Item (Join-Path $PSScriptRoot 'web-local-first') $target -Recurse -Force
    # 제거 도구와 터미널 설정 도우미도 설치 폴더에 둔다(압축을 푼 폴더를 지운 뒤에도 제거·설정할 수 있게).
    foreach ($extra in @('uninstall.ps1', 'uninstall.bat', '설정-터미널.ps1')) {
      $from = Join-Path $PSScriptRoot $extra
      if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from -Destination $target -Force }
    }
    $copied = $true
  } catch {
    $lastError = $_.Exception.Message
    if ($try -lt 5) { Start-Sleep -Seconds 1 }
  }
}
if (-not $copied) {
  Fail ("프로그램 파일을 설치 폴더에 복사하지 못했습니다.`n" +
    "오늘의연결 로컬 DB 창(검은 콘솔 창)을 모두 닫거나 PC를 다시 시작한 뒤 install.bat 을 다시 실행하세요.`n" +
    "백신이 막았다면 압축을 푼 폴더를 확인해 주세요. (상세: $lastError)")
}
$shell = New-Object -ComObject WScript.Shell
# 바탕화면: 누르면 서비스를 켜고 준비되면 화면을 연다(--open). 이미 켜져 있으면 화면만 연다.
# 시작프로그램: 로그온 때 최소화 창으로 서비스만 켠다(브라우저는 열지 않음).
foreach ($item in @(@{ Folder = [Environment]::GetFolderPath('Desktop'); Args = '--open'; Style = 1 }, @{ Folder = [Environment]::GetFolderPath('Startup'); Args = ''; Style = 7 })) {
  $shortcut = $shell.CreateShortcut((Join-Path $item.Folder 'TodaysConnection Local.lnk'))
  $shortcut.TargetPath = $exe
  $shortcut.Arguments = $item.Args
  $shortcut.WorkingDirectory = $target
  $shortcut.WindowStyle = $item.Style
  $shortcut.Save()
}
Start-Process -FilePath $exe -WorkingDirectory $target
# 고정 대기 대신 서비스가 응답할 때까지 최대 약 60초 기다린다(첫 실행은 SmartScreen·백신 검사로 늦을 수 있다).
$ready = $false
for ($i = 0; $i -lt 30 -and -not $ready; $i++) {
  try { Invoke-RestMethod -Uri $statusUrl -TimeoutSec 2 -UseBasicParsing | Out-Null; $ready = $true } catch { Start-Sleep -Seconds 1 }
}
if (-not $ready) {
  Write-Host '프로그램이 아직 응답하지 않습니다. 잠시 뒤 브라우저 화면에서 새로고침(F5)하세요. 계속 열리지 않으면 바탕화면의 TodaysConnection Local 을 실행하세요.' -ForegroundColor Yellow
}
# 화면은 프로그램이 1회용 실행 토큰을 붙여 연다(주소를 직접 열면 다른 계정 차단 세션이 없어 조회·설정이 막힌다).
# 이미 실행 중이므로 --open 실행은 화면만 열고 바로 끝난다.
Start-Process -FilePath $exe -ArgumentList '--open' -WorkingDirectory $target
Write-Host '설치 완료. 열린 화면에서 기관코드, 중계 연결, 운영 DB 폴더와 기관 클라우드 백업 폴더를 지정하세요.'
Write-Host "제거하려면 설치 폴더의 uninstall.bat 을 실행하세요: $target (바로가기와 프로그램 파일만 지우고 DB·백업·설정 파일은 지우지 않습니다)."
Write-Host '이전에 다른 오늘의연결 동기화 프로그램을 쓰던 PC라면, 운영 전환 전 그 프로그램의 자동 실행을 점검하세요.'
