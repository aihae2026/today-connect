#requires -version 5.1
# ★ UTF-8 "BOM 포함"으로 저장해야 한다(한국어 Windows PowerShell 5.1 이 CP949 로 읽지 않도록). 빌드가 검사한다.
# 오늘의연결 로컬 DB(TodaysConnection Local) 제거 — install.bat 으로 설치한 것만 대상.
#
# 지우는 것 : 바탕화면·시작프로그램의 "TodaysConnection Local" 바로가기(대상이 우리 실행 파일일 때만),
#             설치 폴더 안의 프로그램 파일(실행 파일·화면 파일·이 제거 도구·설정 도우미) — 이름으로 골라 지운다.
# 지우지 않는 것 : 운영 DB·백업 폴더·설정 파일(사용자 홈의 .todaysconnection-local\settings.json — 기기 암호화키·백업 복구키),
#             설치 폴더 안에 사람이 둔 그 밖의 파일·폴더. 폴더를 통째로(재귀) 지우지 않으며, 비었을 때만 폴더를 지운다.
$ErrorActionPreference = 'Stop'
$exeName = 'todaysconnection-local.exe'
$linkName = 'TodaysConnection Local.lnk'
$folderName = 'TodaysConnection-Local'
# 설치 폴더에 install.ps1 이 넣는 파일(이름 그대로). 화면 폴더는 아래에서 확장자로 골라 지운다.
$programFiles = @($exeName, 'uninstall.ps1', 'uninstall.bat', '설정-터미널.ps1')
$webExtensions = @('.html', '.mjs', '.js', '.css', '.svg', '.txt', '.json', '.png', '.ico', '.webmanifest')
$exitCode = 0

function Say([string]$text, [string]$color = '') { if ($color) { Write-Host $text -ForegroundColor $color } else { Write-Host $text } }
function SameFile([string]$a, [string]$b) {
  try { return ([IO.Path]::GetFullPath($a) -ieq [IO.Path]::GetFullPath($b)) } catch { return $false }
}

