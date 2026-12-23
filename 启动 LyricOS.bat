@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title LyricOS
cd /d "%~dp0"

set "PY_EXE="
set "PY_ARGS="

rem 0. Prefer bundled portable Python runtime (zero-install portable edition)
if exist "%~dp0runtime\python.exe" (
    set "PY_EXE=%~dp0runtime\python.exe"
    goto :found_py
)

rem 1. Prefer Windows Python Launcher (py -3)
where py >nul 2>&1
if %errorlevel%==0 (
    py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
    if !errorlevel!==0 (
        set "PY_EXE=py"
        set "PY_ARGS=-3"
    )
)
if defined PY_EXE goto :found_py

rem 2. Try python.exe on PATH (skip Microsoft Store stub)
for /f "delims=" %%P in ('where python 2^>nul') do (
    if not defined PY_EXE (
        "%%P" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
        if !errorlevel!==0 set "PY_EXE=%%P"
    )
)
if defined PY_EXE goto :found_py

rem 3. Try common Python installation directories
for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*" "C:\Python3*" "C:\Program Files\Python3*" "D:\Python3*") do (
    if not defined PY_EXE if exist "%%~D\python.exe" (
        "%%~D\python.exe" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
        if !errorlevel!==0 set "PY_EXE=%%~D\python.exe"
    )
)
if defined PY_EXE goto :found_py

rem 4. Fallback to Blender bundled Python (any version on D: or C:)
for /d %%B in ("D:\Blender Foundation\blender-*" "C:\Program Files\Blender Foundation\blender-*") do (
    for /d %%V in ("%%~B\*") do (
        if exist "%%~V\python\bin\python.exe" (
            "%%~V\python\bin\python.exe" -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)" >nul 2>&1
            if !errorlevel!==0 set "PY_EXE=%%~V\python\bin\python.exe"
        )
    )
)
if defined PY_EXE goto :found_py

echo [错误] 未检测到 Python 3.9+ 运行环境。
echo 请前往 https://www.python.org/downloads/ 下载安装 Python（勾选 Add python.exe to PATH）后重试。
pause
exit /b 1

:found_py
echo 已检测到 Python: %PY_EXE% %PY_ARGS%

rem Ensure requests is installed
"%PY_EXE%" %PY_ARGS% -c "import requests" >nul 2>&1
if errorlevel 1 (
    echo 首次运行，正在自动安装依赖 requests ...
    "%PY_EXE%" %PY_ARGS% -m pip install -r "%~dp0requirements.txt"
    if errorlevel 1 (
        echo [错误] 自动安装 requests 失败，请手动执行: pip install requests
        pause
        exit /b 1
    )
)

echo 正在启动 LyricOS 本地浏览器工作台...
"%PY_EXE%" %PY_ARGS% -u "%~dp0app.py" %*
if errorlevel 1 (
    echo.
    echo [提示] LyricOS 异常退出，请查看上方报错信息。
    pause
)
