@echo off
chcp 65001 >nul
title Triune Tool 安裝
cd /d "%~dp0"
rem 從網路下載的檔案，Windows 會標記「來自網路」；先解除，之後雙擊控制台就不會再跳安全警告。
set "TRI_DIR=%~dp0"
powershell -NoProfile -Command "Get-ChildItem -LiteralPath $env:TRI_DIR -Recurse -File | Unblock-File" >nul 2>nul
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node >nul 2>nul && goto :check

echo.
echo 這台電腦還沒有 Node.js（控制台需要它，免費）。
where winget >nul 2>nul || goto :manual
choice /C YN /M "要現在自動安裝 Node.js 嗎"
if errorlevel 2 goto :manual
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
where node >nul 2>nul && goto :check

:manual
echo.
echo 請在打開的網頁下載 Node.js 的 LTS 版安裝，裝好後再雙擊一次「安裝.cmd」。
start "" "https://nodejs.org/"
pause
exit /b 1

:check
node hub\tools\setup.mjs
if errorlevel 1 goto :end
choice /C YN /M "要現在打開控制台嗎"
if errorlevel 2 goto :end
start "" "%~dp0Triune Tool.cmd"
exit /b 0

:end
pause
