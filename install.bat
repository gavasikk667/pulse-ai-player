@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title Pulse — Установка и запуск

REM ============================================================================
REM Pulse AI Player — установщик для Windows (работает без прав администратора)
REM - Не изменяет системные настройки и Windows Defender
REM - Все пакеты ставятся изолированно в локальную папку .venv
REM ============================================================================

echo ============================================
echo   Pulse AI Player — Установка для Windows
echo ============================================
echo.

cd /d "%~dp0"

REM 1. Проверка Python 3.11+
where py >nul 2>&1
if %errorlevel%==0 (
    set "PY_CMD=py -3.12"
    py -3.12 --version >nul 2>&1 || set "PY_CMD=py -3"
) else (
    where python >nul 2>&1
    if %errorlevel%==0 (
        set "PY_CMD=python"
    ) else (
        echo [!] Python 3.11+ не найден. Пытаюсь установить официальный Python через winget...
        winget install -e --id Python.Python.3.12 --scope user --accept-package-agreements --accept-source-agreements
        echo Пожалуйста, перезапустите install.bat после завершения установки Python.
        pause
        exit /b 1
    )
)

REM 2. Проверка FFmpeg (нужен для аудио-обработки и офлайн-кэша)
where ffmpeg >nul 2>&1
if %errorlevel% neq 0 (
    echo [i] FFmpeg не найден в PATH. Устанавливаю официальный Gyan.FFmpeg через winget...
    winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
)

REM 3. Создание изолированного виртуального окружения в папке пользователя
if not exist ".venv\Scripts\python.exe" (
    echo [1/3] Создаю виртуальное окружение .venv...
    %PY_CMD% -m venv .venv
    if errorlevel 1 (
        echo [!] Не удалось создать .venv. Проверьте установку Python.
        pause
        exit /b 1
    )
)

REM 4. Установка закреплённых зависимостей с официального PyPI по HTTPS
echo [2/3] Устанавливаю зависимости из requirements.txt...
.venv\Scripts\python.exe -m pip install --upgrade pip >nul 2>&1
.venv\Scripts\pip.exe install -r requirements.txt
if errorlevel 1 (
    echo [!] Ошибка при установке зависимостей.
    pause
    exit /b 1
)

REM 5. Создание ярлыка на Рабочем столе текущего пользователя
echo [3/3] Создаю ярлык Pulse на Рабочем столе...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\Pulse.lnk'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '\"' + (Get-Location).Path + '\PulseAIPlayer.vbs\"'; $s.WorkingDirectory = (Get-Location).Path; $s.IconLocation = (Get-Location).Path + '\pulse.ico,0'; $s.Save()"

echo.
echo [OK] Установка завершена! Запускаю Pulse...
start "" wscript.exe "%~dp0PulseAIPlayer.vbs"
exit /b 0
