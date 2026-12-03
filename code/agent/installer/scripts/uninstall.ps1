#requires -version 5.1
<#
  오늘의연결 동기화 프로그램 — 제거 (Windows)

  ★ 자료폴더는 지우지 않습니다.
    그 안에 회원명부(해체 키)와 발송 이력이 있습니다. 이것이 사라지면 서버에 남은 기록은
    번호의 나열이 되고 되돌릴 방법이 없습니다. 지우는 판단은 사람이 직접 하도록 남겨 둡니다 —
    어디에 있는지만 화면에 적어 줍니다.
  ★ 설정 파일(config.json)도 기본으로 지우지 않습니다(2026-10-14 R7) — backupKey(백업을 여는 열쇠)·동기화 키가 들어 있습니다.
    지우는 것은 프로그램이 넣은 파일(실행 파일·숨김 시작기·양식·안내)뿐이고, 설정 파일은 원하면 백업 폴더로 **옮깁니다**(삭제 없음).
#>
param([string]$설치폴더 = "")

$ErrorActionPreference = "Continue"
$작업이름 = "오늘의연결 동기화"
$실행파일이름 = "오늘의연결-동기화.exe"

function 알림($t) { Write-Host $t }
function 성공($t) { Write-Host "  [O] $t" -ForegroundColor Green }
function 경고($t) { Write-Host "  [!] $t" -ForegroundColor Yellow }

알림 ""
알림 "=== 오늘의연결 동기화 프로그램 제거 ==="
알림 ""

# 설치 위치를 알려 주지 않았으면 설치 스크립트가 쓰는 두 자리를 순서대로 본다.
if (-not $설치폴더) {
  foreach ($후보 in @("C:\오늘의연결\프로그램", (Join-Path $env:LOCALAPPDATA "오늘의연결\프로그램"))) {
    if (Test-Path (Join-Path $후보 $실행파일이름)) { $설치폴더 = $후보; break }
  }
}

# ── 1. 상주 등록 해제 (두 방식 모두) — 먼저 한다 ───────────────────────────
# ★ 2026-10-14 R3 — 순서가 중요하다. 숨김 시작기(wscript 숨김실행.vbs · PowerShell 'tc-launcher')는 프로그램이 0 아닌 코드로
#   끝나면 5분 뒤 다시 띄운다. 그래서 ① 등록을 지우고 ② 돌고 있는 시작기를 멈춘 **뒤에** ③ 프로그램을 끈다.
#   (시작기는 실행 파일이 없어지면 스스로 끝나지만, 폴더를 남기는 경우를 위해 여기서 확실히 멈춘다.)
if (Get-ScheduledTask -TaskName $작업이름 -ErrorAction SilentlyContinue) {
  Stop-ScheduledTask -TaskName $작업이름 -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $작업이름 -Confirm:$false
  성공 "작업 스케줄러 등록을 지웠습니다"
}
$바로가기 = Join-Path ([Environment]::GetFolderPath("Startup")) "오늘의연결 동기화.lnk"
if (Test-Path $바로가기) { Remove-Item $바로가기 -Force; 성공 "시작프로그램 바로가기를 지웠습니다" }
# ★ 2026-11-25 — 설치가 만든 바탕화면 "오늘의연결 화면 열기"(PC 원본 화면을 --open 으로 여는 바로가기)도 지운다.
$화면바로가기 = Join-Path ([Environment]::GetFolderPath("Desktop")) "오늘의연결 화면 열기.lnk"
if (Test-Path $화면바로가기) { Remove-Item $화면바로가기 -Force; 성공 "바탕화면 '오늘의연결 화면 열기' 바로가기를 지웠습니다" }

# ── 2. 숨김 시작기 멈춤 → 프로그램 정상 종료 요청 → 남으면 강제 ─────────────
$멈춘시작기 = 0
try {
  $목록 = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.ProcessId -ne $PID -and $_.CommandLine -and
    ((($_.Name -eq "wscript.exe" -or $_.Name -eq "cscript.exe") -and $_.CommandLine -like "*숨김실행.vbs*") -or
     ($_.Name -eq "powershell.exe" -and $_.CommandLine -like "*tc-launcher*")) })
  foreach ($p in $목록) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $멈춘시작기++ }
} catch { 경고 "숨김 시작기 목록을 읽지 못했습니다: $($_.Exception.Message)" }
if ($멈춘시작기 -gt 0) { 성공 "숨김 시작기 $멈춘시작기 개를 멈췄습니다" }

