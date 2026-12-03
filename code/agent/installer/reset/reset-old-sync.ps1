#requires -version 5.1
<#
  오늘의연결 — 옛 동기화 프로그램 초기화(현장 재설치용)

  무엇을 하나
    이 PC 에 깔린 옛 "오늘의연결 동기화" 프로그램(작업 스케줄러·숨김 시작기·설정·자료 폴더·로그)과,
    남아 있다면 local-first 시험 실행본(TodaysConnection Local)의 흔적을 찾아
      1) 점검만(기본)  : 무엇이 있고 무엇을 지울지·백업할지 크기와 함께 보여 준다. 아무것도 바꾸지 않는다.
      2) -실행(-Execute): 백업 위치(USB 등)를 받아 → 프로그램을 멈추고 → 전부 ZIP 한 벌로 백업 → ZIP 을 다시 열어
                          개수·SHA-256 을 확인 → 확인 낱말 '초기화' 입력 → 그때 지운다.

  ★ 안전 규칙
    · PC 원본 모드(config.json 의 "mode":"pc" · backupKey · db, 또는 <뿌리>\원본\*.sqlite)면 **아무것도 하지 않고 멈춘다.**
      그 모드에서는 이 PC 가 기관 자료의 유일한 원본이다.
    · 설정 파일을 읽지 못하면(모드를 알 수 없으면) 멈춘다.
    · 백업이 확인되기 전에는 하나도 지우지 않는다. 확인에 실패하면 지우지 않고 끝낸다.
    · 통째로 지우는 폴더는 이 프로그램이 만든 이름(…\오늘의연결 · TodaysConnection-Local · .todaysconnection-local)뿐이다.
      드라이브 맨 위·사용자 폴더·OneDrive 맨 위·바탕화면·문서 폴더(또는 그 위 폴더)는 통째로 지우지 않고,
      그 안의 **알려진 파일 이름만** 지운 뒤 폴더가 비었을 때만 폴더를 지운다.
    · 바로가기(정션·심볼릭 링크)는 따라 들어가지 않는다 — 링크 자체만 지운다.
    · icacls 로 잠긴 폴더는 소유권을 빼앗지(takeown) 않는다. 읽을 수 없으면 멈추고 이유를 적는다.
    · 서버(웹)는 건드리지 않는다. 옛 동기화 키 폐기는 웹 관리 화면에서 새 키를 발급해서 한다.

  종료 코드
    0  점검 완료 / 초기화 완료       2  PC 원본 모드라 거부
    1  예기치 못한 오류              3  안전 조건 불만족으로 거부(위치·읽기 실패·설정 판독 불가 등)
    4  백업 실패·확인 실패(지운 것 없음)   5  취소(지운 것 없음)
    6  일부를 지우지 못함(백업은 확인됨)   10 지울 것이 없음
#>
param(
  [Alias("Execute")][switch]$실행,
  [Alias("BackupDir")][string]$백업위치 = ""
)

$ErrorActionPreference = "Stop"
$작업이름 = "오늘의연결 동기화"
$실행파일이름 = "오늘의연결-동기화.exe"
$시작바로가기이름 = "오늘의연결 동기화.lnk"
$LF실행파일 = "todaysconnection-local.exe"
$LF바로가기이름 = "TodaysConnection Local.lnk"
$시각 = Get-Date -Format "yyyyMMdd-HHmmss"
$PC이름 = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { "PC" }
$PC이름 = ($PC이름 -replace '[^A-Za-z0-9가-힣_-]', '_')
$로그파일 = ""
$로그줄 = New-Object System.Collections.Generic.List[string]

