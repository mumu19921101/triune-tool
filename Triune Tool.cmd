@echo off
chcp 65001 >nul
title Triune Tool（保持開著）
set "PATH=%PATH%;%ProgramFiles%\nodejs"
cd /d "%~dp0hub"
node console\server.mjs --open
pause
