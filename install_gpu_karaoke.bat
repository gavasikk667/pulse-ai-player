@echo off
chcp 65001 >nul
title Pulse — Установка локального ИИ-караоке (GPU / CPU)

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

where nvidia-smi >nul 2>&1
if %errorlevel%==0 (
    echo [1/3] Обнаружена видеокарта NVIDIA — ставлю PyTorch с поддержкой CUDA...
    .venv\Scripts\pip.exe install torch --index-url https://download.pytorch.org/whl/cu124
) else (
    echo [1/3] Видеокарта NVIDIA не найдена — ставлю PyTorch для CPU...
    .venv\Scripts\pip.exe install torch
)

echo [2/3] Устанавливаю stable-ts (акустическое выравнивание вокала)...
.venv\Scripts\pip.exe install stable-ts

echo [3/3] Проверяю локальные веса модели faster-whisper-small...
if not exist "dist\models\faster-whisper-small\model.bin" (
    echo Скачиваю faster-whisper-small (~480 МБ)...
    .venv\Scripts\python.exe -c "import urllib.request, zipfile, pathlib; dst = pathlib.Path(r'dist\models'); dst.mkdir(parents=True, exist_ok=True); z = dst / 'small.zip'; urllib.request.urlretrieve('https://github.com/jianchang512/stt/releases/download/0.0/models--Systran--faster-whisper-small.zip', z); zipfile.ZipFile(z).extractall(dst); z.unlink(missing_ok=True); print('Веса скачаны!')"
) else (
    echo Веса faster-whisper-small уже установлены.
)

echo.
echo [OK] Локальное ИИ-караоке готово! Перезапустите Pulse.
pause
