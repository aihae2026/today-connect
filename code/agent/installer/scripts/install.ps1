#requires -version 5.1
<#
  오늘의연결 동기화 프로그램 — 설치 (Windows)

  ★ 관리자 권한을 요구하지 않도록 짰습니다.
    복지관 PC 는 담당자 계정에 관리자 권한이 없는 경우가 흔하고, UAC 창이 한 번 뜨는 것만으로
    "이건 내가 할 수 없는 일"이 되어 설치가 멈춥니다. 그래서
      · 설치 위치는 C:\오늘의연결 을 먼저 시도하되, 막히면 사용자 폴더로 물러납니다
      · 상주 등록은 '로그온할 때 이 사용자로' 도는 작업으로 만들고, 그것도 막히면
        시작프로그램 바로가기로 물러납니다
    무엇으로 등록됐는지는 마지막에 화면에 적습니다 — 조용히 다른 방식으로 넘어가지 않습니다.

  ★ 자료폴더는 설치 폴더와 **따로** 둡니다.
    자료폴더에는 회원명부(해체 키)와 발송 이력이 쌓입니다. 프로그램을 지울 때 같이 지워지면
    서버의 기록을 사람 이름으로 되돌릴 방법이 사라집니다. 제거 스크립트도 이 폴더는 건드리지 않습니다.

  ★ -원본모드 (PC 원본 전환 기관, pc-original-install.bat 이 -PcMode 로 부른다 — 설계 §4·§8-1 pc-ui)
    같은 실행 파일이 config.json 의 "mode":"pc" 를 보고 PC 원본 프로그램으로 뜬다. 그래서
      · 자동 시작 등록은 **옛 것과 같은 이름**("오늘의연결 동기화")을 덮어써 하나만 남긴다
      · 옛 방식의 시작프로그램 바로가기, local-first 실행본의 시작프로그램 바로가기는 찾아서 알리고(묻고) 지운다
      · 원본 DB 폴더·백업 폴더·config.json 은 icacls 로 "이 사용자 + SYSTEM" 만 열 수 있게 잠근다
        (Node 의 chmod 0600 은 Windows 에서 효과가 없다 — 검수 지적)
    초기 이행(서버 → 원본 DB)은 이 스크립트가 하지 않는다. 마지막에 이행 명령을 화면에 적어 준다.
#>
param(
  [string]$설치폴더 = "",
  [string]$자료폴더 = "",
  [string]$기관이름 = "",
  [Alias("PcMode")][switch]$원본모드,
  [string]$DB폴더 = "",
  [string]$백업폴더 = "",
  [string]$엑셀폴더 = "",
  [string]$기관코드 = ""
)

$ErrorActionPreference = "Stop"
$원본폴더 = Split-Path -Parent $PSScriptRoot     # scripts\ 의 한 칸 위 = 설치본 폴더
$실행파일이름 = "오늘의연결-동기화.exe"
$작업이름 = "오늘의연결 동기화"

function 알림($t) { Write-Host $t }
function 성공($t) { Write-Host "  [O] $t" -ForegroundColor Green }
function 경고($t) { Write-Host "  [!] $t" -ForegroundColor Yellow }

알림 ""
알림 "=== 오늘의연결 동기화 프로그램 설치 ==="
알림 ""

# ── 1. 어디에 넣을지 정한다 ────────────────────────────────────────────────
# C:\오늘의연결 은 담당자가 탐색기에서 바로 찾을 수 있어 먼저 시도합니다.
# 만들지 못하면(권한) 사용자 폴더로 물러납니다.
$뿌리 = "C:\오늘의연결"
try {
  if (-not (Test-Path $뿌리)) { New-Item -ItemType Directory -Path $뿌리 -Force | Out-Null }
  # 만들어졌더라도 쓸 수 있는지 실제로 확인한다 — 만들기만 되고 쓰기가 막히는 경우가 있다.
  $시험 = Join-Path $뿌리 ".쓰기시험"
  [IO.File]::WriteAllText($시험, "x"); Remove-Item $시험 -Force
} catch {
  $뿌리 = Join-Path $env:LOCALAPPDATA "오늘의연결"
  경고 "C:\오늘의연결 을 쓸 수 없어 다음 위치에 설치합니다: $뿌리"
  if (-not (Test-Path $뿌리)) { New-Item -ItemType Directory -Path $뿌리 -Force | Out-Null }
}

if (-not $설치폴더) { $설치폴더 = Join-Path $뿌리 "프로그램" }
if (-not $자료폴더) { $자료폴더 = Join-Path $뿌리 "자료" }

# ★ 2026-10-14 D2 — 경로에 % 가 있으면 멈춘다. 작업 스케줄러·WScript.Shell.Run·cmd 가 %이름% 을 환경 변수로 바꿔 버려
#   자동 시작이 엉뚱한 경로를 찾는다(이스케이프가 셋 다 달라 안전하게 감쌀 수 없다). -설치폴더 로 % 없는 경로를 주십시오.
if ($설치폴더 -match '%') {
  경고 "설치 폴더 경로에 % 가 있어 자동 시작을 안전하게 등록할 수 없습니다: $설치폴더"
  경고 "  -설치폴더 C:\오늘의연결\프로그램 처럼 % 없는 경로를 주고 다시 실행하십시오."
  exit 1
}
New-Item -ItemType Directory -Path $설치폴더 -Force | Out-Null
New-Item -ItemType Directory -Path $자료폴더 -Force | Out-Null
성공 "프로그램 폴더 : $설치폴더"
성공 "자료 폴더     : $자료폴더"

# ── 2. 파일 복사 ───────────────────────────────────────────────────────────
$원본실행 = Join-Path $원본폴더 $실행파일이름
if (-not (Test-Path $원본실행)) {
  throw "$실행파일이름 을 찾지 못했습니다. 압축을 푼 폴더 전체를 그대로 두고 설치.bat 를 실행하십시오."
}