function 기록([string]$t, [string]$색 = "") {
  if ($색) { Write-Host $t -ForegroundColor $색 } else { Write-Host $t }
  $로그줄.Add($t)
  if ($script:로그파일) { try { [IO.File]::AppendAllText($script:로그파일, $t + "`r`n", (New-Object Text.UTF8Encoding($true))) } catch { } }
}
function 성공([string]$t) { 기록 "  [O] $t" "Green" }
function 경고([string]$t) { 기록 "  [!] $t" "Yellow" }
function 실패([string]$t) { 기록 "  [X] $t" "Red" }
function 로그시작([string]$파일) {
  try {
    [IO.File]::WriteAllText($파일, (($로그줄 -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding($true)))
    $script:로그파일 = $파일
  } catch { }
}
function 끝내기([int]$코드) {
  기록 ""
  기록 "종료 코드: $코드"
  if ($script:로그파일) { Write-Host "기록 파일: $($script:로그파일)" }
  exit $코드
}

# ── 경로 도우미 ─────────────────────────────────────────────────────────────
# PowerShell 경로(C:\…)를 실제 파일 시스템 경로로 바꾸고 끝의 구분자를 떼어 비교할 수 있게 만든다(드라이브 맨 위는 그대로).
function 정규([string]$p) {
  if (-not $p) { return "" }
  try { $r = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($p) } catch { return "" }
  try { $r = [IO.Path]::GetFullPath($r) } catch { return "" }
  $뿌리 = [IO.Path]::GetPathRoot($r)
  if ($r.Length -gt $뿌리.Length) { $r = $r.TrimEnd([char[]]@('\', '/')) }
  return $r
}
function 같은가([string]$a, [string]$b) { $x = 정규 $a; $y = 정규 $b; return [bool]($x -and $y -and ($x -ieq $y)) }
# $안 이 $밖 과 같거나 그 아래인가.
function 안인가([string]$안, [string]$밖) {
  $c = 정규 $안; $p = 정규 $밖
  if (-not $c -or -not $p) { return $false }
  if ($c -ieq $p) { return $true }
  $끝 = $p
  if (-not ($끝.EndsWith('\') -or $끝.EndsWith('/'))) { $끝 = $끝 + [IO.Path]::DirectorySeparatorChar }
  return $c.StartsWith($끝, [StringComparison]::OrdinalIgnoreCase)
}
function 크기글([double]$b) {
  if ($b -ge 1GB) { return ("{0:N2} GB" -f ($b / 1GB)) }
  if ($b -ge 1MB) { return ("{0:N1} MB" -f ($b / 1MB)) }
  if ($b -ge 1KB) { return ("{0:N0} KB" -f ($b / 1KB)) }
  return "$b B"
}
function 링크인가($항목) {
  $lt = $null
  try { $lt = $항목.LinkType } catch { }
  return [bool]($lt -eq "Junction" -or $lt -eq "SymbolicLink")
}

# ── 통째로 지우면 안 되는 자리 ──────────────────────────────────────────────
# 이 목록의 폴더와 **같거나 그 위**인 폴더는 통째로 지우지 않는다(알려진 파일만).
$위험자리 = New-Object System.Collections.Generic.List[string]
function 위험추가([string]$p) { $n = 정규 $p; if ($n -and -not ($위험자리 -contains $n)) { $위험자리.Add($n) } }
try { foreach ($d in @(Get-PSDrive -PSProvider FileSystem -ErrorAction SilentlyContinue)) { 위험추가 $d.Root } } catch { }
foreach ($v in @($env:USERPROFILE, $env:SystemRoot, $env:WINDIR, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData,
                 $env:LOCALAPPDATA, $env:APPDATA, $env:PUBLIC, $env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) { if ($v) { 위험추가 $v } }
if ($env:USERPROFILE) {
  위험추가 (Split-Path -Parent $env:USERPROFILE)
  try { foreach ($od in @(Get-ChildItem -LiteralPath $env:USERPROFILE -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "OneDrive*" })) { 위험추가 $od.FullName } } catch { }
}
foreach ($이름 in @("Desktop", "MyDocuments", "Startup", "Programs", "StartMenu")) {
  try { $g = [Environment]::GetFolderPath($이름); if ($g) { 위험추가 $g } } catch { }
}
# OneDrive 가 바탕화면·문서를 옮겨 둔 경우(알려진 폴더 이동)
foreach ($od in @($위험자리 | Where-Object { (Split-Path -Leaf $_) -like "OneDrive*" })) {
  foreach ($하위 in @("Desktop", "Documents", "바탕 화면", "문서", "Pictures", "사진")) { 위험추가 (Join-Path $od $하위) }
}
function 위험한가([string]$p) {
  foreach ($d in $위험자리) { if (안인가 $d $p) { return $d } }
  return $null
}
function OneDrive안인가([string]$p) {
  foreach ($d in $위험자리) { if ((Split-Path -Leaf $d) -like "OneDrive*" -and (안인가 $p $d)) { return $d } }
  return $null
}

# ── 계획 ───────────────────────────────────────────────────────────────────
$트리 = New-Object System.Collections.Generic.List[object]       # 통째로 백업·삭제: @{ 경로; 표 }
$파일 = New-Object System.Collections.Generic.List[object]       # 하나씩 백업·삭제: @{ 경로; 표(ZIP 안 이름) }
$백업만 = New-Object System.Collections.Generic.List[object]     # 백업만(지우지 않음): @{ 경로; 표 }
$빈폴더 = New-Object System.Collections.Generic.List[string]     # 다 지운 뒤 비었으면 지움
$읽기실패 = New-Object System.Collections.Generic.List[string]
$알림 = New-Object System.Collections.Generic.List[string]
$거부 = New-Object System.Collections.Generic.List[string]       # PC 원본 모드 근거
$판독불가 = New-Object System.Collections.Generic.List[string]   # 설정을 못 읽음
$찾은것 = [ordered]@{ 동기화 = $false; 동기화판 = @(); localfirst = $false; localfirstDB = @() }
$작업 = $null

function 트리추가([string]$p, [string]$표) {
  $n = 정규 $p
  if (-not $n) { return }
  foreach ($t in $트리) { if (안인가 $n $t.경로) { return } }
  $위험 = 위험한가 $n
  if ($위험) { $거부.Add("통째로 지울 수 없는 자리입니다(보호 폴더 $위험 와 같거나 그 위): $n"); return }
  $트리.Add(@{ 경로 = $n; 표 = $표 })
}
function 안에있나([string]$p) { foreach ($t in $트리) { if (안인가 $p $t.경로) { return $true } }; return $false }
function 파일추가([string]$p, [string]$표) {
  $n = 정규 $p
  if (-not $n -or -not (Test-Path -LiteralPath $n -PathType Leaf)) { return }
  if (안에있나 $n) { return }
  foreach ($f in $파일) { if ($f.경로 -ieq $n) { return } }
  $파일.Add(@{ 경로 = $n; 표 = $표 })
}
function 빈폴더추가([string]$p) {
  $n = 정규 $p
  if (-not $n -or (안에있나 $n) -or (위험한가 $n)) { return }
  if (-not (Test-Path -LiteralPath $n -PathType Container)) { return }
  if (-not ($빈폴더 -contains $n)) { $빈폴더.Add($n) }
}
# 폴더를 훑는다. 링크(정션·심볼릭)는 따라 들어가지 않는다. 읽기 실패는 모아 둔다.
function 훑기([string]$폴더) {
  $결과 = New-Object System.Collections.Generic.List[object]
  $쌓기 = New-Object System.Collections.Stack
  $쌓기.Push($폴더)
  while ($쌓기.Count -gt 0) {
    $d = [string]$쌓기.Pop()
    $항목들 = @()
    try { $항목들 = @(Get-ChildItem -LiteralPath $d -Force -ErrorAction Stop) }
    catch { $읽기실패.Add("$d — $($_.Exception.Message)"); continue }
    foreach ($i in $항목들) {
      $링크 = 링크인가 $i
      if ($i.PSIsContainer) {
        $결과.Add(@{ 경로 = $i.FullName; 폴더 = $true; 링크 = $링크; 크기 = 0; 속성 = $i.Attributes })
        if (-not $링크) { $쌓기.Push($i.FullName) }
      } else {
        $결과.Add(@{ 경로 = $i.FullName; 폴더 = $false; 링크 = $링크; 크기 = [int64]$i.Length; 속성 = $i.Attributes })
      }
    }
  }
  return ,$결과
}
function 상대([string]$p, [string]$밑) {
  $r = (정규 $p).Substring((정규 $밑).Length).TrimStart([char[]]@('\', '/'))
  return ($r -replace '\\', '/')
}
function 설정읽기([string]$파일경로) {
  try { return (Get-Content -LiteralPath $파일경로 -Raw -Encoding UTF8 | ConvertFrom-Json) }
  catch { $판독불가.Add("$파일경로 — $($_.Exception.Message)"); return $null }
}
function 바로가기대상([string]$lnk) {
  try { $sh = New-Object -ComObject WScript.Shell; return [string]$sh.CreateShortcut($lnk).TargetPath } catch { return "" }
}

기록 ""
기록 "=== 오늘의연결 옛 동기화 프로그램 초기화 — $(if ($실행) { '실행' } else { '점검만(아무것도 바꾸지 않음)' }) ==="
기록 "  PC: $PC이름   시각: $시각   사용자: $env:USERNAME"
기록 ""

# ── 1. 옛 동기화 프로그램 찾기 ─────────────────────────────────────────────
$뿌리후보 = @()
$뿌리후보 += "C:\오늘의연결"
if ($env:LOCALAPPDATA) { $뿌리후보 += (Join-Path $env:LOCALAPPDATA "오늘의연결") }
$설치후보 = New-Object System.Collections.Generic.List[string]
foreach ($r in $뿌리후보) { $설치후보.Add((Join-Path $r "프로그램")) }

try { $작업 = Get-ScheduledTask -TaskName $작업이름 -ErrorAction SilentlyContinue } catch { $작업 = $null }
if ($작업) {
  $동작 = @($작업.Actions)[0]
  $exe = [string]$동작.Execute; $인자 = [string]$동작.Arguments; $wd = [string]$동작.WorkingDirectory
  if ((Split-Path -Leaf $exe) -ieq $실행파일이름) { $찾은것.동기화판 += "09월판(작업이 실행 파일을 직접 실행)"; $설치후보.Add((Split-Path -Parent $exe)) }
  elseif ($exe -like "*wscript.exe" -and $인자 -like "*숨김실행.vbs*") { $찾은것.동기화판 += "10-14 이후판(숨김 시작기 숨김실행.vbs)"; $설치후보.Add((Split-Path -Parent ($인자.Trim([char[]]@('"', ' '))))) }
  elseif ($exe -like "*powershell.exe" -and ($인자 -like "*tc-launcher*" -or $인자 -like "*숨김실행.ps1*")) { $찾은것.동기화판 += "10-14 이후판(PowerShell 숨김 시작기)" }
  else { $찾은것.동기화판 += "알 수 없는 모양의 작업(실행: $exe)" }
  if ($wd) { $설치후보.Add($wd) }
}
$시작폴더 = ""
try { $시작폴더 = [Environment]::GetFolderPath("Startup") } catch { }
$바탕화면 = ""
try { $바탕화면 = [Environment]::GetFolderPath("Desktop") } catch { }
$옛바로가기 = if ($시작폴더) { Join-Path $시작폴더 $시작바로가기이름 } else { "" }
if ($옛바로가기 -and (Test-Path -LiteralPath $옛바로가기 -PathType Leaf)) {
  $t = 바로가기대상 $옛바로가기
  if ($t) { $설치후보.Add((Split-Path -Parent $t)) }
  if (-not $작업) { $찾은것.동기화판 += "시작프로그램 바로가기 방식" }
}

$설치폴더들 = New-Object System.Collections.Generic.List[string]
foreach ($c in $설치후보) {
  $n = 정규 $c
  if (-not $n -or ($설치폴더들 -contains $n)) { continue }
  if ((Test-Path -LiteralPath (Join-Path $n $실행파일이름) -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $n "config.json") -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $n "숨김실행.vbs") -PathType Leaf)) { $설치폴더들.Add($n) }
}

# 설정 읽기 · PC 원본 모드 검사 · 자료 폴더 경로 모으기
$자료폴더들 = New-Object System.Collections.Generic.List[string]
$명부이름들 = New-Object System.Collections.Generic.List[string]
$명부이름들.Add("회원명부.csv")
$서버모드근거 = New-Object System.Collections.Generic.List[string]
foreach ($d in $설치폴더들) {
  $cfg = Join-Path $d "config.json"
  if (-not (Test-Path -LiteralPath $cfg -PathType Leaf)) { continue }
  $c = 설정읽기 $cfg
  if (-not $c) { continue }
  $이름들 = @($c.PSObject.Properties.Name)
  if ($c.mode -eq "pc") { $거부.Add("config.json 에 ""mode"":""pc"" — PC 원본 모드입니다: $cfg") }
  if ($이름들 -contains "backupKey") { $거부.Add("config.json 에 backupKey(백업을 여는 열쇠)가 있습니다 — PC 원본 모드입니다: $cfg") }
  if ($이름들 -contains "db") { $거부.Add("config.json 에 원본 DB 경로(db)가 있습니다 — PC 원본 모드입니다: $cfg") }
  if ($c.폴더 -and $c.폴더.경로) { $자료폴더들.Add([string]$c.폴더.경로) }
  if ($c.폴더 -and $c.폴더.회원명부) { $nm = Split-Path -Leaf ([string]$c.폴더.회원명부); if ($nm -and -not ($명부이름들 -contains $nm)) { $명부이름들.Add($nm) } }
  if ($c.기관 -and ($c.기관.주소 -or $c.기관.동기화키)) { $서버모드근거.Add("$cfg (기관 주소$(if ($c.기관.동기화키 -and ([string]$c.기관.동기화키) -like 'tcsync_*') { '·동기화 키 있음' }))") }
}
foreach ($r in $뿌리후보) {
  foreach ($하위 in @("원본")) {
    $w = Join-Path $r $하위
    if (Test-Path -LiteralPath $w -PathType Container) {
      $db = @(Get-ChildItem -LiteralPath $w -Filter "*.sqlite" -Force -ErrorAction SilentlyContinue)
      if ($db.Count -gt 0) { $거부.Add("PC 원본 DB 가 있습니다($($db.Count)개): $w") }
      elseif (-not $db) { try { Get-ChildItem -LiteralPath $w -Force -ErrorAction Stop | Out-Null } catch { $거부.Add("원본 폴더를 열 수 없습니다(PC 원본 모드 잠금일 수 있음): $w") } }
    }
  }
}

$사용자뿌리 = if ($env:USERPROFILE) { Join-Path $env:USERPROFILE "오늘의연결" } else { "" }
if ($자료폴더들.Count -eq 0) {
  foreach ($r in $뿌리후보) { $자료폴더들.Add((Join-Path $r "자료")) }
}
if ($사용자뿌리) { $자료폴더들.Add((Join-Path $사용자뿌리 "자료")) }

# 자료 폴더의 알려진 파일 이름(맨 위 단계만)
$자료이름들 = @("출결_실명.csv", "문자_발송후보.csv", "문자_발송이력.csv", "문자_발송이력-보류.csv", "개입기록.csv", "연락메모.csv",
               ".동기화상태.json", ".오늘의연결-기관.json", "현재출석.xlsx", "수업.csv", "참여자.csv", "출결.csv", "읽어주세요.txt") + @($명부이름들)
function 자료파일인가([string]$이름) {
  foreach ($k in $자료이름들) {
    if ($이름 -ieq $k) { return $true }
    if ($이름.StartsWith($k + ".", [StringComparison]::OrdinalIgnoreCase)) {
      $꼬리 = $이름.Substring($k.Length + 1)
      if ($꼬리 -ieq "tmp" -or $꼬리 -like "손상-*" -or $꼬리 -match '^[0-9A-Fa-f-]{36}\.tmp$') { return $true }
    }
  }
  return ($이름 -like ".쓰기확인-*")
}

# 표준 뿌리(C:\오늘의연결, %LOCALAPPDATA%\오늘의연결) — 이 프로그램이 만든 자리면 통째로
$뿌리표 = @{}
$i = 0
foreach ($r in $뿌리후보) {
  $i++
  $n = 정규 $r
  if (-not $n -or -not (Test-Path -LiteralPath $n -PathType Container)) { continue }
  $우리것 = (Test-Path -LiteralPath (Join-Path $n "프로그램")) -or (Test-Path -LiteralPath (Join-Path $n "자료"))
  if ($우리것) {
    $표 = if ($i -eq 1) { "오늘의연결(C드라이브)" } else { "오늘의연결(사용자 LOCALAPPDATA)" }
    트리추가 $n $표; $찾은것.동기화 = $true
  } elseif (-not @(Get-ChildItem -LiteralPath $n -Force -ErrorAction SilentlyContinue)) { 빈폴더추가 $n }
  else { $알림.Add("$n 이 있지만 프로그램·자료 폴더가 아니어서 건드리지 않습니다(내용을 직접 확인하십시오).") }
}

# 표준 뿌리 밖 설치 폴더(사용자가 -설치폴더 로 바꾼 경우) — 알려진 파일만
$k = 0
foreach ($d in $설치폴더들) {
  $찾은것.동기화 = $true
  if (안에있나 $d) { continue }
  $k++; $표 = "프로그램폴더$(if ($k -gt 1) { $k })"
  foreach ($nm in @($실행파일이름, "숨김실행.vbs", "숨김실행.ps1", "config.example.json", "회원명부-양식.csv", "안내.txt", "config.json", "config.json.tmp")) { 파일추가 (Join-Path $d $nm) "$표/$nm" }
  foreach ($b in @(Get-ChildItem -LiteralPath $d -Filter "config.json.bak-*" -Force -File -ErrorAction SilentlyContinue)) { 파일추가 $b.FullName "$표/$($b.Name)" }
  $로그폴더 = Join-Path $d "logs"
  foreach ($nm in @("오늘의연결.log", "오늘의연결.log.1", "시작기.log", "시작기.log.1")) { 파일추가 (Join-Path $로그폴더 $nm) "$표/logs/$nm" }
  빈폴더추가 $로그폴더; 빈폴더추가 $d
}

# 자료 폴더(들)
$k = 0
$본자료 = New-Object System.Collections.Generic.List[string]
foreach ($a in $자료폴더들) {
  $n = 정규 $a
  if (-not $n -or ($본자료 -contains $n)) { continue }
  $본자료.Add($n)
  if (-not (Test-Path -LiteralPath $n -PathType Container)) { continue }
  $찾은것.동기화 = $true
  if (안에있나 $n) { continue }
  $k++; $표 = "자료폴더$(if ($k -gt 1) { $k })"
  $위험 = 위험한가 $n
  $od = OneDrive안인가 $n
  if ($od) { $알림.Add("자료 폴더가 OneDrive 안에 있습니다($n). 지우면 OneDrive(클라우드)에서도 지워져 OneDrive 휴지통으로 갑니다. 온라인 전용 파일은 백업 때 내려받으므로 인터넷이 필요합니다.") }
  $항목들 = @()
  try { $항목들 = @(Get-ChildItem -LiteralPath $n -Force -File -ErrorAction Stop) } catch { $읽기실패.Add("$n — $($_.Exception.Message)"); continue }
  foreach ($f in $항목들) { if (자료파일인가 $f.Name) { 파일추가 $f.FullName "$표/$($f.Name)" } }
  if ($위험) {
    $알림.Add("자료 폴더가 보호 폴더($위험)와 같거나 그 위라서, 그 안의 알려진 파일만 백업·삭제하고 폴더는 그대로 둡니다: $n")
  } else {
    # 알려진 파일 밖의 것도 백업은 해 둔다(지우지는 않음). 폴더가 비면 지운다.
    foreach ($e in (훑기 $n)) {
      if ($e.폴더) { continue }
      $이미 = $false; foreach ($f in $파일) { if ($f.경로 -ieq (정규 $e.경로)) { $이미 = $true; break } }
      if (-not $이미) { $백업만.Add(@{ 경로 = (정규 $e.경로); 표 = "$표/$(상대 $e.경로 $n)" }) }
    }
    빈폴더추가 $n
  }
}
if ($사용자뿌리) { 빈폴더추가 $사용자뿌리 }

if ($옛바로가기 -and (Test-Path -LiteralPath $옛바로가기 -PathType Leaf)) { 파일추가 $옛바로가기 "바로가기/시작프로그램/$시작바로가기이름"; $찾은것.동기화 = $true }
if ($작업) { $찾은것.동기화 = $true }

# ── 2. local-first 흔적 ─────────────────────────────────────────────────────
$LF설정폴더 = if ($env:USERPROFILE) { Join-Path $env:USERPROFILE ".todaysconnection-local" } else { "" }
$LF설치들 = New-Object System.Collections.Generic.List[string]
foreach ($폴더 in @($바탕화면, $시작폴더)) {
  if (-not $폴더) { continue }
  $l = Join-Path $폴더 $LF바로가기이름
  if (-not (Test-Path -LiteralPath $l -PathType Leaf)) { continue }
  $t = 바로가기대상 $l
  if ($t -and ((Split-Path -Leaf $t) -ieq $LF실행파일)) {
    파일추가 $l "local-first/바로가기/$(Split-Path -Leaf $폴더)-$LF바로가기이름"; $찾은것.localfirst = $true
    $d = Split-Path -Parent $t
    if ((Split-Path -Leaf $d) -eq "TodaysConnection-Local" -and -not ($LF설치들 -contains (정규 $d))) { $LF설치들.Add((정규 $d)) }
  } else { $알림.Add("바로가기 $l 의 대상이 TodaysConnection Local 실행 파일이 아니어서 건드리지 않습니다(대상: $t).") }
}
if ($env:LOCALAPPDATA) { $기본LF = 정규 (Join-Path $env:LOCALAPPDATA "TodaysConnection-Local"); if ((Test-Path -LiteralPath $기본LF -PathType Container) -and -not ($LF설치들 -contains $기본LF)) { $LF설치들.Add($기본LF) } }
foreach ($d in $LF설치들) { if (Test-Path -LiteralPath $d -PathType Container) { 트리추가 $d "local-first/프로그램"; $찾은것.localfirst = $true } }
if ($LF설정폴더 -and (Test-Path -LiteralPath $LF설정폴더 -PathType Container)) {
  $찾은것.localfirst = $true
  트리추가 $LF설정폴더 "local-first/설정(.todaysconnection-local)"
  $설정 = Join-Path $LF설정폴더 "settings.json"
  if (Test-Path -LiteralPath $설정 -PathType Leaf) {
    $s = 설정읽기 $설정
    if ($s) {
      if ($s.databasePath) {
        $db = [string]$s.databasePath
        foreach ($꼬리 in @("", "-wal", "-shm", "-journal")) {
          if (Test-Path -LiteralPath ($db + $꼬리) -PathType Leaf) { 파일추가 ($db + $꼬리) ("local-first/운영DB/" + (Split-Path -Leaf $db) + $꼬리) }
        }
        if (Test-Path -LiteralPath $db -PathType Leaf) { $찾은것.localfirstDB += $db }
        빈폴더추가 (Split-Path -Parent $db)
      }
      if ($s.backupDirectory -and (Test-Path -LiteralPath ([string]$s.backupDirectory) -PathType Container)) {
        $bd = [string]$s.backupDirectory
        $접두 = if ($s.institution) { [string]$s.institution + "-" } else { "" }
        foreach ($b in @(Get-ChildItem -LiteralPath $bd -Filter "*.tcbackup" -Force -File -ErrorAction SilentlyContinue)) {
          if (-not $접두 -or $b.Name.StartsWith($접두)) { 파일추가 $b.FullName "local-first/백업/$($b.Name)" }
        }
        빈폴더추가 $bd
      }
    }
  }
}

# 작업 스케줄러 정의는 백업에만 넣는다(되돌릴 때 참고).
$작업XML = ""
if ($작업) { try { $작업XML = [string](Export-ScheduledTask -TaskName $작업이름 -ErrorAction Stop) } catch { $작업XML = "" } }
$다른작업 = @()
try { $다른작업 = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { ($_.TaskName -like "*오늘의연결*" -or $_.TaskName -like "*TodaysConnection*") -and $_.TaskName -ne $작업이름 }) } catch { }
foreach ($j in $다른작업) { $알림.Add("다른 자동 실행 작업이 있습니다(이 도구는 지우지 않음): $($j.TaskName) — 작업 스케줄러에서 확인하십시오.") }

# ── 3. 보여 주기 ───────────────────────────────────────────────────────────
$항목목록 = New-Object System.Collections.Generic.List[object]   # 백업할 모든 파일: @{ 경로; 표; 크기; 지움 }
$온라인전용 = 0
foreach ($t in $트리) {
  foreach ($e in (훑기 $t.경로)) {
    if ($e.폴더) { continue }
    if ([int64]$e.속성 -band 0x400000 -or [int64]$e.속성 -band 0x1000) { $온라인전용++ }
    $항목목록.Add(@{ 경로 = (정규 $e.경로); 표 = "$($t.표)/$(상대 $e.경로 $t.경로)"; 크기 = $e.크기; 지움 = $true; 링크 = $e.링크 })
  }
}
foreach ($f in $파일) { $fi = Get-Item -LiteralPath $f.경로 -Force; if ([int64]$fi.Attributes -band 0x400000 -or [int64]$fi.Attributes -band 0x1000) { $온라인전용++ }; $항목목록.Add(@{ 경로 = $f.경로; 표 = $f.표; 크기 = [int64]$fi.Length; 지움 = $true; 링크 = (링크인가 $fi) }) }
foreach ($f in $백업만) { $fi = Get-Item -LiteralPath $f.경로 -Force; $항목목록.Add(@{ 경로 = $f.경로; 표 = $f.표; 크기 = [int64]$fi.Length; 지움 = $false; 링크 = (링크인가 $fi) }) }
$합계 = [int64]0; foreach ($x in $항목목록) { if (-not $x.링크) { $합계 += $x.크기 } }

기록 "[찾은 것]"
if ($찾은것.동기화) { 기록 "  · 옛 동기화 프로그램: 있음 — $(if ($찾은것.동기화판.Count) { $찾은것.동기화판 -join ', ' } else { '작업 스케줄러 등록 없음(파일만)' })" } else { 기록 "  · 옛 동기화 프로그램: 없음" }
if ($찾은것.localfirst) { 기록 "  · local-first 시험 실행본(TodaysConnection Local): 있음" } else { 기록 "  · local-first 시험 실행본: 없음" }
if ($서버모드근거.Count) { foreach ($s in $서버모드근거) { 기록 "  · 설정: server 모드(이 PC 는 사본) — $s" } }
기록 ""

if ($거부.Count -gt 0) {
  실패 "이 PC 는 PC 원본 모드입니다 — 이 PC 가 기관 자료의 유일한 원본이라 초기화하지 않습니다. 아무것도 바꾸지 않았습니다."
  foreach ($r in $거부) { 기록 "      근거: $r" }
  기록 "  → 웹 관리 화면 › 보안 에서 이 기관의 모드를 확인하고, PC 원본 모드면 담당 개발자와 먼저 상의하십시오."
  끝내기 2
}
if ($판독불가.Count -gt 0) {
  실패 "설정 파일을 읽지 못해 이 PC 의 모드(server / PC 원본)를 확인할 수 없습니다 — 안전을 위해 멈춥니다. 아무것도 바꾸지 않았습니다."
  foreach ($r in $판독불가) { 기록 "      $r" }
  기록 "  → 메모장으로 열어 내용을 확인하고 담당 개발자에게 문의하십시오."
  끝내기 3
}
if (-not $찾은것.동기화 -and -not $찾은것.localfirst) {
  기록 "지울 것이 없습니다 — 이 PC 에서 옛 동기화 프로그램도 local-first 실행본도 찾지 못했습니다."
  foreach ($a in $알림) { 경고 $a }
  끝내기 10
}

기록 "[지울 것]"
if ($작업) { 기록 "  · 작업 스케줄러: ""$작업이름""" }
foreach ($t in $트리) {
  $n = 0; $b = [int64]0; foreach ($x in $항목목록) { if ($x.지움 -and (안인가 $x.경로 $t.경로)) { $n++; $b += $x.크기 } }
  기록 "  · 폴더 통째로: $($t.경로)  (파일 $n개, $(크기글 $b))"
}
foreach ($f in $파일) { $fi = Get-Item -LiteralPath $f.경로 -Force; 기록 "  · 파일: $($f.경로)  ($(크기글 $fi.Length))" }
foreach ($d in $빈폴더) { 기록 "  · (비었으면) 폴더: $d" }
if ($백업만.Count) {
  기록 ""
  기록 "[백업만 하고 지우지 않는 것 — 자료 폴더의 알려지지 않은 파일]"
  foreach ($f in $백업만) { 기록 "  · $($f.경로)" }
}
기록 ""
기록 "[백업] 파일 $($항목목록.Count)개, 합계 $(크기글 $합계)$(if ($작업XML) { ' + 작업 스케줄러 정의 1개' })"
foreach ($x in $항목목록) { 기록 ("    {0,12}  {1}" -f (크기글 $x.크기), $x.경로) }
if ($찾은것.localfirstDB.Count) {
  기록 ""
  경고 "local-first 운영 DB 가 있습니다: $($찾은것.localfirstDB -join ', ')"
  경고 "  이 기관이 local-first 로 **운영**한 적이 없다면(시험용) 지워도 됩니다. 운영했다면 여기서 멈추고 담당 개발자에게 문의하십시오."
}
if ($온라인전용 -gt 0) { 경고 "OneDrive '온라인 전용' 파일이 $온라인전용 개 있습니다 — 백업할 때 내려받으므로 인터넷 연결이 필요합니다." }
foreach ($a in $알림) { 경고 $a }
if ($읽기실패.Count -gt 0) {
  기록 ""
  실패 "읽을 수 없는 폴더가 있습니다(권한 잠금·icacls 일 수 있음):"
  foreach ($r in $읽기실패) { 기록 "      $r" }
  기록 "  이 도구는 소유권을 빼앗지(takeown) 않습니다. 프로그램을 설치한 Windows 계정으로 로그인해 다시 실행하거나,"
  기록 "  전산 담당자에게 그 폴더를 열 수 있게 해 달라고 요청하십시오. 이대로는 백업할 수 없어 실행 모드가 멈춥니다."
}

# 이 도구가 지울 자리 안에서 돌고 있으면 안 된다.
$내자리 = 정규 $PSScriptRoot
$위치거부 = New-Object System.Collections.Generic.List[string]
foreach ($t in $트리) { if (안인가 $내자리 $t.경로) { $위치거부.Add("이 초기화 도구가 지울 폴더 안에 있습니다: $내자리") } }
foreach ($d in $빈폴더) { if (안인가 $내자리 $d) { $위치거부.Add("이 초기화 도구가 지울 폴더 안에 있습니다: $내자리") } }

if (-not $실행) {
  기록 ""
  if ($위치거부.Count) { foreach ($r in $위치거부) { 실패 $r }; 기록 "  → 초기화 도구를 USB 등 다른 곳으로 옮겨 다시 실행하십시오." }
  기록 "점검만 했습니다 — 아무것도 바꾸지 않았습니다."
  기록 "실제로 지우려면 '초기화-실행.bat' 을 실행하십시오(백업 위치로 쓸 USB 를 먼저 꽂으십시오)."
  $점검기록 = Join-Path $내자리 "오늘의연결-초기화점검-$PC이름-$시각.txt"
  로그시작 $점검기록
  if (-not $script:로그파일 -and $env:TEMP) { 로그시작 (Join-Path $env:TEMP "오늘의연결-초기화점검-$PC이름-$시각.txt") }
  if ($위치거부.Count) { 끝내기 3 }
  if ($읽기실패.Count) { 끝내기 3 }
  끝내기 0
}

# ════════════════════════════ 실행 모드 ════════════════════════════
if ($위치거부.Count) { foreach ($r in $위치거부) { 실패 $r }; 기록 "  → 초기화 도구를 USB 등 다른 곳으로 옮겨 다시 실행하십시오. 아무것도 바꾸지 않았습니다."; 끝내기 3 }
if ($읽기실패.Count) { 실패 "읽을 수 없는 폴더가 있어 백업할 수 없습니다 — 아무것도 바꾸지 않았습니다."; 끝내기 3 }

if ($찾은것.localfirstDB.Count) {
  $답 = Read-Host "local-first 운영 DB 는 시험용이었습니까? 백업 뒤 지워도 되면 Y (그 밖에는 멈춤)"
  if ($답 -notmatch '^[Yy]$') { 기록 "멈췄습니다 — 아무것도 바꾸지 않았습니다."; 끝내기 5 }
}

# ── 4. 백업 위치 ───────────────────────────────────────────────────────────
기록 ""
if (-not $백업위치) {
  기록 "백업 위치를 정합니다. USB 를 꽂고 그 드라이브(예: E:\)나 그 안의 폴더 경로를 입력하십시오."
  $백업위치 = (Read-Host "백업 위치(폴더 전체 경로)").Trim().Trim('"')
}
$대상 = 정규 $백업위치
if (-not $대상 -or -not (Test-Path -LiteralPath $대상 -PathType Container)) { 실패 "백업 위치를 찾을 수 없습니다: $백업위치 — 아무것도 바꾸지 않았습니다."; 끝내기 3 }
$문제 = @()
foreach ($t in $트리) { if (안인가 $대상 $t.경로) { $문제 += $t.경로 } }
foreach ($d in $빈폴더) { if (안인가 $대상 $d) { $문제 += $d } }
foreach ($f in $파일) { if (안인가 $대상 (Split-Path -Parent $f.경로)) { $문제 += (Split-Path -Parent $f.경로) } }
if ($문제.Count) {
  실패 "백업 위치가 지울 자리 안(또는 같은 자리)입니다 — 백업이 함께 지워질 수 있어 멈춥니다. 아무것도 바꾸지 않았습니다."
  foreach ($p in ($문제 | Select-Object -Unique)) { 기록 "      지울 자리: $p" }
  기록 "  → USB 등 다른 드라이브를 고르십시오."
  끝내기 3
}
if (OneDrive안인가 $대상) { 경고 "백업 위치가 OneDrive 안입니다 — 회원 전화번호가 든 백업이 클라우드에 올라갑니다. USB 를 권합니다." }
$시스템뿌리 = if ($env:SystemDrive) { 정규 ($env:SystemDrive + "\") } else { 정규 "C:\" }
if ($시스템뿌리 -and (안인가 $대상 $시스템뿌리)) {
  경고 "백업 위치가 이 PC 의 시스템 디스크($시스템뿌리)입니다. PC 가 고장 나면 백업도 함께 잃습니다 — USB 를 권합니다."
  $답 = Read-Host "그래도 여기에 백업할까요? (Y/N)"
  if ($답 -notmatch '^[Yy]$') { 기록 "멈췄습니다 — 아무것도 바꾸지 않았습니다."; 끝내기 5 }
}
try {
  $드라이브 = New-Object IO.DriveInfo([IO.Path]::GetPathRoot($대상))
  if ($드라이브.AvailableFreeSpace -lt ($합계 * 1.1 + 10MB)) { 실패 "백업 위치의 빈 공간이 모자랍니다(필요 약 $(크기글 ($합계 * 1.1)), 남음 $(크기글 $드라이브.AvailableFreeSpace)). 아무것도 바꾸지 않았습니다."; 끝내기 3 }
} catch { }

$이름 = "오늘의연결-초기화백업-$PC이름-$시각"
$zip = Join-Path $대상 "$이름.zip"
$해시파일 = Join-Path $대상 "$이름.zip.sha256"
$목록파일 = Join-Path $대상 "$이름-목록.txt"
로그시작 (Join-Path $대상 "오늘의연결-초기화기록-$PC이름-$시각.txt")
기록 "백업 위치: $대상"

# ── 5. 멈추기(지우지 않음) ─────────────────────────────────────────────────
# 순서: 작업 멈춤 → 숨김 시작기 멈춤(안 그러면 5분 뒤 다시 띄움) → 프로그램 정상 종료 요청 → 남으면 강제.
기록 ""
기록 "[1/4] 프로그램을 멈춥니다(아직 아무것도 지우지 않습니다)"
if ($작업) { try { Stop-ScheduledTask -TaskName $작업이름 -ErrorAction SilentlyContinue; 성공 "작업 스케줄러 작업을 멈췄습니다(등록은 아직 그대로)" } catch { } }
$멈춘시작기 = 0
try {
  $목록 = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.ProcessId -ne $PID -and $_.CommandLine -and
    ((($_.Name -eq "wscript.exe" -or $_.Name -eq "cscript.exe") -and $_.CommandLine -like "*숨김실행.vbs*") -or
     ($_.Name -eq "powershell.exe" -and ($_.CommandLine -like "*tc-launcher*" -or $_.CommandLine -like "*숨김실행.ps1*"))) })
  foreach ($p in $목록) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $멈춘시작기++ }
} catch { 경고 "숨김 시작기 목록을 읽지 못했습니다: $($_.Exception.Message)" }
if ($멈춘시작기 -gt 0) { 성공 "숨김 시작기 $멈춘시작기 개를 멈췄습니다" }

# ★ 2026-11-25 소유자 세션 — 새 프로그램(PC 원본·local-first)은 /api/* 에 열쇠 헤더(X-TC-Local-Key — 켤 때마다 이 계정 전용
#   열쇠 파일에 쓴다)를, 상태를 바꾸는 요청에 Origin 을 요구한다. 열쇠 파일을 못 읽으면(옛 판) 헤더 없이 보낸다 — 거절되면
#   아래에서 20초 뒤 강제로 끈다(예전과 같은 안전망).
function 정상종료([string]$프로세스이름, [int[]]$포트들, [string[]]$허용경로, [string[]]$열쇠파일들 = @()) {
  $돌던것 = @(Get-Process -Name $프로세스이름 -ErrorAction SilentlyContinue)
  if ($허용경로) { $돌던것 = @($돌던것 | Where-Object { $pp = ""; try { $pp = [string]$_.Path } catch { }; $ok = $false; foreach ($h in $허용경로) { if ($pp -and (안인가 $pp $h)) { $ok = $true } }; $ok }) }
  if ($돌던것.Count -eq 0) { return }
  foreach ($포트 in $포트들) {
    $종료헤더 = @{ Origin = "http://127.0.0.1:$포트" }
    foreach ($kf in $열쇠파일들) { if ($종료헤더.ContainsKey("X-TC-Local-Key")) { break }; try { $열쇠 = ([IO.File]::ReadAllText($kf)).Trim(); if ($열쇠) { $종료헤더["X-TC-Local-Key"] = $열쇠 } } catch { } }
    try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$포트/api/shutdown" -Headers $종료헤더 -ContentType "application/json" -Body "{}" -TimeoutSec 5 | Out-Null; 기록 "  프로그램에 종료를 요청했습니다(포트 $포트) — 닫히기를 기다립니다(최대 20초)." } catch { }
  }
  $끝 = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $끝 -and @(Get-Process -Id ($돌던것.Id) -ErrorAction SilentlyContinue).Count -gt 0) { Start-Sleep -Milliseconds 500 }
  $남은것 = @(Get-Process -Id ($돌던것.Id) -ErrorAction SilentlyContinue)
  if ($남은것.Count -gt 0) { $남은것 | Stop-Process -Force -ErrorAction SilentlyContinue; 경고 "$프로세스이름 — 정상 종료가 끝나지 않아 강제로 껐습니다" }
  else { 성공 "$프로세스이름 을(를) 껐습니다" }
}
$포트 = 8788
foreach ($d in $설치폴더들) {
  try { $c = Get-Content -LiteralPath (Join-Path $d "config.json") -Raw -Encoding UTF8 | ConvertFrom-Json; if ($c.port) { $포트 = [int]$c.port } elseif ($c.화면 -and $c.화면.포트) { $포트 = [int]$c.화면.포트 } } catch { }
}
$PC열쇠들 = @($설치폴더들 | ForEach-Object { Join-Path $_ "pc-session.key" })
정상종료 ([IO.Path]::GetFileNameWithoutExtension($실행파일이름)) @($포트) @() $PC열쇠들
if ($찾은것.localfirst) { 정상종료 ([IO.Path]::GetFileNameWithoutExtension($LF실행파일)) @(8789) @($LF설치들) @($(if ($LF설정폴더) { Join-Path $LF설정폴더 "local-session.key" })) }
기록 "  (백업에 실패하면 여기서 멈춥니다. 다시 켜려면 PC 에 다시 로그인하십시오 — 작업 스케줄러 등록은 아직 남아 있습니다.)"

# ── 6. 백업 + 확인 ─────────────────────────────────────────────────────────
기록 ""
기록 "[2/4] 백업합니다: $zip"
try { Add-Type -AssemblyName System.IO.Compression } catch { }
try { Add-Type -AssemblyName System.IO.Compression.FileSystem } catch { }
$기대 = New-Object 'System.Collections.Generic.Dictionary[string,string]'
$목록줄 = New-Object System.Collections.Generic.List[string]
$목록줄.Add("# 오늘의연결 초기화 백업 목록 — $PC이름 $시각")
$목록줄.Add("# 형식: SHA-256  크기(바이트)  ZIP안이름  <-  원래 위치")
$목록줄.Add("# ★ 이 백업에는 회원 전화번호(회원명부)와 동기화 키가 들어 있습니다. 정상 동작을 확인한 뒤 PM 이 파기합니다.")
$백업오류 = ""
$fs = $null; $za = $null
try {
  $fs = New-Object IO.FileStream($zip, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $za = New-Object IO.Compression.ZipArchive($fs, [IO.Compression.ZipArchiveMode]::Create, $true, [Text.Encoding]::UTF8)
  $sha = [Security.Cryptography.SHA256]::Create()
  foreach ($x in $항목목록) {
    if ($x.링크) { $목록줄.Add("# 링크라 따라가지 않음(백업 안 함): $($x.경로)"); continue }
    if ($기대.ContainsKey($x.표)) { throw "ZIP 안 이름이 겹칩니다: $($x.표)" }
    $h = (Get-FileHash -LiteralPath $x.경로 -Algorithm SHA256).Hash.ToLower()
    $e = $za.CreateEntry($x.표, [IO.Compression.CompressionLevel]::Optimal)
    try { $e.LastWriteTime = [DateTimeOffset](Get-Item -LiteralPath $x.경로 -Force).LastWriteTime } catch { }
    $in = New-Object IO.FileStream($x.경로, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try { $out = $e.Open(); try { $in.CopyTo($out) } finally { $out.Dispose() } } finally { $in.Dispose() }
    $기대[$x.표] = $h
    $목록줄.Add("$h  $($x.크기)  $($x.표)  <-  $($x.경로)")
  }
  if ($작업XML) {
    $b = (New-Object Text.UTF8Encoding($false)).GetBytes($작업XML)
    $표 = "작업스케줄러/$작업이름.xml"
    $e = $za.CreateEntry($표); $out = $e.Open(); try { $out.Write($b, 0, $b.Length) } finally { $out.Dispose() }
    $h = (($sha.ComputeHash($b) | ForEach-Object { $_.ToString("x2") }) -join "")
    $기대[$표] = $h
    $목록줄.Add("$h  $($b.Length)  $표  <-  (작업 스케줄러 내보내기)")
  }
} catch { $백업오류 = $_.Exception.Message }
finally {
  if ($za) { try { $za.Dispose() } catch { if (-not $백업오류) { $백업오류 = $_.Exception.Message } } }
  if ($fs) { try { $fs.Dispose() } catch { } }
}
if ($백업오류) {
  실패 "백업을 만들지 못했습니다: $백업오류"
  기록 "  지운 것은 없습니다. 만들다 만 백업 파일: $zip (지워도 됩니다)"
  끝내기 4
}
try { [IO.File]::WriteAllLines($목록파일, $목록줄, (New-Object Text.UTF8Encoding($true))) } catch { 경고 "목록 파일을 쓰지 못했습니다: $($_.Exception.Message)" }

# 다시 열어 확인 — 항목 수와 항목마다 SHA-256. 하나라도 다르면 지우지 않는다.
$확인오류 = New-Object System.Collections.Generic.List[string]
$zr = $null
try {
  $zr = [IO.Compression.ZipFile]::OpenRead($zip)
  $본것 = 0
  foreach ($e in $zr.Entries) {
    if ($e.FullName.EndsWith("/")) { continue }
    $본것++
    if (-not $기대.ContainsKey($e.FullName)) { $확인오류.Add("목록에 없는 항목: $($e.FullName)"); continue }
    $s = $e.Open()
    try { $h = (($sha.ComputeHash($s) | ForEach-Object { $_.ToString("x2") }) -join "") } finally { $s.Dispose() }
    if ($h -ne $기대[$e.FullName]) { $확인오류.Add("SHA-256 불일치: $($e.FullName)") }
  }
  if ($본것 -ne $기대.Count) { $확인오류.Add("항목 수가 다릅니다: ZIP $본것 개, 목록 $($기대.Count) 개") }
} catch { $확인오류.Add("ZIP 을 다시 열지 못했습니다: $($_.Exception.Message)") }
finally { if ($zr) { $zr.Dispose() } }
if ($확인오류.Count -gt 0) {
  실패 "백업 확인에 실패했습니다 — 지우지 않습니다."
  foreach ($r in $확인오류 | Select-Object -First 20) { 기록 "      $r" }
  기록 "  지운 것은 없습니다. 다시 실행하거나 담당 개발자에게 이 기록 파일을 보내십시오."
  끝내기 4
}
$zip해시 = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
try { [IO.File]::WriteAllText($해시파일, "$zip해시  $이름.zip`r`n", (New-Object Text.UTF8Encoding($false))) } catch { 경고 "해시 파일을 쓰지 못했습니다: $($_.Exception.Message)" }
성공 "백업 확인 완료 — 항목 $($기대.Count)개, SHA-256 모두 일치"
기록 "      ZIP    : $zip"
기록 "      SHA-256: $zip해시"
기록 "      목록   : $목록파일"

# ── 7. 확인 낱말 ───────────────────────────────────────────────────────────
기록 ""
기록 "[3/4] 지우기 전 마지막 확인"
기록 "  위 [지울 것] 목록을 지웁니다. 되돌리려면 방금 만든 백업 ZIP 이 필요합니다(USB 를 안전하게 보관하십시오)."
$답 = Read-Host "지우려면 '초기화' 라고 입력하십시오(그 밖에는 취소)"
if ($답 -ne "초기화") {
  기록 "취소했습니다 — 아무것도 지우지 않았습니다(프로그램은 멈춘 상태, 다시 로그인하면 다시 켜집니다). 백업 ZIP 은 남아 있습니다."
  끝내기 5
}

# ── 8. 지우기 ─────────────────────────────────────────────────────────────
기록 ""
기록 "[4/4] 지웁니다"
$못지운것 = New-Object System.Collections.Generic.List[string]
function 지우기파일([string]$p) {
  for ($n = 1; $n -le 5; $n++) {
    try { Remove-Item -LiteralPath $p -Force -ErrorAction Stop; return $true }
    catch { if ($n -lt 5) { Start-Sleep -Milliseconds 400 } else { $못지운것.Add("$p — $($_.Exception.Message)") } }
  }
  return $false
}
# 비었을 때만 지운다 — 비지 않은 폴더에 Remove-Item 을 부르면 5.1 은 확인 창을 띄우고 멈춘다(재귀 삭제는 쓰지 않는다).
function 빈폴더지우기([string]$p) {
  if (-not (Test-Path -LiteralPath $p -PathType Container)) { return $true }
  $남은 = @(Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue)
  if ($남은.Count) { $못지운것.Add("$p — 안에 지우지 못한 것이 남아 폴더를 그대로 둠($($남은.Count)개)"); return $false }
  try { Remove-Item -LiteralPath $p -Force -ErrorAction Stop; return $true } catch { $못지운것.Add("$p — $($_.Exception.Message)"); return $false }
}
function 지우기링크폴더([string]$p) {
  try { [IO.Directory]::Delete($p, $false); return $true } catch { $못지운것.Add("$p — $($_.Exception.Message)"); return $false }
}
if ($작업) {
  try { Unregister-ScheduledTask -TaskName $작업이름 -Confirm:$false -ErrorAction Stop; 성공 "작업 스케줄러 등록을 지웠습니다" }
  catch { $못지운것.Add("작업 스케줄러 ""$작업이름"" — $($_.Exception.Message)") }
}
foreach ($f in $파일) { if (지우기파일 $f.경로) { 성공 "지움: $($f.경로)" } }
foreach ($t in $트리) {
  # 마지막 안전 확인 — 보호 폴더가 아니고, 백업 위치를 품지 않는다.
  $nm = Split-Path -Leaf $t.경로
  if ((위험한가 $t.경로) -or (안인가 $대상 $t.경로) -or -not (@("오늘의연결", "TodaysConnection-Local", ".todaysconnection-local") -contains $nm)) { $못지운것.Add("$($t.경로) — 안전 확인에 걸려 지우지 않음"); continue }
  $항목 = 훑기 $t.경로
  foreach ($e in $항목) { if (-not $e.폴더) { [void](지우기파일 $e.경로) } }
  # 링크 폴더는 링크만, 일반 폴더는 깊은 것부터 비었을 때 지운다.
  $폴더들 = @($항목 | Where-Object { $_.폴더 } | Sort-Object { $_.경로.Length } -Descending)
  foreach ($e in $폴더들) {
    if ($e.링크) { [void](지우기링크폴더 $e.경로) }
    else { [void](빈폴더지우기 $e.경로) }
  }
  if (빈폴더지우기 $t.경로) { 성공 "폴더를 지웠습니다: $($t.경로)" }
}
foreach ($d in @($빈폴더 | Sort-Object { $_.Length } -Descending)) {
  if ((Test-Path -LiteralPath $d -PathType Container) -and -not @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue)) {
    try { Remove-Item -LiteralPath $d -Force -ErrorAction Stop; 성공 "빈 폴더를 지웠습니다: $d" } catch { $못지운것.Add("$d — $($_.Exception.Message)") }
  } elseif (Test-Path -LiteralPath $d -PathType Container) {
    경고 "폴더에 다른 파일이 남아 있어 폴더는 그대로 둡니다: $d"
  }
}

# ── 9. 마무리 ─────────────────────────────────────────────────────────────
기록 ""
기록 "─────────────────────────────────────────────"
if ($못지운것.Count) {
  실패 "다음은 지우지 못했습니다(사용 중이거나 권한 잠금 — 이 도구는 소유권을 빼앗지 않습니다):"
  foreach ($r in $못지운것) { 기록 "      $r" }
  기록 "  PC 를 다시 시작한 뒤 다시 실행하거나, 전산 담당자에게 위 경로 삭제를 요청하십시오. 백업은 확인되어 있습니다."
} else { 성공 "초기화가 끝났습니다." }
기록 ""
기록 " 백업 ZIP : $zip"
기록 " SHA-256  : $zip해시"
기록 ""
기록 " ▶ 다음 순서"
기록 "   1) 웹 관리 화면 › 보안 › 동기화 키 [발급] — 새 키를 발급하면 옛 키는 바로 못 쓰게 됩니다(한 번만 보이니 복사해 두기)."
기록 "   2) 새 설치본 ZIP 을 [차단 해제] 후 압축을 풀고 설치.bat 실행."
기록 "   3) http://localhost:8788 [기관 연결 · 자료 폴더] 에 기관 주소·기관 서버(API) 주소·새 동기화 키·자료 폴더 입력."
기록 "   4) 백업 ZIP 안의 회원명부.csv 를 새 자료 폴더에 넣기(전화번호는 서버에 없습니다)."
기록 "─────────────────────────────────────────────"
if ($못지운것.Count) { 끝내기 6 }
끝내기 0
