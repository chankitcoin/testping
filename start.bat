@echo off
chcp 65001 >nul
title Ping Test Dashboard
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo ไม่พบ Node.js - ติดตั้งจาก https://nodejs.org ก่อน แล้วเปิด start.bat ใหม่
  pause
  exit /b 1
)

set OPEN_BROWSER=1
node server.js
if errorlevel 1 (
  echo.
  echo โปรแกรมหยุดทำงานเพราะเกิดข้อผิดพลาดด้านบน
  pause
) else (
  timeout /t 4 >nul
)
