@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title LyricOS - 网易云盘歌词工作台
cd /d "%~dp0"

set "PY_CMD="

:: 1. Prefer Windows Python Launcher (py -3)
where py >nul 2>&1
if %errorlevel%==0 (
    py -3 -c "import sys" >nul 2>&1
    if !errorlevel!==0 set "PY_CMD=py -3"
)

:: 2. Try python on PATH (verify it is real Python, not Microsoft Store stub)
if not defined PY_CMD (
    for /f "delims=" %%P in ('where python 2^>nul') do (
        if not defined PY_CMD (
            "%%P" -c "import sys; assert sys.version_info >= (3, 9)" >nul 2>&1
            if !errorlevel!==0 set "PY_CMD="%%P""
        )
    )
)

:: 3. Fallback to common Blender bundled Python paths
if not defined PY_CMD (
    for %%B in (
        "D:\Blender Foundation\blender-5.3.1-windows-x64\5.3\python\bin\python.exe"
        "D:\Blender Foundation\blender-5.0.0-windows-x64\5.0\python\bin\python.exe"
        "D:\Blender Foundation\blender-4.2.4-windows-x64\4.2\python\bin\python.exe"
    ) do (
        if not defined PY_CMD if exist %%~B set "PY_CMD=%%~B"
    )
)

if not defined PY_CMD (
    echo [错误] 未检测到 Python 3.9+ 运行环境。
    echo 请前往 https://www.python.org/downloads/ 下载安装 Python（安装时勾选 Add python.exe to PATH）后重试。
    pause
    exit /b 1
)

:: Ensure requests dependency is installed
%PY_CMD% -c "import requests" >nul 2>&1
if errorlevel 1 (
    echo 首次运行，正在自动安装依赖 requests ...
    %PY_CMD% -m pip install -r "%~dp0requirements.txt"
    if errorlevel 1 (
        echo [错误] 自动安装 requests 失败，请手动执行: pip install requests
        pause
        exit /b 1
    )
)

echo 正在启动 LyricOS 本地浏览器工作台...
%PY_CMD% -u "%~dp0app.py"
pause