# ★ 2026-10-14 R3 — 다시 설치할 때 옛 숨김 시작기(wscript 숨김실행.vbs · PowerShell 'tc-launcher')를 **먼저** 멈춘다.
#   시작기가 살아 있으면 아래에서 프로그램을 끈 뒤 5분마다 다시 띄우고, 새 시작기와 둘이 돌게 된다.
function 시작기멈추기 {
  $n = 0
  try {
    $목록 = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
      $_.ProcessId -ne $PID -and $_.CommandLine -and
      ((($_.Name -eq "wscript.exe" -or $_.Name -eq "cscript.exe") -and $_.CommandLine -like "*숨김실행.vbs*") -or
       ($_.Name -eq "powershell.exe" -and $_.CommandLine -like "*tc-launcher*")) })
    foreach ($p in $목록) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }
  } catch { }
  return $n
}
$멈춘시작기 = 시작기멈추기
if ($멈춘시작기 -gt 0) { 알림 "  돌던 숨김 시작기 $멈춘시작기 개를 멈췄습니다(다시 등록합니다)." }

# 이미 돌고 있으면 파일을 덮어쓸 수 없다 — 먼저 멈춘다(다시 설치하는 경우).
# ★ 2026-10-14 — 바로 강제 종료하면 PC 원본 모드가 동기화·백업을 끝맺지 못한다. 먼저 이 PC 화면의 종료 요청
#   (POST http://127.0.0.1:<port>/api/shutdown — 이 PC 에서만 받는다)을 보내 정상 종료(동기화 멈춤 → 백업 → 원본 닫기 → 잠금 해제)를
#   20초까지 기다리고, 그래도 남아 있으면(옛 server 모드 프로그램은 이 요청을 모른다) 그때 강제로 끈다.
$돌던것 = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($실행파일이름)) -ErrorAction SilentlyContinue)
if ($돌던것.Count -gt 0) {
  $포트 = 8788
  try {
    $옛설정 = Join-Path $설치폴더 "config.json"
    if (Test-Path $옛설정) {
      $oc = Get-Content $옛설정 -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($oc.port) { $포트 = [int]$oc.port } elseif ($oc.화면 -and $oc.화면.포트) { $포트 = [int]$oc.화면.포트 }
    }
  } catch { }
  # ★ 2026-11-25 소유자 세션 — 새 PC 원본 프로그램은 /api/* 에 세션(X-TC-Local-Key 열쇠 헤더)을, 상태를 바꾸는 요청에 Origin 을 요구한다
  #   (없으면 401·403). 열쇠는 프로그램이 켤 때마다 설정 파일 옆 pc-session.key 에 쓴다(이 사용자만 읽음). 열쇠 파일이 없으면
  #   (옛 판·server 모드) 열쇠 헤더 없이 보낸다 — 옛 판은 그래도 받고, 받지 않으면(401) 아래에서 20초 뒤 강제 종료로 넘어간다(예전과 같은 안전망).
  $종료헤더 = @{ Origin = "http://127.0.0.1:$포트" }
  try { $열쇠 = ([IO.File]::ReadAllText((Join-Path $설치폴더 "pc-session.key"))).Trim(); if ($열쇠) { $종료헤더["X-TC-Local-Key"] = $열쇠 } } catch { }
  try {
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$포트/api/shutdown" -Headers $종료헤더 -ContentType "application/json" -Body "{}" -TimeoutSec 5 | Out-Null
    알림 "  실행 중인 프로그램에 종료를 요청했습니다 — 백업을 마치고 닫히기를 기다립니다(최대 20초)."
  } catch { }
  $끝 = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $끝 -and @(Get-Process -Id ($돌던것.Id) -ErrorAction SilentlyContinue).Count -gt 0) { Start-Sleep -Milliseconds 500 }
  $남은것 = @(Get-Process -Id ($돌던것.Id) -ErrorAction SilentlyContinue)
  if ($남은것.Count -gt 0) { 경고 "정상 종료가 끝나지 않아 강제로 끕니다."; $남은것 | Stop-Process -Force -ErrorAction SilentlyContinue }
}

foreach ($f in @($실행파일이름, "config.example.json", "회원명부-양식.csv", "안내.txt")) {
  $src = Join-Path $원본폴더 $f
  if (Test-Path $src) { Copy-Item $src -Destination $설치폴더 -Force }
}
성공 "프로그램 파일을 복사했습니다"

# ── 2-1. 인터넷에서 받은 표시(Mark-of-the-Web)를 떼어 낸다 ────────────────
# ★ 왜 필요한가 — 이 설치본은 **웹에서 내려받는다**(관리 화면의 [설치본 받기]). 윈도우는 그렇게
#   받은 파일에 "다른 컴퓨터에서 왔다" 는 표시를 붙이고, 그 표시가 붙은 실행파일을 두 번 누르면
#   SmartScreen 이 "Windows 에서 PC 를 보호했습니다" 로 막는다. 담당자에게는 그것이 방화벽처럼
#   보이고, 프로그램이 아예 돌지 않으므로 http://localhost:8788 도 열리지 않는다.
#   압축을 푼 파일들은 그 표시를 그대로 물려받으므로 여기서 떼어 낸다.
# ★ 표시는 압축을 풀 때 이미 붙는다 — 그래서 zip 자체를 [차단 해제] 하는 것이 가장 확실하고,
#   안내.txt 와 README 8장에 그 절차를 적어 두었다. 이 줄은 그것을 잊었을 때의 안전망이다.
Get-ChildItem -Path $설치폴더 -Recurse -File -ErrorAction SilentlyContinue |
  Unblock-File -ErrorAction SilentlyContinue
성공 "인터넷에서 받은 표시를 떼어 냈습니다 (SmartScreen 차단 방지)"

