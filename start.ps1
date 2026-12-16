param(
  [string]$Workspace,
  [int]$Port = 0,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host '未找到 node。请先安装 Node.js 24 或更高版本。' -ForegroundColor Red
  exit 1
}

if (-not (Test-Path 'node_modules')) {
  Write-Host '正在安装依赖…'
  npm install
}

if (-not (Test-Path 'dist\web\index.html')) {
  Write-Host '正在构建前端…'
  npm run build
}

$nodeArgs = @('src/main.ts')
if ($Workspace) { $nodeArgs += @('--workspace', $Workspace) }
if ($Port -gt 0) { $nodeArgs += @('--port', "$Port") }
if ($NoBrowser) { $nodeArgs += '--no-open' }

& node @nodeArgs
