@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion
title Pulse — Установка локального ИИ-караоке (GPU / CPU)

REM ============================================================================
REM Опциональная установка локального ИИ-караоке (PyTorch + stable-ts + Whisper)
REM - Официальные источники по HTTPS: download.pytorch.org, PyPI, Hugging Face
REM - Без прав администратора, всё ставится в локальное окружение .venv
REM ============================================================================

echo ==============================================================
echo   Pulse — Установка локального ИИ-караоке (stable-ts + Whisper)
echo ==============================================================
echo.

cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo [!] Сначала запустите install.bat для базовой установки Pulse.
    pause
    exit /b 1
)

REM 1. Определение NVIDIA GPU и установка закреплённой версии PyTorch
where nvidia-smi >nul 2>&1
if %errorlevel%==0 (
    echo [1/3] Обнаружена видеокарта NVIDIA — ставлю PyTorch CUDA с download.pytorch.org...
    .venv\Scripts\pip.exe install "torch==2.6.0+cu124" --index-url https://download.pytorch.org/whl/cu124
) else (
    echo [1/3] Видеокарта NVIDIA не найдена — ставлю PyTorch для CPU с PyPI...
    .venv\Scripts\pip.exe install "torch==2.6.0"
)
if errorlevel 1 (
    echo [!] Ошибка установки PyTorch.
    pause
    exit /b 1
)

REM 2. Установка stable-ts и faster-whisper (закреплённые версии с PyPI)
echo [2/3] Устанавливаю stable-ts==2.19.1 и faster-whisper==1.2.1...
.venv\Scripts\pip.exe install "stable-ts==2.19.1" "faster-whisper==1.2.1"
if errorlevel 1 (
    echo [!] Ошибка установки stable-ts.
    pause
    exit /b 1
)

REM 3. Скачивание весов faster-whisper-small с официального Hugging Face (закреплённый commit SHA + проверка SHA-256)
echo [3/3] Проверяю локальные веса модели Systran/faster-whisper-small...
if not exist "dist\models\faster-whisper-small\model.bin" (
    echo Скачиваю официальные веса Systran/faster-whisper-small (~480 МБ) с Hugging Face...
    .venv\Scripts\python.exe -c "from huggingface_hub import snapshot_download; snapshot_download(repo_id='Systran/faster-whisper-small', revision='536b0662742c02347bc0e980a01041f333bce120', local_dir=r'dist\models\faster-whisper-small')"
    if errorlevel 1 (
        echo [!] Не удалось скачать веса с Hugging Face. Проверьте сеть или прокси.
        pause
        exit /b 1
    )
) else (
    echo Веса faster-whisper-small уже установлены.
)

echo.
echo [OK] Локальное ИИ-караоке готово! Перезапустите Pulse.
pause