# ── 3. config.json ─────────────────────────────────────────────────────────
# 이미 있으면 덮어쓰지 않습니다 — 동기화키가 그 안에 있습니다.
$설정 = Join-Path $설치폴더 "config.json"
if (Test-Path $설정) {
  # ★ 2026-09-09 — 옛 버전이 남긴 SENS 키 네 개를 **지웁니다.**
  #
  #   그전에는 이 컴퓨터가 네이버 클라우드로 직접 문자를 보내서, config.json 에
  #   serviceId·accessKey·secretKey·발신번호가 **평문으로** 들어 있었습니다. 이제 발송은
  #   서버가 기관 자격으로 합니다. 프로그램이 그 값을 더 이상 읽지 않지만, **읽지 않는 것과
  #   파일에서 사라지는 것은 다릅니다** — 남겨 두면 그 PC 를 열어 본 사람이 계정 전체 권한이
  #   걸린 키를 그대로 가져갑니다. 그래서 여기서 지웁니다.
  #
  #   지우기 전에 한 벌 백업해 둡니다(config.json.bak-<날짜>). 되돌릴 일이 있어서가 아니라,
  #   기관이 네이버 클라우드 콘솔에서 **그 키를 폐기할 때** 어떤 키였는지 확인할 수 있어야
  #   하기 때문입니다. 폐기가 끝나면 그 백업 파일도 지우십시오.
  try {
    $c = Get-Content $설정 -Raw -Encoding UTF8 | ConvertFrom-Json
    $지울것 = @("serviceId", "accessKey", "secretKey", "발신번호")
    $있는것 = @()
    foreach ($k in $지울것) {
      if ($c.문자 -and $c.문자.PSObject.Properties.Name -contains $k) { $있는것 += $k }
    }
    if ($있는것.Count -gt 0) {
      $백업 = "$설정.bak-" + (Get-Date -Format "yyyyMMdd-HHmmss")
      Copy-Item $설정 $백업
      foreach ($k in $있는것) { $c.문자.PSObject.Properties.Remove($k) }
      [IO.File]::WriteAllText($설정, ($c | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
      성공 "config.json 에서 옛 문자 인증키 $($있는것.Count)개를 지웠습니다 (백업: $(Split-Path $백업 -Leaf))"
      Write-Host "  ⚠ 그 키는 네이버 클라우드 콘솔에서도 폐기해 주십시오 — 파일에서 지운다고 키가 무효가 되지는 않습니다." -ForegroundColor Yellow
      Write-Host "  ⚠ 폐기가 끝나면 백업 파일도 지우십시오: $백업" -ForegroundColor Yellow
    } else {
      성공 "config.json 이 이미 있어 그대로 둡니다 (동기화키 보존)"
    }
  } catch {
    # 설정을 못 읽어도 설치는 계속합니다 — 프로그램이 그 값을 읽지 않으므로 동작에는 지장이 없습니다.
    Write-Host "  ⚠ config.json 을 정리하지 못했습니다($($_.Exception.Message)). 옛 문자 인증키가 남아 있을 수 있습니다." -ForegroundColor Yellow
  }
} else {
  $예시 = Join-Path $설치폴더 "config.example.json"
  $j = Get-Content $예시 -Raw -Encoding UTF8 | ConvertFrom-Json
  $j.폴더.경로 = $자료폴더
  if ($기관이름) { $j.기관.이름 = $기관이름 }
  # ★ BOM 없이 써야 합니다. Out-File -Encoding UTF8 은 BOM 을 붙이고,
  #   그러면 프로그램이 설정을 읽다 문법 오류로 죽습니다(프로그램 쪽에서도 걷어내지만
  #   애초에 붙이지 않는 것이 맞습니다).
  [IO.File]::WriteAllText($설정, ($j | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
  성공 "config.json 을 만들었습니다 (폴더.경로 = $자료폴더)"
}

# ── 3-1. PC 원본 모드 설정 (-원본모드 일 때만) ────────────────────────────
# config.json 의 다른 값(기관 주소·동기화키·연결 토큰)은 그대로 둔다 — 웹에 붙여 둔 연결 코드가 계속 유효하다(§4-2).
# 프로그램은 옛 키(기관.주소·기관.동기화키·폴더.경로·연결.토큰·화면.포트)로 물러나 읽는다.
function 사용자전용([string]$경로, [switch]$파일, [switch]$관리자) {
  # 상속을 끊고 이 사용자와 SYSTEM 만 남긴다. SYSTEM 은 SID 로 적는다(한국어 윈도우는 그룹 이름이 번역돼 있다).
  # -관리자: Administrators(*S-1-5-32-544)도 남긴다 — 프로그램 폴더·설정은 다른 관리자 계정이 다시 설치·제거할 수 있어야 한다.
  #          원본 DB·백업 폴더는 이 사용자 전용 그대로(실명이 든 자료).
  # ★ 계정 이름 대신 SID(*S-1-5-21-…)로 준다 — 한국어 Windows·Microsoft 계정·도메인 이름 변환 실패를 피한다(로컬 원본 DB 의 acl.mjs 와 같은 원칙).
  #   SID 를 못 읽는 드문 경우에만 예전처럼 "도메인\사용자" 이름으로 물러난다.
  $나 = "$env:USERDOMAIN\$env:USERNAME"
  try { $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; if ($sid -match '^S-1-') { $나 = "*$sid" } } catch { }
  $권한 = if ($파일) { "F" } else { "(OI)(CI)F" }
  $부여 = @("${나}:$권한", "*S-1-5-18:$권한")
  if ($관리자) { $부여 += "*S-1-5-32-544:$권한" }
  $명령 = "icacls `"$경로`" /inheritance:r " + (($부여 | ForEach-Object { "/grant:r `"$_`"" }) -join " ")
  $인자 = @($경로, "/inheritance:r"); foreach ($g in $부여) { $인자 += "/grant:r"; $인자 += $g }
  try {
    & icacls @인자 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls 종료 코드 $LASTEXITCODE" }
    성공 "이 사용자만 열 수 있게 잠갔습니다: $경로"
  } catch {
    경고 "권한을 잠그지 못했습니다($($_.Exception.Message)). 관리자에게 아래 명령을 부탁하십시오:"
    Write-Host "      $명령"
  }
}

if ($원본모드) {
  알림 ""
  알림 "--- PC 원본 모드 설정 ---"
  $c = Get-Content $설정 -Raw -Encoding UTF8 | ConvertFrom-Json
  if (-not $DB폴더) { $DB폴더 = Join-Path $뿌리 "원본" }
  if (-not $엑셀폴더) { $엑셀폴더 = if ($c.폴더 -and $c.폴더.경로) { $c.폴더.경로 } else { $자료폴더 } }
  if (-not $백업폴더 -and $c.backupDirectory) { $백업폴더 = $c.backupDirectory; 성공 "이전 설정의 백업 폴더를 그대로 씁니다: $백업폴더" }
  if (-not $백업폴더) {
    알림 "  백업 폴더는 반드시 있어야 합니다. 원본 DB 와 다른 드라이브(USB·외장 디스크·기관 백업 폴더)를 권합니다."
    $백업폴더 = Read-Host "  백업 폴더 전체 경로 (그냥 Enter = $뿌리\백업)"
    if (-not $백업폴더) { $백업폴더 = Join-Path $뿌리 "백업"; 경고 "원본과 같은 디스크입니다 — 디스크가 고장 나면 백업도 함께 잃습니다. 나중에 다른 드라이브로 옮기십시오." }
  }
  # ★ 2026-10-14 — 백업 폴더는 아래에서 "이 사용자만" 으로 잠근다. 드라이브 루트(D:\)나 이미 다른 파일이 든 폴더를 그대로
  #   잠그면 그 안의 남의 자료·드라이브 전체 권한이 바뀐다 → 그 아래 '오늘의연결-백업' 하위 폴더를 만들어 그것만 잠근다.
  #   (이미 우리 하위 폴더이거나 .tcbackup 만 든 폴더면 그대로 쓴다 — 다시 설치하는 경우.)
  $백업전체 = [IO.Path]::GetFullPath($백업폴더)
  $루트인가 = ([IO.Path]::GetPathRoot($백업전체).TrimEnd('\') -eq $백업전체.TrimEnd('\'))
  $남의것 = $false
  if (Test-Path -LiteralPath $백업전체) {
    $남의것 = @(Get-ChildItem -Force -LiteralPath $백업전체 -ErrorAction SilentlyContinue | Where-Object { $_.PSIsContainer -or $_.Extension -ne ".tcbackup" }).Count -gt 0
  }
  if ((Split-Path -Leaf $백업전체) -ne "오늘의연결-백업" -and ($루트인가 -or $남의것)) {
    $백업폴더 = Join-Path $백업전체 "오늘의연결-백업"
    경고 "백업 폴더가 드라이브 맨 위이거나 다른 파일이 들어 있어, 그 아래 하위 폴더를 만들어 씁니다: $백업폴더"
  } else { $백업폴더 = $백업전체 }
  foreach ($d in @($DB폴더, $백업폴더, $엑셀폴더)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
  if ((Resolve-Path $DB폴더).Path -eq (Resolve-Path $백업폴더).Path) { throw "백업 폴더는 원본 DB 폴더와 달라야 합니다." }
  # 기관 웹 주소·동기화 키: 옛 설정에 제대로 된 값이 있으면 그대로 쓰고(웹 연결 코드 유지), 없으면 여기서 묻는다.
  $주소 = if ($c.webOrigin) { $c.webOrigin } elseif ($c.기관 -and $c.기관.주소) { $c.기관.주소 } else { "" }
  $주소코드 = ""
  try { $주소코드 = ([Uri]$주소).AbsolutePath.Trim('/').Split('/')[0].ToLower() } catch { }
  if ($주소 -notmatch '^https://' -or $주소코드 -notmatch '^[a-z0-9-]{1,40}$') {
    $주소 = (Read-Host "  기관 웹 주소 (예: https://<기관 웹 주소>/abc)").Trim()
    try { $주소코드 = ([Uri]$주소).AbsolutePath.Trim('/').Split('/')[0].ToLower() } catch { $주소코드 = "" }
  }
  if (-not $기관코드) { $기관코드 = $주소코드 }
  if ($기관코드 -notmatch '^[a-z0-9-]{1,40}$') { throw "기관 웹 주소 끝의 기관코드(영문 소문자·숫자·하이픈)를 확인하십시오: $주소" }
  $키 = if ($c.syncKey) { $c.syncKey } elseif ($c.기관 -and $c.기관.동기화키) { $c.기관.동기화키 } else { "" }
  $넣을것 = [ordered]@{ mode = "pc"; institution = $기관코드; webOrigin = $주소; db = (Join-Path $DB폴더 "$기관코드.sqlite"); backupDirectory = $백업폴더; excelDirectory = $엑셀폴더 }
  # 기관 서버(API) 주소: 기본값 없음. 옛 설정에 값이 있으면 그대로 두고(기존 설치 동작 유지), 없을 때만 묻는다.
  if (-not $c.server -and -not ($c.기관 -and $c.기관.서버)) {
    $서버 = ""
    for ($i = 0; $i -lt 5 -and $서버 -notmatch '^https://[^\s/]+'; $i++) { $서버 = (Read-Host "  기관 서버(API) 주소 (예: https://<기관 서버 주소>, 기관 운영 담당자에게 받은 값)").Trim().Trim('"') }
    if ($서버 -notmatch '^https://[^\s/]+') { throw "기관 서버(API) 주소를 입력하지 않았습니다. https:// 로 시작하는 주소를 받아 다시 실행하십시오." }
    $넣을것.server = ([Uri]$서버).GetLeftPart([UriPartial]::Authority)
  }
  if ($키 -notmatch '^tcsync_') {
    $보안 = Read-Host "  동기화 키 (관리 화면에서 발급, tcsync_ 로 시작 — 입력이 보이지 않습니다)" -AsSecureString
    $키 = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($보안)).Trim()
    if ($키 -notmatch '^tcsync_') { 경고 "동기화 키 형식이 아닙니다. 나중에 config.json 의 syncKey 에 넣으십시오(프로그램 화면이 안내합니다)." } else { $넣을것.syncKey = $키 }
  }
  foreach ($k in $넣을것.Keys) { $c | Add-Member -NotePropertyName $k -NotePropertyValue $넣을것[$k] -Force }
  [IO.File]::WriteAllText($설정, ($c | ConvertTo-Json -Depth 10), (New-Object Text.UTF8Encoding($false)))
  성공 "config.json 을 PC 원본 모드로 바꿨습니다 (원본 DB: $($넣을것.db))"
  사용자전용 $DB폴더
  사용자전용 $백업폴더
  # ★ 2026-10-14 — 프로그램은 설정을 임시 파일 + 이름 바꾸기로 저장한다(saveJson). 그러면 파일에만 건 잠금은 다음 저장 때 사라지고
  #   새 파일이 폴더 권한을 물려받는다 → 설정이 든 **프로그램 폴더 자체**를 잠가 새 파일도 이 사용자 전용이 되게 한다(파일도 함께).
  사용자전용 $설치폴더 -관리자
  사용자전용 $설정 -파일 -관리자
}

# ── 4. 회원명부 자리 만들기 ────────────────────────────────────────────────
# ★ 2026-10-14 G3 — PC 원본 모드에는 회원명부.csv 가 없다(명단·이름의 원본은 PC 원본 DB, 웹에서 입력). 옛 방식에서만 만든다.
$명부 = Join-Path $자료폴더 "회원명부.csv"
if (-not $원본모드) {
  if (Test-Path $명부) {
    성공 "회원명부.csv 가 이미 있습니다"
  } else {
    Copy-Item (Join-Path $원본폴더 "회원명부-양식.csv") -Destination $명부 -Force
    성공 "빈 회원명부.csv 를 만들었습니다 — 엑셀로 열어 채우십시오"
  }
}

# ── 5. 켤 때 자동으로 돌게 등록 ────────────────────────────────────────────
$exe = Join-Path $설치폴더 $실행파일이름
# ★ 2026-10-14 G5 — 실행 파일은 콘솔 프로그램이라 그대로 등록하면 로그인 때 검은 창이 뜨고, 담당자가 그 창을 닫으면 프로그램이
#   꺼진다(동기화·백업 중단). 그래서 창 없이 띄우는 작은 시작기로 등록한다.
#   ※ .vbs 는 UTF-16(BOM) 으로 쓴다 — wscript 는 BOM 없는 파일을 시스템 코드페이지로 읽어 한글 경로가 깨진다.
# ★ D2 — WSH(wscript) 를 정책으로 끈 PC 가 있다. 설치 때 실제로 .vbs 를 한 번 돌려 보고(종료 코드 7), 안 되면 PowerShell 시작기.
#   어느 방식으로 등록했는지 설치 화면 끝 "상주 등록" 줄에 적는다.
#   ※ 작업 스케줄러의 "실패하면 다시 시작"(RestartInterval·RestartCount)은 작업을 **띄우지 못했을 때**만 걸린다 — 0 아닌 종료 코드는
#     '실패'로 치지 않는다(문서 기준, Windows 실측 확인 필요). 그래서 다시 띄우기는 시작기 안에서 한다: 종료 코드 0(정상 종료 —
#     PC 화면 [프로그램 끄기]·/api/shutdown)이면 끝, 아니면 5분 뒤 다시(최대 288번 ≒ 하루). 스케줄러 설정은 띄우기 실패 대비로 둔다.
# ★ R3 — 시작기는 실행 파일이 없어지면(제거·폴더 삭제) 바로 끝난다 — 없는 exe 를 하루 동안 다시 띄우려 하지 않는다.
# ★ R4 — 로그는 프로그램이 직접 쓴다(--background → logs\오늘의연결.log, 5MB 넘기 직전 .1 로 — 오래 켜 둬도 상한 유지).
#   시작기는 콘솔 출력(거의 없음 — 프로그램이 로그를 잡기 전 오류만)을 logs\시작기.log 에 붙이고, 띄우기 직전 1MB 를 넘었으면 .1 로 돌린다.
# ★ R5 — PowerShell 시작기는 **제한 언어 모드(Constrained Language)·실행 정책과 무관하게** 돌도록 스크립트 파일·.NET 호출 없이
#   cmdlet 만 쓴 짧은 -Command 로 등록하고, 설치 때 같은 모양을 실제로 한 번 돌려(종료 코드 7) 확인한다.
$로그폴더 = Join-Path $설치폴더 "logs"
New-Item -ItemType Directory -Path $로그폴더 -Force | Out-Null
$로그 = Join-Path $로그폴더 "오늘의연결.log"
$시작기로그 = Join-Path $로그폴더 "시작기.log"
$시작기로그상한 = 1048576   # 1MB — 프로그램 로그(5MB)와 따로
$재시작대기초 = 300
$재시작한도 = 288
$명령줄 = 'cmd /d /c ""' + $exe + '" --background >> "' + $시작기로그 + '" 2>&1"'
$wscript = Join-Path $env:WINDIR "System32\wscript.exe"
$cscript = Join-Path $env:WINDIR "System32\cscript.exe"
$powershell = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"

# (가) wscript 시작기
$시작기 = Join-Path $설치폴더 "숨김실행.vbs"
$vbs = 'Set sh = CreateObject("WScript.Shell")' + "`r`n" +
       'Set fso = CreateObject("Scripting.FileSystemObject")' + "`r`n" +
       'sh.CurrentDirectory = "' + $설치폴더 + '"' + "`r`n" +
       'exe = "' + $exe + '"' + "`r`n" +
       'logf = "' + $시작기로그 + '"' + "`r`n" +
       'n = 0' + "`r`n" +
       'rc = 0' + "`r`n" +
       'Do While fso.FileExists(exe)' + "`r`n" +
       '  On Error Resume Next' + "`r`n" +
       '  If fso.FileExists(logf) Then' + "`r`n" +
       '    If fso.GetFile(logf).Size > ' + $시작기로그상한 + ' Then' + "`r`n" +
       '      If fso.FileExists(logf & ".1") Then fso.DeleteFile logf & ".1", True' + "`r`n" +
       '      fso.MoveFile logf, logf & ".1"' + "`r`n" +
       '    End If' + "`r`n" +
       '  End If' + "`r`n" +
       '  On Error GoTo 0' + "`r`n" +
       '  rc = sh.Run("' + $명령줄.Replace('"', '""') + '", 0, True)' + "`r`n" +
       '  If rc = 0 Then Exit Do' + "`r`n" +
       '  n = n + 1' + "`r`n" +
       '  If n >= ' + $재시작한도 + ' Then Exit Do' + "`r`n" +
       '  WScript.Sleep ' + ($재시작대기초 * 1000) + "`r`n" +
       'Loop' + "`r`n" +
       'WScript.Quit rc' + "`r`n"
[IO.File]::WriteAllText($시작기, $vbs, [Text.Encoding]::Unicode)

# (나) PowerShell 시작기(WSH 가 막힌 PC 용) — 파일 없이 -Command 한 줄. 작은따옴표 문자열 안의 ' 는 '' 로, 큰따옴표는 쓰지 않는다
#   (작업 스케줄러·바로가기 인자의 큰따옴표 안에 들어가므로). 쓰는 것: Set-Location·Test-Path·& 실행·$LASTEXITCODE·Start-Sleep 뿐
#   — 제한 언어 모드에서도 허용되는 것만. 'tc-launcher' 표식은 제거·재설치 때 이 시작기 프로세스를 찾는 데 쓴다.
$q = { param($t) "'" + $t.Replace("'", "''") + "'" }
function PS시작기코드($실행, $인자, [switch]$한번) {
  '$tc=''tc-launcher'';$e=' + (& $q $실행) + ';$n=0;$rc=1;Set-Location -LiteralPath ' + (& $q $설치폴더) +
  ';while(Test-Path -LiteralPath $e){& $e ' + $인자 + ';$rc=$LASTEXITCODE;if($rc -eq 0' + $(if ($한번) { ' -or $true' } else { '' }) +
  '){break};$n++;if($n -ge ' + $재시작한도 + '){break};Start-Sleep -Seconds ' + $재시작대기초 + '};exit $rc'
}
$psArgs = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + (PS시작기코드 $exe '--background') + '"'

function WSH사용가능 {
  # 정책 값(Enabled=0)을 먼저 보고, 실제로 cscript 로 작은 .vbs 를 돌려 종료 코드 7 이 돌아오는지 확인한다(AppLocker 등도 여기서 걸린다).
  try {
    foreach ($k in @("HKLM:\SOFTWARE\Microsoft\Windows Script Host\Settings", "HKCU:\SOFTWARE\Microsoft\Windows Script Host\Settings")) {
      $v = (Get-ItemProperty -Path $k -Name Enabled -ErrorAction SilentlyContinue).Enabled
      if ($null -ne $v -and "$v" -eq "0") { return $false }
    }
    if (-not (Test-Path $wscript) -or -not (Test-Path $cscript)) { return $false }
    $시험 = Join-Path $env:TEMP ("tc-wsh-" + [guid]::NewGuid().ToString("N") + ".vbs")
    [IO.File]::WriteAllText($시험, "WScript.Quit 7`r`n", [Text.Encoding]::Unicode)
    try { $p = Start-Process -FilePath $cscript -ArgumentList "//nologo //B `"$시험`"" -WindowStyle Hidden -Wait -PassThru; return ($p.ExitCode -eq 7) }
    finally { Remove-Item $시험 -Force -ErrorAction SilentlyContinue }
  } catch { return $false }
}
function PS시작기사용가능 {
  # R5 — 등록할 것과 **같은 모양**(같은 powershell.exe·같은 스위치·같은 cmdlet)으로, 실행 파일 대신 cmd 의 'exit 7' 을 한 번 돌린다.
  #   이 사용자의 언어 모드·실행 정책·AppLocker 에서 그대로 도는지 본다. 프로그램은 띄우지 않는다.
  try {
    if (-not (Test-Path $powershell)) { return $false }
    $시험인자 = '-NoProfile -NonInteractive -WindowStyle Hidden -Command "' + (PS시작기코드 $env:ComSpec '/d /c exit 7' -한번) + '"'
    $p = Start-Process -FilePath $powershell -ArgumentList $시험인자 -WindowStyle Hidden -Wait -PassThru
    return ($p.ExitCode -eq 7)
  } catch { return $false }
}
$수동시작안내 = $false
if (WSH사용가능) {
  $시작실행 = $wscript; $시작인자 = "`"$시작기`""; $시작방식 = "숨김 시작기 wscript(숨김실행.vbs)"
} elseif (PS시작기사용가능) {
  $시작실행 = $powershell; $시작인자 = $psArgs; $시작방식 = "숨김 시작기 PowerShell(이 PC 는 WSH 가 꺼져 있음 — 로그인 때 창이 잠깐 깜빡일 수 있음)"
  경고 "이 PC 는 Windows Script Host(wscript)가 꺼져 있거나 막혀 있어 PowerShell 숨김 시작으로 등록합니다."
} else {
  # 둘 다 막힌 PC — 실행 파일을 직접 등록한다(창이 보인다). 창을 닫으면 꺼지므로 설치 화면 끝에 수동 시작 안내를 크게 적는다.
  $시작실행 = $exe; $시작인자 = "--background"; $시작방식 = "직접 실행(숨김 시작기를 쓸 수 없는 PC — 검은 창이 뜹니다, 닫지 마십시오)"
  $수동시작안내 = $true
  경고 "이 PC 는 wscript 와 PowerShell 숨김 시작이 모두 막혀 있습니다. 실행 파일을 직접 등록합니다(창이 보입니다)."
}
$등록방식 = ""
try {
  # 이 사용자로, 로그온할 때. 관리자 권한이 필요 없도록 RunLevel 은 Limited 로 둡니다.
  $동작 = New-ScheduledTaskAction -Execute $시작실행 -Argument $시작인자 -WorkingDirectory $설치폴더
  $방아쇠 = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  # 띄우기 실패 때 5분 뒤 다시(프로그램이 죽은 뒤 다시 띄우기는 시작기가 한다 — 위 D2 주석). 노트북에서도 돌아야 하므로 배터리 조건은 풉니다.
  $설정옵션 = New-ScheduledTaskSettingsSet -RestartInterval (New-TimeSpan -Minutes 5) -RestartCount 99 `
      -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0)
  Register-ScheduledTask -TaskName $작업이름 -Action $동작 -Trigger $방아쇠 -Settings $설정옵션 `
      -Description "오늘의연결 — 서버의 가명 출결을 받아 이 PC 에서 실명으로 복원합니다." -Force | Out-Null
  $등록방식 = "작업 스케줄러 (`"$작업이름`") · $시작방식"
  성공 "작업 스케줄러에 등록했습니다 — 로그인할 때마다 저절로 켜집니다"
} catch {
  # 작업 등록이 막히는 PC 가 있습니다(정책·권한). 그럴 때는 시작프로그램 바로가기로 물러납니다.
  경고 "작업 스케줄러에 등록하지 못했습니다: $($_.Exception.Message)"
  $시작폴더 = [Environment]::GetFolderPath("Startup")
  $바로가기 = Join-Path $시작폴더 "오늘의연결 동기화.lnk"
  $ws = New-Object -ComObject WScript.Shell
  $s = $ws.CreateShortcut($바로가기)
  $s.TargetPath = $시작실행
  $s.Arguments = $시작인자
  $s.WorkingDirectory = $설치폴더
  $s.WindowStyle = 7   # 최소화 — PowerShell 시작기일 때 깜빡임을 줄인다
  $s.Description = "오늘의연결 동기화"
  $s.Save()
  $등록방식 = "시작프로그램 바로가기 · $시작방식"
  성공 "대신 시작프로그램에 넣었습니다 — 로그인할 때마다 켜집니다"
}

# ── 5-1. 자동 시작 중복 막기 ────────────────────────────────────────────────
# 같은 프로그램이 두 번 켜지면 두 번째는 스스로 멈추지만(잠금 파일·포트), 시작할 때마다 오류 창이 남는다. 미리 치운다.
$시작폴더 = [Environment]::GetFolderPath("Startup")
if ($등록방식 -like "작업 스케줄러*") {
  $옛바로가기 = Join-Path $시작폴더 "오늘의연결 동기화.lnk"
  if (Test-Path $옛바로가기) { Remove-Item $옛바로가기 -Force; 성공 "예전에 만든 시작프로그램 바로가기를 지웠습니다(작업 스케줄러 하나만 남김)" }
}
if ($원본모드) {
  $로컬 = Join-Path $시작폴더 "TodaysConnection Local.lnk"
  if (Test-Path $로컬) {
    경고 "local-first 시험 실행본(TodaysConnection Local)이 로그인할 때 자동으로 켜지게 되어 있습니다."
    $답2 = Read-Host "  PC 원본 프로그램과 함께 돌면 안 됩니다. 자동 시작을 끌까요? (Y/N)"
    if ($답2 -match '^[Yy]') { Remove-Item $로컬 -Force; 성공 "local-first 자동 시작을 껐습니다(프로그램·DB 는 그대로 있습니다)" }
    else { 경고 "그대로 두었습니다. 두 프로그램이 같은 기관 자료를 따로 고치지 않게 주의하십시오." }
  }
  if (Get-Process -Name "todaysconnection-local" -ErrorAction SilentlyContinue) { 경고 "local-first 실행본이 지금 돌고 있습니다. 작업 관리자에서 끄십시오." }
  $다른작업 = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { ($_.TaskName -like "*오늘의연결*" -or $_.TaskName -like "*TodaysConnection*") -and $_.TaskName -ne $작업이름 }
  foreach ($j in $다른작업) { 경고 "다른 자동 실행 작업이 있습니다: $($j.TaskName) — 작업 스케줄러에서 확인 후 사용 안 함으로 바꾸십시오." }
  foreach ($다른곳 in @("C:\오늘의연결\프로그램", (Join-Path $env:LOCALAPPDATA "오늘의연결\프로그램"))) {
    if ($다른곳 -ne $설치폴더 -and (Test-Path (Join-Path $다른곳 $실행파일이름))) { 경고 "예전 설치본이 다른 곳에도 있습니다: $다른곳 (자동 시작은 이번 설치본만 가리킵니다)" }
  }
}

# ── 5-2. 바탕화면 "오늘의연결 화면 열기" (PC 원본 모드) ─────────────────────────
# ★ 2026-11-25 소유자 세션 — PC 원본 화면은 주소(http://localhost:8788)를 직접 열면 401(세션 없음)이다. 프로그램이 1회용 실행 토큰을
#   붙여 열어야 한다(--open: 이미 켜져 있으면 화면만 열고 끝, 꺼져 있으면 이 창에서 프로그램을 켜고 화면을 연다). 그 바로가기를 만든다.
#   server 모드(옛 동기화 프로그램)는 세션이 없고 --open 도 모르므로 만들지 않는다(주소를 그대로 연다).
$PC모드 = [bool]$원본모드
try { if ((Get-Content $설정 -Raw -Encoding UTF8 | ConvertFrom-Json).mode -eq "pc") { $PC모드 = $true } } catch { }
$화면바로가기 = Join-Path ([Environment]::GetFolderPath("Desktop")) "오늘의연결 화면 열기.lnk"
if ($PC모드) {
  try {
    $ws2 = New-Object -ComObject WScript.Shell
    $s2 = $ws2.CreateShortcut($화면바로가기)
    $s2.TargetPath = $exe
    $s2.Arguments = "--open"
    $s2.WorkingDirectory = $설치폴더
    $s2.WindowStyle = 7   # 최소화 — 이미 켜져 있으면 화면만 열고 바로 닫힌다
    $s2.Description = "오늘의연결 PC 원본 화면 열기(이 Windows 계정에서만 열립니다)"
    $s2.Save()
    성공 "바탕화면에 '오늘의연결 화면 열기' 바로가기를 만들었습니다 — 화면은 이 바로가기로 여십시오"
  } catch { 경고 "바탕화면 바로가기를 만들지 못했습니다($($_.Exception.Message)). 화면은 `"$exe`" --open 으로 여십시오." }
}

# ── 6. 마무리 안내 ─────────────────────────────────────────────────────────
알림 ""
알림 "─────────────────────────────────────────────"
알림 " 설치가 끝났습니다."
알림 ""
알림 " 상주 등록 : $등록방식"
if ($PC모드) { 알림 " 담당자 화면 : 바탕화면의 '오늘의연결 화면 열기' (주소를 직접 열면 열리지 않습니다 — 이 Windows 계정 전용)" }
else { 알림 " 담당자 화면 : http://localhost:8788" }
알림 ""
if (-not $원본모드) {
  알림 " ▶ 다음 두 가지를 하셔야 실제로 돕니다"
  알림 "   1) PC 프로그램 화면의 [기관 연결 · 자료 폴더]를 여십시오"
  알림 "      기관 주소 · 동기화 키 · 자료 폴더를 지정하십시오"
  알림 "      (동기화키는 오늘의연결 관리 화면에서 발급받습니다)"
  알림 "   2) $명부 를 엑셀로 열어 회원번호·이름·전화번호를 채우십시오"
  알림 "      ★ 저장할 때 반드시 'CSV UTF-8' 형식을 고르십시오"
  알림 ""
}
알림 " 프로그램은 창 없이 뒤에서 돕니다(로그: $로그 — 5MB 넘으면 .1 로 돌려 최대 약 10MB)."
$끄기자리 = if ($PC모드) { "(바탕화면 '오늘의연결 화면 열기' 로 연 화면)" } else { "(http://localhost:8788)" }
알림 " 끄려면 PC 프로그램 화면${끄기자리}의 [프로그램 끄기] 를 누르십시오 — 백업을 마치고 닫힙니다."
알림 "   ※ 작업 관리자로 강제로 끄면 '오류로 꺼짐' 으로 보고 5분 뒤 저절로 다시 켜집니다. 다시 켜려면 PC 에 다시 로그인하십시오."
if ($수동시작안내) {
  알림 ""
  경고 "★ 이 PC 는 숨김 시작이 막혀 있어 로그인 때 검은 창이 뜹니다 — 그 창을 닫으면 프로그램이 꺼집니다."
  경고 "  창을 닫았거나 켜지지 않았으면 탐색기에서 다음 파일을 두 번 눌러 직접 켜십시오: $exe"
  경고 "  (전산 담당에게 Windows Script Host 또는 PowerShell 허용을 요청하면 창 없이 돌게 할 수 있습니다)"
}
알림 ""
알림 " ※ 방화벽 : 이 프로그램의 화면은 이 PC 안(127.0.0.1)에서만 열립니다."
알림 "    Windows 방화벽 허용 창이 뜨면 [취소] 를 눌러도 그대로 동작합니다."
알림 "    바깥에서 접속할 일이 없으므로 허용하지 않는 편이 안전합니다."
알림 "─────────────────────────────────────────────"
알림 ""

$포트 = 8788
try { $cc = Get-Content $설정 -Raw -Encoding UTF8 | ConvertFrom-Json; if ($cc.port) { $포트 = $cc.port } elseif ($cc.화면 -and $cc.화면.포트) { $포트 = $cc.화면.포트 } } catch { }
if ($원본모드) {
  알림 ""
  알림 " ▶ PC 원본 모드 — 다음 순서로 초기 이행을 하십시오 (자세한 것은 프로그램 화면에도 나옵니다)"
  알림 "   1) 기관 웹 관리 화면 › 보안 책갈피 › [동기화 키] 칸 › [원본 PC로 전환 시작] → 8자리 승인 코드"
  알림 "   2) 바탕화면 '오늘의연결 화면 열기' 로 연 화면의 [프로그램 끄기] 로 프로그램을 끄고(작업 관리자로 끄지 말 것 — 5분 뒤 다시 켜짐), PowerShell 에서 미리 보기(아무것도 바꾸지 않음):"
  알림 "      & `"$exe`" --migrate --config `"$설정`" --legacy-config `"$설정`" --from-server --approval-code <승인코드>"
  알림 "   3) 이상이 없으면 같은 명령 끝에 --commit 을 붙여 실행"
  알림 "   4) 같은 창에서 schtasks /run /tn `"$작업이름`" 로 다시 켜고(또는 PC 다시 로그인) 바탕화면 '오늘의연결 화면 열기' 로 상태를 확인"
  알림 ""
}
$답 = Read-Host "지금 바로 켜 볼까요? (Y/N)"
if ($답 -match '^[Yy]') {
  Start-Process -FilePath $시작실행 -ArgumentList $시작인자 -WorkingDirectory $설치폴더   # 자동 시작과 같은 숨김 실행(G5·D2 — WSH 가 막힌 PC 는 PowerShell)
  if ($PC모드) {
    # ★ 2026-11-25 — 주소를 직접 열면 세션이 없어 401. 프로그램이 포트를 열 때까지(열쇠 파일은 그 전에 쓴다) 최대 30초 기다린 뒤
    #   설치된 실행 파일 --open 으로 연다(이미 켜져 있으므로 화면만 열고 끝난다 — 두 번째 프로그램이 뜨지 않게 먼저 기다린다).
    $뜸 = $false
    for ($i = 0; $i -lt 30 -and -not $뜸; $i++) {
      Start-Sleep -Seconds 1
      try { $tc = New-Object Net.Sockets.TcpClient; $tc.Connect("127.0.0.1", [int]$포트); $tc.Close(); $뜸 = $true } catch { }
    }
    if ($뜸) { Start-Process -FilePath $exe -ArgumentList "--open" -WorkingDirectory $설치폴더 }
    else { 경고 "프로그램이 아직 응답하지 않습니다. 잠시 뒤 바탕화면의 '오늘의연결 화면 열기' 를 누르십시오." }
  } else {
    Start-Sleep -Seconds 3
    Start-Process "http://localhost:$포트"
  }
  if ($원본모드) { 알림 "켰습니다. 초기 이행 전이면 화면에 이행 안내가 나옵니다." } else { 알림 "켰습니다. 화면에서 기관 연결을 완료하면 자동으로 동기화합니다." }
}
