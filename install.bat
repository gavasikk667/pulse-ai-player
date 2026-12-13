@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title Pulse — Установка и запуск

REM ============================================================================
REM Pulse AI Player — установщик полной версии для Windows (Pulse-Windows.zip)
REM - Работает без прав администратора
REM - Не изменяет системные настройки и Windows Defender
REM - Все зависимости закреплены и ставятся по HTTPS в локальную папку .venv
REM ============================================================================

echo ============================================
echo   Pulse AI Player — Установка для Windows
echo ============================================
echo.

cd /d "%~dp0"

REM 1. Поиск и проверка версии Python (требуется Python 3.11+)
set "PY_CMD="
where py >nul 2>&1
if %errorlevel%==0 (
    py -3.12 -c "import sys; exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>&1
    if !errorlevel!==0 set "PY_CMD=py -3.12"
    if not defined PY_CMD (
        py -3 -c "import sys; exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>&1
        if !errorlevel!==0 set "PY_CMD=py -3"
    )
)
if not defined PY_CMD (
    where python >nul 2>&1
    if !errorlevel!==0 (
        python -c "import sys; exit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>&1
        if !errorlevel!==0 set "PY_CMD=python"
    )
)

if not defined PY_CMD (
    echo [!] Для установки полной версии Pulse требуется Python 3.11 или выше.
    echo.
    echo Скачайте официальный Python с сайта:
    echo   https://www.python.org/downloads/
    echo.
    echo При установке обязательно поставьте галочку "Add python.exe to PATH",
    echo затем снова запустите install.bat.
    echo.
    echo (Если не хотите устанавливать Python, используйте портативный PulseAIPlayer.exe
    echo  со страницы релизов: https://github.com/gavasikk667/pulse-ai-player/releases/latest)
    echo.
    pause
    exit /b 1
)

REM 2. Проверка FFmpeg (нужен для офлайн-кэша и аудио-фильтров)
where ffmpeg >nul 2>&1
if %errorlevel% neq 0 (
    echo [i] FFmpeg не найден в PATH. Пытаюсь установить официальный Gyan.FFmpeg через winget...
    where winget >nul 2>&1
    if !errorlevel!==0 (
        winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
    ) else (
        echo [i] Установите FFmpeg вручную с https://www.gyan.dev/ffmpeg/builds/ для офлайн-кэша.
    )
)

REM 3. Создание изолированного виртуального окружения в папке приложения
if not exist ".venv\Scripts\python.exe" (
    echo [1/3] Создаю виртуальное окружение .venv...
    %PY_CMD% -m venv .venv
    if errorlevel 1 (
        echo [!] Не удалось создать .venv. Проверьте установку Python 3.11+.
        pause
        exit /b 1
    )
)

REM 4. Установка закреплённых зависимостей с официального PyPI по HTTPS
echo [2/3] Устанавливаю зависимости из requirements.txt...
.venv\Scripts\python.exe -m pip install --upgrade pip >nul 2>&1
.venv\Scripts\pip.exe install -r requirements.txt
if errorlevel 1 (
    echo [!] Ошибка при установке зависимостей. Проверьте подключение к интернету.
    pause
    exit /b 1
)

REM 5. Создание ярлыка на Рабочем столе текущего пользователя
echo [3/3] Создаю ярлык Pulse на Рабочем столе...
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $s = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\Pulse.lnk'); $s.TargetPath = 'wscript.exe'; $s.Arguments = '\"' + (Get-Location).Path + '\PulseAIPlayer.vbs\"'; $s.WorkingDirectory = (Get-Location).Path; $s.IconLocation = (Get-Location).Path + '\pulse.ico,0'; $s.Save()"

echo.
echo [OK] Базовая установка завершена!
echo [i] Для локального ИИ-караоке на GPU (опционально) запустите install_gpu_karaoke.bat.
echo Запускаю Pulse...
start "" wscript.exe "%~dp0PulseAIPlayer.vbs"
exit /b 0
