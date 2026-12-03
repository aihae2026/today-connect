# 오늘의연결 로컬 DB — 터미널 설정 도우미 (Windows PowerShell 5.1+)
# ★ 이 파일은 UTF-8 "BOM 포함"으로 저장해야 합니다. BOM 이 없으면 한국어 Windows 의 PowerShell 5.1 이
#   CP949 로 읽어 구문 오류로 실행되지 않습니다(빌드 스크립트와 시험이 검사합니다).
$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8789'
$onWindows = [IO.Path]::DirectorySeparatorChar -eq '\'
$exitCode = 0

function AskRequired([string]$label, [string]$hint, [string]$pattern, [string]$problem) {
  for ($try = 1; $try -le 5; $try++) {
    $value = Read-Host "$label$hint"
    if ($null -eq $value) { $value = '' }
    $value = ([string]$value).Trim().Trim('"').Trim()
    if ($value -and (-not $pattern -or $value -match $pattern)) { return $value }
    if ($value) { Write-Host "  ${problem}" -ForegroundColor Yellow } else { Write-Host "  ${label}은(는) 꼭 입력해야 합니다. 기관 담당자에게 받은 값을 붙여 넣으세요." -ForegroundColor Yellow }
  }
  throw "${label}을(를) 입력하지 않아 설정을 멈췄습니다."
}
function AskOptional([string]$label) {
  $value = Read-Host $label
  if ($null -eq $value) { return '' }
  return ([string]$value).Trim().Trim('"').Trim()
}
function AskSecret([string]$label) {
  for ($try = 1; $try -le 5; $try++) {
    $secure = Read-Host $label -AsSecureString
    # 평문 변환은 이 프로세스 메모리 안에서만 합니다(화면·파일에 남기지 않음).
    $plain = if ($secure -is [Security.SecureString]) { [Net.NetworkCredential]::new('', $secure).Password } else { [string]$secure }
    $plain = ([string]$plain).Trim().Trim('"').Trim()
    if ($plain.Length -ge 32) { return $plain }
    Write-Host '  중계 연결키는 32자 이상입니다. 담당자에게 받은 키 전체를 붙여 넣으세요.' -ForegroundColor Yellow
  }
  throw '중계 연결키를 입력하지 않아 설정을 멈췄습니다.'
}
function PrepareFolder([string]$label, [string]$value, [bool]$optional = $false) {
  if ([string]::IsNullOrWhiteSpace($value)) { if ($optional) { return '' }; throw "${label} 경로를 입력해 주세요." }
  $value = $value.Trim().Trim('"')
  if ($onWindows) {
    $value = $value.Replace('/', '\')
    $full = ($value -match '^[A-Za-z]:\\') -or ($value -match '^\\\\[^\\]+\\[^\\]+')
  } else { $full = [IO.Path]::IsPathRooted($value) }
  if (-not $full) { throw "${label}은(는) D:\기관자료\운영DB 처럼 드라이브 문자로 시작하는 전체 경로여야 합니다(백업 폴더는 \\서버\공유폴더 형식도 됩니다)." }
  try { New-Item -ItemType Directory -Path $value -Force -ErrorAction Stop | Out-Null } catch { throw "${label} 폴더를 만들거나 열 수 없습니다: $value" }
  $probe = Join-Path $value ('.tc-write-test-' + [guid]::NewGuid().ToString('N'))
  try { [IO.File]::WriteAllText($probe, 'ok'); Remove-Item -LiteralPath $probe -Force -ErrorAction Stop } catch { throw "${label}에 쓰기 권한이 없습니다: $value" }
  # .ProviderPath: UNC 경로도 \\서버\공유\… 그대로(.Path 는 Microsoft.PowerShell.Core\FileSystem:: 접두어가 붙는다).
  return (Resolve-Path -LiteralPath $value).ProviderPath
}

try {
  $status = $null
  try { $status = Invoke-RestMethod "$base/api/status" -TimeoutSec 3 } catch {
    throw '로컬 서비스가 실행 중이 아닙니다. 먼저 설치 폴더의 todaysconnection-local.exe(또는 바탕화면 바로가기)를 실행한 뒤 다시 실행하세요.'
  }
  # 다른 Windows 계정 차단: 서비스가 켤 때마다 이 계정 전용 폴더에 쓰는 열쇠 파일을 읽어 X-TC-Local-Key 헤더로 보낸다.
  $settingsFile = if ($env:TC_LOCAL_CONFIG) { $env:TC_LOCAL_CONFIG } else { Join-Path (Join-Path $env:USERPROFILE '.todaysconnection-local') 'settings.json' }
  $keyFile = Join-Path (Split-Path -Parent $settingsFile) 'local-session.key'
  $key = $null
  try { $key = ([IO.File]::ReadAllText($keyFile)).Trim() } catch { }
  if (-not $key) { throw '로컬 서비스의 세션 열쇠를 읽지 못했습니다. 이 Windows 계정에서 todaysconnection-local.exe(또는 바탕화면 바로가기)를 실행한 뒤 다시 실행하세요.' }
  $auth = @{ 'X-TC-Local-Key' = $key }
  $status = Invoke-RestMethod "$base/api/status" -Headers $auth -TimeoutSec 3
  # 이미 설정된 PC 면 값을(연결키까지) 다시 묻지 않고 바로 알린다 — 서비스는 기존 설정을 바꾸지 않는다.
  if ($status -and $status.configured) {
    Write-Host "이미 설정되어 있습니다(기관코드: $($status.institution)). 설정은 바꾸지 않습니다." -ForegroundColor Yellow
    if ($status.databasePath) { Write-Host "운영 DB: $($status.databasePath)" }
    Write-Host '위치 변경은 서비스를 끈 뒤 이관 절차를 이용해 주세요(사용매뉴얼.txt).'
    return
  }
  Write-Host '오늘의연결 로컬 DB 터미널 설정' -ForegroundColor Cyan
  Write-Host '기관 담당자(중계 서버 운영자)에게 받은 값을 복사해 붙여넣고 Enter를 누르세요. 기본값은 없습니다. 취소하려면 Ctrl+C를 누릅니다.'
  $institution = AskRequired '기관코드' ' (영문 소문자·숫자·하이픈)' '^[a-z0-9-]{1,40}$' '기관코드는 영문 소문자·숫자·하이픈 40자 이내입니다.'
  $relayUrl = AskRequired '중계 서버 주소' ' (예: https://<기관 중계 서버 주소>)' '^(https://|http://(localhost|127\.0\.0\.1)([:/]|$))' '중계 서버 주소는 https:// 로 시작하는 전체 주소여야 합니다.'
  $agentToken = AskSecret '중계 연결키 (붙여넣어도 화면에 표시되지 않음)'
  $databaseDirectory = PrepareFolder '운영 DB 폴더' (AskOptional '운영 DB 폴더 — 이 PC 의 로컬 폴더, 클라우드 동기화·공유 폴더 밖 (예: D:\기관자료\운영DB)')
  $backupDirectory = PrepareFolder '클라우드 백업 폴더' (AskOptional '클라우드 백업 폴더 (선택 — 기관 OneDrive·Google Drive 폴더 또는 \\서버\공유폴더, 비우려면 Enter)') $true
  $body = @{ institution = $institution; relayUrl = $relayUrl; agentToken = $agentToken; databaseDirectory = $databaseDirectory; backupDirectory = $backupDirectory } | ConvertTo-Json -Compress
  $agentToken = $null
  try {
    $result = Invoke-RestMethod "$base/api/setup" -Method Post -Headers @{ Origin = $base; 'X-TC-Local-Key' = $key } -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 15
    $body = $null
    Write-Host '설정이 저장되었습니다.' -ForegroundColor Green
    Write-Host "운영 DB: $databaseDirectory"
    if ($backupDirectory) { Write-Host "백업: $backupDirectory" }
    if ($result.warning) { Write-Host "주의: $($result.warning)" -ForegroundColor Yellow }
  } catch {
    $body = $null
    $message = $_.ErrorDetails.Message
    if ($message) { try { $message = ($message | ConvertFrom-Json).error } catch {} }
    if (-not $message) { $message = $_.Exception.Message }
    Write-Host "설정 실패: $message" -ForegroundColor Red
    $exitCode = 1
  }
} catch {
  Write-Host "설정 실패: $($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
} finally {
  # "PowerShell에서 실행"으로 연 창이 오류와 함께 바로 닫히지 않도록 항상 기다린다.
  try { Read-Host 'Enter를 누르면 창을 닫습니다' | Out-Null } catch {}
}
exit $exitCode