try {
  Say '=== 오늘의연결 로컬 DB (TodaysConnection Local) 제거 ===' 'Cyan'
  Say ''
  # 1. 설치 위치 찾기: 바로가기의 대상 → 이 스크립트가 설치 폴더 안에 있을 때의 그 폴더. 이름이 TodaysConnection-Local 인 폴더만 인정한다
  #    (압축을 푼 폴더에서 실행해도 그 폴더의 파일은 건드리지 않는다).
  $shell = New-Object -ComObject WScript.Shell
  $links = @()
  foreach ($dir in @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Startup'))) {
    if (-not $dir) { continue }
    $lnk = Join-Path $dir $linkName
    if (-not (Test-Path -LiteralPath $lnk -PathType Leaf)) { continue }
    $target = ''
    try { $target = [string]$shell.CreateShortcut($lnk).TargetPath } catch {}
    if ($target -and ([IO.Path]::GetFileName($target) -ieq $exeName)) { $links += [pscustomobject]@{ Link = $lnk; Target = $target } }
  }
  $folders = @()
  foreach ($candidate in @($links | ForEach-Object { Split-Path -Parent $_.Target }) + @($PSScriptRoot)) {
    if (-not $candidate) { continue }
    if ((Split-Path -Leaf $candidate) -ne $folderName) { continue }
    if (-not (Test-Path -LiteralPath $candidate -PathType Container)) { continue }
    if (@($folders | Where-Object { SameFile $_ $candidate }).Count -eq 0) { $folders += $candidate }
  }
  if ($links.Count -eq 0 -and $folders.Count -eq 0) {
    Say '설치된 TodaysConnection Local 을 찾지 못했습니다(바로가기·설치 폴더 없음). 지울 것이 없습니다.' 'Yellow'
    Say '휴대용(실행-휴대용.bat)으로만 썼다면 압축을 푼 폴더를 직접 지우면 됩니다. DB·백업·설정 파일은 그 폴더 밖에 있습니다.'
    return
  }
  Say '지울 것:'
  foreach ($l in $links) { Say "  바로가기 : $($l.Link)" }
  foreach ($f in $folders) { Say "  프로그램 파일 : $f (실행 파일·화면 파일·제거 도구만)" }
  Say ''
  Say '지우지 않는 것: 운영 DB·백업 폴더·설정 파일(.todaysconnection-local\settings.json — 기기 암호화키·백업 복구키)' 'Green'
  $answer = Read-Host '제거할까요? (Y/N)'
  if ($answer -notmatch '^[Yy]') { Say '취소했습니다. 아무것도 지우지 않았습니다.'; return }

  # 2. 이 설치 폴더의 실행 파일이 돌고 있으면 끈다(다른 위치·다른 사용자의 프로세스는 건드리지 않는다).
  foreach ($f in $folders) {
    $exe = Join-Path $f $exeName
    $running = @(Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($exeName)) -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -and (SameFile $_.Path $exe) } catch { $false } })
    foreach ($p in $running) {
      Say "실행 중인 프로그램을 끕니다 (PID $($p.Id))"
      try { Stop-Process -Id $p.Id -Force -ErrorAction Stop } catch {}
      try { [void]$p.WaitForExit(10000) } catch {}
    }
  }
  # 3. 바로가기
  foreach ($l in $links) {
    try { Remove-Item -LiteralPath $l.Link -Force -ErrorAction Stop; Say "  [O] 바로가기를 지웠습니다: $($l.Link)" 'Green' }
    catch { Say "  [!] 바로가기를 지우지 못했습니다: $($l.Link)" 'Yellow'; $exitCode = 1 }
  }
  # 4. 프로그램 파일 — 이름으로 고른 것만. 실행 파일은 종료 직후 잠깐 잠겨 있을 수 있어 몇 번 다시 시도한다.
  foreach ($f in $folders) {
    $targets = @($programFiles | ForEach-Object { Join-Path $f $_ })
    $web = Join-Path $f 'web-local-first'
    if (Test-Path -LiteralPath $web -PathType Container) {
      $targets += @(Get-ChildItem -LiteralPath $web -File -Force | Where-Object { $webExtensions -contains $_.Extension.ToLower() } | ForEach-Object { $_.FullName })
    }
    foreach ($t in $targets) {
      if (-not (Test-Path -LiteralPath $t -PathType Leaf)) { continue }
      $removed = $false
      for ($try = 1; $try -le 5 -and -not $removed; $try++) {
        try { Remove-Item -LiteralPath $t -Force -ErrorAction Stop; $removed = $true } catch { if ($try -lt 5) { Start-Sleep -Seconds 1 } }
      }
      if (-not $removed) { Say "  [!] 지우지 못했습니다(사용 중이거나 권한 없음): $t" 'Yellow'; $exitCode = 1 }
    }
    foreach ($dir in @($web, $f)) {
      if ((Test-Path -LiteralPath $dir -PathType Container) -and -not (Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) {
        try { Remove-Item -LiteralPath $dir -Force -ErrorAction Stop } catch {}
      }
    }
    if (Test-Path -LiteralPath $f) {
      Say "  [O] 프로그램 파일을 지웠습니다. 폴더에 다른 파일이 남아 있어 폴더는 그대로 둡니다: $f" 'Green'
      foreach ($left in @(Get-ChildItem -LiteralPath $f -Force -ErrorAction SilentlyContinue | Select-Object -First 10)) { Say "      남김: $($left.Name)" }
    } else { Say "  [O] 프로그램 폴더를 지웠습니다: $f" 'Green' }
  }

  # 5. 남겨 둔 자료 위치 안내(읽기만 — 아무것도 바꾸지 않는다)
  $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
  $settings = Join-Path (Join-Path $userHome '.todaysconnection-local') 'settings.json'
  Say ''
  Say '남겨 둔 자료(지우지 않았습니다):' 'Cyan'
  if (Test-Path -LiteralPath $settings -PathType Leaf) {
    Say "  설정 파일 : $settings  (기기 암호화키·백업 복구키 — 백업을 열려면 필요합니다)"
    try {
      $s = [IO.File]::ReadAllText($settings) | ConvertFrom-Json
      if ($s.databasePath) { Say "  운영 DB   : $($s.databasePath)" }
      if ($s.backupDirectory) { Say "  백업 폴더 : $($s.backupDirectory)" }
    } catch { Say '  (설정 파일을 읽지 못해 DB·백업 위치를 표시하지 못했습니다. 메모장으로 열어 확인하십시오.)' }
  } else { Say '  설정 파일이 없습니다(처음 설정 전에 제거한 경우).' }
  Say '  이 자료는 기관 규정에 따라 보관하거나 직접 지우십시오. 다시 설치하면 같은 설정·DB 를 그대로 씁니다.'
} catch {
  Say "제거 중 오류: $($_.Exception.Message)" 'Red'
  $exitCode = 1
} finally {
  # "PowerShell에서 실행"·uninstall.bat 창이 결과와 함께 바로 닫히지 않도록 항상 기다린다.
  try { Read-Host 'Enter를 누르면 창을 닫습니다' | Out-Null } catch {}
}
exit $exitCode
