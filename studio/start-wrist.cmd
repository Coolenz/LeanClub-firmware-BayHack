@echo off
cd /d "%~dp0"
node tools\showcase.js --ensure
node -e "fetch('http://127.0.0.1:8767/history').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
if not errorlevel 1 (
  start "" http://127.0.0.1:8767/
  exit /b
)
node tools\wrist.js --open
if errorlevel 1 pause
