@echo off
cd /d "%~dp0"
echo.
echo  Starting Truth or Dare 2.0...
echo.
set "NODE=node"
if exist "%~dp0node.exe" set "NODE=%~dp0node.exe"
if not exist "%~dp0node_modules\express" echo  Dependencies missing - installing, first run only...
if not exist "%~dp0node_modules\express" npm install
"%NODE%" update.js
"%NODE%" server.js
echo.
echo  The server stopped. Read the message above, then close this window.
pause
