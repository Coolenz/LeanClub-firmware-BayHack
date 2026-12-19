@echo off
setlocal
node "%~dp0tools\lab_server.js" %*
if errorlevel 1 pause
