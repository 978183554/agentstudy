@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24+ is required. Please install Node.js first.
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm install
  if errorlevel 1 exit /b 1
)

if not exist "dist\web\index.html" (
  echo Building frontend...
  call npm run build
  if errorlevel 1 exit /b 1
)

if "%~1"=="" (
  echo Starting agent in %CD% ...
  echo Tip: pass a workspace path as the first argument to use another repo:
  echo   start.cmd D:\path\to\your\repo
  node src/main.ts
) else (
  echo Starting agent in %~1 ...
  node src/main.ts --workspace "%~1" %2 %3 %4 %5 %6 %7 %8 %9
)