$이름 = [IO.Path]::GetFileNameWithoutExtension($실행파일이름)
$돌던것 = @(Get-Process -Name $이름 -ErrorAction SilentlyContinue)
if ($돌던것.Count -gt 0) {
  $포트 = 8788
  try {
    $cfg = if ($설치폴더) { Join-Path $설치폴더 "config.json" } else { "" }
    if ($cfg -and (Test-Path $cfg)) { $oc = Get-Content $cfg -Raw -Encoding UTF8 | ConvertFrom-Json; if ($oc.port) { $포트 = [int]$oc.port } elseif ($oc.화면 -and $oc.화면.포트) { $포트 = [int]$oc.화면.포트 } }
  } catch { }
  # ★ 2026-11-25 소유자 세션 — 새 PC 원본 프로그램은 열쇠 헤더(설정 파일 옆 pc-session.key)와 Origin 이 있어야 종료 요청을 받는다.
  #   열쇠 파일이 없으면(옛 판·server 모드) 열쇠 헤더 없이 보낸다 — 거절되면(401) 아래에서 20초 뒤 강제로 끈다(예전과 같은 안전망).
  $종료헤더 = @{ Origin = "http://127.0.0.1:$포트" }
  if ($설치폴더) { try { $열쇠 = ([IO.File]::ReadAllText((Join-Path $설치폴더 "pc-session.key"))).Trim(); if ($열쇠) { $종료헤더["X-TC-Local-Key"] = $열쇠 } } catch { } }
  try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$포트/api/shutdown" -Headers $종료헤더 -ContentType "application/json" -Body "{}" -TimeoutSec 5 | Out-Null; 알림 "  프로그램에 종료를 요청했습니다 — 백업을 마치고 닫히기를 기다립니다(최대 20초)." } catch { }
  $끝 = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $끝 -and @(Get-Process -Id ($돌던것.Id) -ErrorAction SilentlyContinue).Count -gt 0) { Start-Sleep -Milliseconds 500 }
  $남은것 = @(Get-Process -Id ($돌던것.Id) -ErrorAction SilentlyContinue)
  if ($남은것.Count -gt 0) { $남은것 | Stop-Process -Force -ErrorAction SilentlyContinue; 경고 "정상 종료가 끝나지 않아 강제로 껐습니다" }
  else { 성공 "돌고 있던 프로그램을 껐습니다" }
}

