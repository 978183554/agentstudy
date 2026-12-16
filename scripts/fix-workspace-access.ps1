# fix-workspace-access.ps1
# Make a workspace tree writable by a Low-integrity (sandboxed) shell.
#
# Two steps per object:
#   1. grant the current user an explicit FullControl ACE   (inherited-only
#      access is not enough for step 2)
#   2. set the Low mandatory integrity label                (a Low-integrity
#      writer may only write to objects carrying a Low label)
#
# Scope : ONLY the directory given by -Root and its subtree.
# Safety: step 1 adds one allow ACE for the current user; it removes nothing.
#         step 2 adds an integrity label. No ownership change, no deletion.
#         Both steps are idempotent.
# Undo  : icacls '<Root>' /remove:g "%USERDOMAIN%\%USERNAME%" /T /C /Q
#         icacls '<Root>' /setintegritylevel Medium /T /C /Q

param(
  [string]$Root = 'D:\code\agent'
)

$who = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $Root)) {
  Write-Output "RESULT FAIL missing-root $Root"
  exit 2
}
$Root = (Resolve-Path -LiteralPath $Root).Path
Write-Output "ROOT $Root"
Write-Output "USER $who"

function Get-Label([string]$Path) {
  $line = (icacls $Path 2>$null | Select-String 'Mandatory').Line
  if ($line) { return $line.Trim() } else { return $null }
}

$dirs = @(Get-ChildItem -LiteralPath $Root -Recurse -Directory -Force -ErrorAction SilentlyContinue |
          Select-Object -ExpandProperty FullName |
          Sort-Object -Property Length -Descending)
$dirs += $Root

$grantDir = 0
$labelDir = 0
$skipDir = 0
$failGrant = @()
$failLabel = @()

foreach ($d in $dirs) {
  if (-not (Get-Label $d)) {
    $null = icacls $d /grant "${who}:(OI)(CI)F" /C /Q 2>&1
    if ($LASTEXITCODE -eq 0) { $grantDir++ } else { $failGrant += $d; continue }
    $null = icacls $d /setintegritylevel '(OI)(CI)LOW' /C /Q 2>&1
    if ($LASTEXITCODE -eq 0) { $labelDir++ } else { $failLabel += $d }
  } else {
    $skipDir++
  }
}

$files = @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force -ErrorAction SilentlyContinue |
           Select-Object -ExpandProperty FullName)

$grantFile = 0
$labelFile = 0
$skipFile = 0

foreach ($f in $files) {
  if (-not (Get-Label $f)) {
    $null = icacls $f /grant "${who}:F" /C /Q 2>&1
    if ($LASTEXITCODE -ne 0) { $failGrant += $f; continue }
    $grantFile++
    $null = icacls $f /setintegritylevel LOW /C /Q 2>&1
    if ($LASTEXITCODE -eq 0) { $labelFile++ } else { $failLabel += $f }
  } else {
    $skipFile++
  }
}

$missing = @()
foreach ($d in $dirs) { if (-not (Get-Label $d)) { $missing += $d } }

Write-Output "DIR  grant=$grantDir label=$labelDir already-labelled=$skipDir failed=$($dirs.Count - $labelDir - $skipDir)"
Write-Output "FILE grant=$grantFile label=$labelFile already-labelled=$skipFile"
Write-Output "FAIL grant=$($failGrant.Count) label=$($failLabel.Count)"

if ($failGrant.Count -gt 0) {
  Write-Output 'FAILED-GRANT (first 10)'
  $failGrant | Select-Object -First 10 | ForEach-Object { Write-Output "  $_" }
}
if ($failLabel.Count -gt 0) {
  Write-Output 'FAILED-LABEL (first 10)'
  $failLabel | Select-Object -First 10 | ForEach-Object { Write-Output "  $_" }
}

Write-Output 'SAMPLE'
foreach ($d in @($Root, (Join-Path $Root 'src'), (Join-Path $Root 'src\session'), (Join-Path $Root 'scripts'), (Join-Path $Root 'web'), (Join-Path $Root 'dist'))) {
  $l = Get-Label $d
  if ($l) { Write-Output "  LOW   $d" } else { Write-Output "  NONE  $d" }
}

if ($missing.Count -eq 0 -and $failGrant.Count -eq 0 -and $failLabel.Count -eq 0) {
  Write-Output 'RESULT OK'
  exit 0
}
Write-Output "RESULT INCOMPLETE missing=$($missing.Count)"
exit 1
