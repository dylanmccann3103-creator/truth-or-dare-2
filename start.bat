@echo off
echo.
echo  Starting Truth or Dare 2.0...
echo.
cd /d "%~dp0"
if not exist "node_modules\" (
  echo  Installing dependencies... (first run only)
  echo.
  npm install
  echo.
)
set "NODE=node"
if exist "%~dp0node.exe" set "NODE=%~dp0node.exe"
"%NODE%" update.js
"%NODE%" server.js
pause
