@echo off
title WidgetFM — Discord Stats Widget (TypeScript)
color 0A
cd /d "%~dp0"

echo ============================================
echo    WidgetFM — Discord Stats Widget
echo ============================================
echo.

:: Check if Node.js is available
node --version >nul 2>&1
if %errorlevel% neq 0 (
    echo [ERROR] Node.js not found!
    echo Make sure Node.js 22+ is installed and added to PATH.
    echo Download: https://nodejs.org/
    echo.
    pause
    exit /b 1
)

:: Install dependencies if missing
if not exist "node_modules" (
    echo Installing dependencies...
    call npm install
    if %errorlevel% neq 0 (
        echo [ERROR] npm install failed!
        pause
        exit /b 1
    )
)

:: Build TypeScript if dist/index.js is missing
if not exist "dist\index.js" (
    echo Building TypeScript...
    call npm run build
    if %errorlevel% neq 0 (
        echo [ERROR] Build failed!
        pause
        exit /b 1
    )
)

:: Run the worker
echo Starting WidgetFM (node dist/index.js)...
echo Press Ctrl+C to stop the script.
echo.
call npm start

echo.
echo ============================================
echo    Script stopped.
echo ============================================
pause