# ── 3. 프로그램 파일 ───────────────────────────────────────────────────────
# ★ 2026-10-14 R7 — config.json 은 **기본으로 절대 지우지 않는다.** 그 안의 backupKey 가 없으면 암호화 백업(.tcbackup)을 영영 열 수 없고,
#   동기화 키도 들어 있다. 예전에는 "지울까요? Y" 한 번에 프로그램 폴더 통째(config.json 포함)를 지웠다 — 복구 불가 위험.
#   이제 기본 제거는 **프로그램이 넣은 파일만**(실행 파일·숨김 시작기·양식·안내) 이름으로 골라 지운다. 폴더를 통째로 지우지 않으므로
#   같은 폴더에 사람이 둔 파일(설정·원본 DB 등)은 남는다. config.json 을 치우고 싶으면 아래 별도 단계에서 **삭제 대신 백업 폴더로 이동**한다.
if ($설치폴더 -and (Test-Path $설치폴더)) {
  $자료폴더 = ""; $원본DB = ""; $백업폴더 = ""; $설정못읽음 = $false
  $설정 = Join-Path $설치폴더 "config.json"
  if (Test-Path $설정) {
    try { $cj = Get-Content $설정 -Raw -Encoding UTF8 | ConvertFrom-Json; $자료폴더 = $cj.폴더.경로; if ($cj.mode -eq "pc") { $원본DB = $cj.db; $백업폴더 = $cj.backupDirectory; if ($cj.excelDirectory) { $자료폴더 = $cj.excelDirectory } } }
    catch { $설정못읽음 = $true }
  }
  # ★ 설정을 못 읽어도 안전 쪽 — 아래는 이름으로 고른 프로그램 파일만 지우고 폴더를 통째로 지우지 않으므로, 원본 DB·백업·엑셀 폴더·
  #   복원 파일(--restore-backup --to)이 설치 폴더 아래에 있어도 건드리지 않는다.
  알림 ""
  알림 "프로그램 파일을 지웁니다(설정 파일 config.json 은 그대로 둡니다) : $설치폴더"
  $답 = Read-Host "프로그램 파일을 지울까요? (Y/N)"
  if ($답 -match '^[Yy]') {
    $지운것 = 0
    # 지우는 것은 이 목록의 **이름**뿐(와일드카드·재귀 삭제 없음). 로그는 프로그램이 쓰는 두 이름(+ .1)만 지우고, logs 폴더는 비었을 때만 지운다.
    $로그폴더 = Join-Path $설치폴더 "logs"
    $지울것 = @($실행파일이름, "숨김실행.vbs", "숨김실행.ps1", "config.example.json", "회원명부-양식.csv", "안내.txt") | ForEach-Object { Join-Path $설치폴더 $_ }
    $지울것 += @("오늘의연결.log", "오늘의연결.log.1", "시작기.log", "시작기.log.1") | ForEach-Object { Join-Path $로그폴더 $_ }
    foreach ($p in $지울것) {
      if (Test-Path -LiteralPath $p -PathType Leaf) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue; if (-not (Test-Path -LiteralPath $p)) { $지운것++ } else { 경고 "지우지 못했습니다: $p" } }
    }
    if ((Test-Path -LiteralPath $로그폴더) -and -not (Get-ChildItem -LiteralPath $로그폴더 -Force -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $로그폴더 -Force -ErrorAction SilentlyContinue }
    성공 "프로그램 파일 $지운것 개를 지웠습니다 — config.json 과 그 밖의 파일(원본 DB·백업·복원 파일 등)은 남겨 두었습니다"
  } else {
    경고 "프로그램 파일은 그대로 두었습니다 (상주 등록만 해제됨)"
  }

  # ── 3-1. (선택) 설정 파일 치우기 — 삭제가 아니라 백업 폴더로 날짜 붙여 이동 ─────────────
  if (Test-Path -LiteralPath $설정) {
    알림 ""
    알림 "─────────────────────────────────────────────"
    알림 " 설정 파일은 남겨 두었습니다 : $설정"
    알림 "   ★ 이 파일의 backupKey 가 없으면 백업을 영영 열 수 없습니다. 동기화 키도 들어 있습니다."
    알림 "   보통은 그대로 두십시오. 꼭 치워야 할 때만 다음 단계에서 '옮기기' 를 입력하십시오(지우지 않고 백업 폴더로 옮깁니다)."
    알림 "─────────────────────────────────────────────"
    $답2 = Read-Host "설정 파일을 백업 폴더로 옮길까요? 옮기려면 '옮기기' 를 입력(그 밖에는 그대로 둠)"
    if ($답2 -eq "옮기기") {
      if (-not $백업폴더 -or -not (Test-Path -LiteralPath $백업폴더)) {
        경고 "설정에 백업 폴더가 없거나 찾을 수 없어 옮기지 않았습니다 — 설정 파일은 그대로 있습니다."
      } else {
        경고 "옮기기 전에 확인하십시오: backupKey 를 USB 등 다른 곳에 따로 적어(복사해) 두셨습니까?"
        $답3 = Read-Host "USB 사본을 확인했으면 '확인' 을 입력"
        if ($답3 -eq "확인") {
          $대상 = Join-Path $백업폴더 ("config-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".json")
          try {
            Move-Item -LiteralPath $설정 -Destination $대상 -ErrorAction Stop
            성공 "설정 파일을 옮겼습니다(지우지 않음): $대상"
          } catch { 경고 "옮기지 못했습니다 — 설정 파일은 그대로 있습니다: $($_.Exception.Message)" }
        } else { 경고 "확인하지 않아 옮기지 않았습니다 — 설정 파일은 그대로 있습니다." }
      }
    } else { 알림 "  설정 파일은 그대로 두었습니다." }
  }

  if ($자료폴더) {
    알림 ""
    알림 "─────────────────────────────────────────────"
    알림 " ★ 자료 폴더는 지우지 않았습니다 : $자료폴더"
    알림 "   회원명부.csv(해체 키) · 출결_실명.csv · 문자_발송이력.csv 가 여기 있습니다."
    알림 "   기관 규정에 따라 보관하거나 직접 지우십시오."
    알림 "─────────────────────────────────────────────"
  }
  if ($설정못읽음) {
    알림 ""
    경고 "설정 파일을 읽지 못해 원본 DB·백업 위치를 알 수 없습니다 — 자료 파일은 하나도 지우지 않았습니다."
    경고 "  설정 파일: $설정 (메모장으로 열어 db · backupDirectory 값을 확인하십시오)"
  }
  if ($원본DB) {
    알림 ""
    알림 " ★ PC 원본 DB 와 백업은 지우지 않았습니다 — 이 기관 자료의 원본입니다."
    알림 "   원본 DB  : $원본DB"
    알림 "   백업 폴더: $백업폴더"
    알림 "   다시 설치하거나 새 PC 로 옮길 때 이 파일과 config.json 의 backupKey 가 필요합니다(백업을 여는 열쇠)."
  }
} else {
  경고 "설치 폴더를 찾지 못했습니다. 직접 지정하려면 PowerShell 에서:"
  경고 '  .\scripts\uninstall.ps1 -설치폴더 "C:\어디에\설치했는지"'
}

알림 ""
알림 "제거가 끝났습니다."
알림 ""
