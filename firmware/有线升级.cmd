@echo off
setlocal
chcp 65001 >nul
set "PY=python"
if not defined IDF_TOOLS_PATH set "IDF_TOOLS_PATH=%USERPROFILE%\.espressif"
for /d %%D in ("%IDF_TOOLS_PATH%\python_env\idf5.5_py*_env") do if exist "%%~fD\Scripts\python.exe" set "PY=%%~fD\Scripts\python.exe"
if defined IDF_PYTHON_ENV_PATH if exist "%IDF_PYTHON_ENV_PATH%\Scripts\python.exe" set "PY=%IDF_PYTHON_ENV_PATH%\Scripts\python.exe"
"%PY%" -B -X utf8 "%~dp0tools\device.py" usb-ota %*
set "RC=%ERRORLEVEL%"
pause
exit /b %RC%
