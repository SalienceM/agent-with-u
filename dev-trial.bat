@echo off
setlocal
chcp 65001 >nul
title AgentWithU - Isolated Test
echo 此脚本使用独立的测试会话。要保留当前会话，请在 AWU 内选择「更多功能」→「试用开发版」。
pushd "%~dp0" || exit /b 1
set "PYTHON=python.exe"
if exist ".venv\Scripts\python.exe" set "PYTHON=.venv\Scripts\python.exe"
"%PYTHON%" -I -u -X utf8 "scripts\desktop_trial.py"
set "RESULT=%ERRORLEVEL%"
popd
if not "%RESULT%"=="0" pause
exit /b %RESULT%
