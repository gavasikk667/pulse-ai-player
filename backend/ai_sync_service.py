from __future__ import annotations

import asyncio
import ctypes
import os
import re
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

import numpy as np
import requests
import yt_dlp

from backend import database as db
from backend.lyrics_service import clean_track_metadata, upload_to_community_hub_background
from backend.ytdlp_service import _find_ffmpeg_path, download_audio_chunked_sync

if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent.parent

MODELS_DIR = BASE_DIR / "models"
WHISPER_MODELS: dict[str, dict[str, Any]] = {
    "small": {
        "dir_name": "faster-whisper-small",
        "mirrors": [
            "https://modelscope.cn/models/Systran/faster-whisper-small/resolve/master",
            "https://huggingface.co/Systran/faster-whisper-small/resolve/536b0662742c02347bc0e980a01041f333bce120",
        ],
        "files": ["config.json", "tokenizer.json", "vocabulary.txt", "model.bin"],
    },
    "medium": {
        "dir_name": "faster-whisper-medium",
        "mirrors": [
            "https://modelscope.cn/models/Systran/faster-whisper-medium/resolve/master",
            "https://huggingface.co/Systran/faster-whisper-medium/resolve/08e178d48790749d25932bbc082711ddcfdfbc4f",
        ],
        "files": ["config.json", "tokenizer.json", "vocabulary.txt", "model.bin"],
    },
    "large-v3-turbo": {
        "dir_name": "faster-whisper-large-v3-turbo",
        "mirrors": [
            "https://huggingface.co/deepdml/faster-whisper-large-v3-turbo-ct2/resolve/4df90f7532117021c50b027b5f8c8f43898e7b11",
            "https://huggingface.co/deepdml/faster-whisper-large-v3-turbo-ct2/resolve/main",
        ],
        "files": ["config.json", "preprocessor_config.json", "tokenizer.json", "vocabulary.json", "model.bin"],
    },
}

_MODEL_LOCK = threading.Lock()
_STABLE_MODEL: Any = None
_LOADED_MODEL_KEY: str = ""
_WHISPER_DEVICE: str = "cpu"
_CUDA_DLL_HANDLES: list[Any] = []

_PROGRESS_LOCK = threading.Lock()
_PROGRESS: dict[str, Any] = {
    "active": False,
    "stage": "idle",
    "percent": 0,
    "downloaded_mb": 0.0,
    "total_mb": 0.0,
    "message": "",
}


class AISyncError(Exception):
    """Ошибка локальной ИИ-синхронизации текста."""


def _set_progress(
    *,
    active: bool = True,
    stage: str = "working",
    percent: float = 0.0,
    downloaded_mb: float = 0.0,
    total_mb: float = 0.0,
    message: str = "",
) -> None:
    with _PROGRESS_LOCK:
        _PROGRESS.update(
            {
                "active": active,
                "stage": stage,
                "percent": max(0, min(100, int(round(percent)))),
                "downloaded_mb": round(downloaded_mb, 1),
                "total_mb": round(total_mb, 1),
                "message": message,
            }
        )


def get_ai_sync_progress() -> dict[str, Any]:
    with _PROGRESS_LOCK:
        return dict(_PROGRESS)


def _register_cuda_dll_dirs() -> None:
    candidates: list[Path] = []
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        candidates.append(Path(local_app) / "Programs" / "Ollama" / "lib" / "ollama" / "cuda_v12")
        candidates.append(Path(local_app) / "Programs" / "Ollama" / "lib" / "ollama")
    cuda_root = Path(r"C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA")
    if cuda_root.exists():
        for v12 in sorted(cuda_root.glob("v12.*"), reverse=True):
            candidates.append(v12 / "bin")
    candidates.append(BASE_DIR)

    for folder in candidates:
        if folder.exists() and (folder / "cublas64_12.dll").exists():
            folder_str = str(folder)
            if folder_str not in os.environ.get("PATH", ""):
                os.environ["PATH"] = folder_str + os.pathsep + os.environ.get("PATH", "")
            if hasattr(os, "add_dll_directory"):
                try:
                    _CUDA_DLL_HANDLES.append(os.add_dll_directory(folder_str))
                except OSError:
                    pass


def _has_cuda_cublas() -> bool:
    _register_cuda_dll_dirs()
    try:
        ctypes.CDLL("cublas64_12.dll")
        return True
    except OSError:
        return False


def _resolve_target_model_key() -> str:
    raw = (db.get_settings().get("whisper_model") or "auto").strip().lower()
    if raw in WHISPER_MODELS:
        return raw
    # В режиме auto: на NVIDIA CUDA используем точную large-v3-turbo (809M), на CPU — лёгкую small
    return "large-v3-turbo" if _has_cuda_cublas() else "small"


def _find_model_dir(model_key: str) -> Path | None:
    spec = WHISPER_MODELS.get(model_key) or WHISPER_MODELS["small"]
    dir_name = spec["dir_name"]
    files = spec["files"]
    for candidate in (
        MODELS_DIR / dir_name,
        Path(r"C:\pulse-ai-player\dist\models") / dir_name,
        Path(r"C:\pulse-ai-player\models") / dir_name,
    ):
        if candidate.exists() and all((candidate / f).exists() for f in files):
            return candidate
    return None


def _ensure_model_downloaded(model_key: str, proxy: str = "") -> Path:
    existing = _find_model_dir(model_key)
    if existing is not None:
        return existing

    spec = WHISPER_MODELS.get(model_key) or WHISPER_MODELS["small"]
    target_dir = MODELS_DIR / spec["dir_name"]
    files = spec["files"]
    mirrors = spec["mirrors"]

    target_dir.mkdir(parents=True, exist_ok=True)
    missing = [f for f in files if not (target_dir / f).exists()]
    if not missing:
        return target_dir

    session = requests.Session()
    session.headers.update({"User-Agent": "PulseAIPlayer/2.0"})
    if proxy and proxy.strip():
        p = proxy.strip()
        session.proxies.update({"http": p, "https": p})

    for fname in missing:
        target = target_dir / fname
        tmp_target = target_dir / f"{fname}.part"
        last_exc: Exception | None = None
        downloaded_ok = False

        for base_url in mirrors:
            url = f"{base_url}/{fname}"
            host_label = "modelscope.cn" if "modelscope" in base_url else "huggingface.co"
            _set_progress(
                stage="download_model",
                percent=0,
                message=f"Скачивание Whisper {model_key} ({fname}) с {host_label}...",
            )
            try:
                with session.get(url, stream=True, timeout=(15, 60), allow_redirects=True) as resp:
                    resp.raise_for_status()
                    total_bytes = int(resp.headers.get("content-length") or 0)
                    total_mb = total_bytes / (1024 * 1024) if total_bytes > 0 else 0.0
                    downloaded = 0
                    with open(tmp_target, "wb") as fp:
                        for chunk in resp.iter_content(chunk_size=262144):
                            if not chunk:
                                continue
                            fp.write(chunk)
                            downloaded += len(chunk)
                            dl_mb = downloaded / (1024 * 1024)
                            pct = (downloaded / total_bytes * 100.0) if total_bytes > 0 else 0.0
                            msg = (
                                f"Скачивание Whisper {model_key} ({fname}): {dl_mb:.1f} / {total_mb:.1f} МБ ({pct:.0f}%)"
                                if total_mb > 1.0
                                else f"Скачивание Whisper {model_key} ({fname}): {dl_mb:.2f} МБ"
                            )
                            _set_progress(
                                stage="download_model",
                                percent=pct,
                                downloaded_mb=dl_mb,
                                total_mb=total_mb,
                                message=msg,
                            )
                tmp_target.replace(target)
                downloaded_ok = True
                break
            except Exception as exc:
                last_exc = exc
                if tmp_target.exists():
                    try:
                        tmp_target.unlink()
                    except OSError:
                        pass

        if not downloaded_ok:
            raise AISyncError(f"Ошибка скачивания модели Whisper {model_key} ({fname}): {last_exc}")

    return target_dir


def _get_stable_model(proxy: str = "") -> tuple[Any, str, str]:
    global _STABLE_MODEL, _WHISPER_DEVICE, _LOADED_MODEL_KEY
    target_key = _resolve_target_model_key()
    with _MODEL_LOCK:
        if _STABLE_MODEL is not None and _LOADED_MODEL_KEY == target_key:
            return _STABLE_MODEL, _WHISPER_DEVICE, _LOADED_MODEL_KEY

        try:
            import stable_whisper
        except ImportError as exc:
            raise AISyncError("Библиотека stable-ts не установлена.") from exc

        try:
            model_dir = _ensure_model_downloaded(target_key, proxy=proxy)
        except AISyncError:
            # Если large-v3-turbo не скачалась (например, нет доступа к HF), откатываемся на локальную small
            if target_key != "small" and _find_model_dir("small") is not None:
                target_key = "small"
                model_dir = _ensure_model_downloaded("small", proxy=proxy)
            else:
                raise

        _set_progress(stage="loading_model", percent=100, message=f"Загрузка Whisper {target_key} на GPU...")

        if _has_cuda_cublas():
            try:
                model = stable_whisper.load_faster_whisper(
                    str(model_dir),
                    device="cuda",
                    compute_type="float16",
                    local_files_only=True,
                )
                _STABLE_MODEL = model
                _WHISPER_DEVICE = "cuda"
                _LOADED_MODEL_KEY = target_key
                return _STABLE_MODEL, _WHISPER_DEVICE, _LOADED_MODEL_KEY
            except Exception:
                pass

        model = stable_whisper.load_faster_whisper(
            str(model_dir),
            device="cpu",
            compute_type="int8",
            local_files_only=True,
        )
        _STABLE_MODEL = model
        _WHISPER_DEVICE = "cpu"
        _LOADED_MODEL_KEY = target_key
        return _STABLE_MODEL, _WHISPER_DEVICE, _LOADED_MODEL_KEY


def _download_temp_audio(webpage_url: str, tmp_dir: Path, proxy: str = "") -> Path:
    def on_progress(downloaded: int, total: int) -> None:
        dl_mb = downloaded / (1024 * 1024)
        tot_mb = total / (1024 * 1024) if total > 0 else 0.0
        pct = (downloaded / total * 100.0) if total > 0 else 0.0
        msg = (
            f"Загрузка аудио трека: {dl_mb:.1f} / {tot_mb:.1f} МБ ({pct:.0f}%)"
            if tot_mb > 0
            else f"Загрузка аудио трека: {dl_mb:.1f} МБ"
        )
        _set_progress(
            stage="download_audio",
            percent=pct,
            downloaded_mb=dl_mb,
            total_mb=tot_mb,
            message=msg,
        )

    _set_progress(stage="download_audio", percent=0, message="Загрузка аудиодорожки трека...")
    try:
        return download_audio_chunked_sync(
            webpage_url=webpage_url,
            target_dir=tmp_dir,
            proxy=proxy,
            progress_cb=on_progress,
        )
    except Exception as exc:
        raise AISyncError(f"Не удалось загрузить аудио для анализа: {exc}") from exc


def _decode_audio_to_np(audio_path: Path, vocal_focus: bool = False) -> np.ndarray:
    ffmpeg_exe = _find_ffmpeg_path()
    if not ffmpeg_exe:
        raise AISyncError("FFmpeg не найден в системе для декодирования аудио.")

    cmd = [
        ffmpeg_exe,
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        str(audio_path),
    ]
    if vocal_focus:
        # Выделяем вокальный диапазон (110 Гц – 7.2 кГц), усиливаем присутствие голоса и выравниваем тихие куплеты
        cmd.extend(["-af", "highpass=f=110,lowpass=f=7200,equalizer=f=2800:t=q:w=1.2:g=4,dynaudnorm=f=150:g=15"])
    cmd.extend([
        "-f",
        "f32le",
        "-ac",
        "1",
        "-ar",
        "16000",
        "pipe:1",
    ])
    creationflags = 0x08000000 if sys.platform == "win32" else 0
    proc = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=creationflags,
        check=False,
    )
    if proc.returncode != 0 or not proc.stdout:
        err = proc.stderr.decode("utf-8", errors="ignore").strip()
        raise AISyncError(f"FFmpeg не смог декодировать аудио: {err}")

    # .copy() делает массив writable для PyTorch внутри stable-ts
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def _extract_genius_lines_with_singers(plain_lyrics: str) -> list[tuple[str, str]]:
    """Извлекает строки текста Genius и запоминает исполнителя из заголовков [Куплет 1: MORGENSHTERN]."""
    result: list[tuple[str, str]] = []
    current_singer = ""
    for raw in (plain_lyrics or "").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("[") and line.endswith("]"):
            inner = line[1:-1].strip()
            low = inner.lower()
            if low.startswith("текст песни") or low.startswith("lyrics"):
                continue
            if ":" in inner:
                singer = inner.split(":", 1)[1].strip()
                current_singer = singer
            else:
                current_singer = ""
            continue
        result.append((line, current_singer))
    return result


def _extract_clean_genius_lines(plain_lyrics: str) -> list[str]:
    return [text for text, _ in _extract_genius_lines_with_singers(plain_lyrics)]


def _detect_lyrics_language(plain_lyrics: str) -> str:
    if not plain_lyrics:
        return "ru"
    cyr = len(re.findall(r"[а-яА-ЯёЁ]", plain_lyrics))
    lat = len(re.findall(r"[a-zA-Z]", plain_lyrics))
    if cyr >= lat:
        return "ru"
    return "en"


def _map_aligned_segments_to_lines(
    genius_entries: list[tuple[str, str]],
    segments: list[Any],
    offset_sec: float = 0.0,
) -> list[dict[str, Any]]:
    """Преобразует сегменты stable-ts (original_split=True) в точные строки караоке с учётом смещения интро."""
    if not genius_entries or not segments:
        return []

    mapped: list[dict[str, Any]] = []
    prev_t = -1.0
    for idx, (line, singer) in enumerate(genius_entries):
        if idx < len(segments):
            t_start = float(getattr(segments[idx], "start", 0.0) or 0.0) + offset_sec
        else:
            t_start = prev_t + 1.5 if prev_t >= 0 else offset_sec

        safe_t = round(max(prev_t + 0.15, t_start), 2) if prev_t >= 0 else round(max(0.0, t_start), 2)
        entry: dict[str, Any] = {"time": safe_t, "text": line}
        if singer:
            entry["singer"] = singer
        mapped.append(entry)
        prev_t = safe_t

    return mapped


def _detect_vocal_start(model: Any, audio_np: np.ndarray, lang: str) -> float:
    """Определяет реальное начало вокала (пропуская длинные инструментальные интро > 10с, не теряя тихий/английский сэмпл)."""
    try:
        # language=None позволяет поймать и англоязычные сэмплы в начале русских треков, vad_threshold=0.22 ловит тихий вокал
        tr = model.transcribe(audio_np, language=None, vad=True, vad_threshold=0.22, verbose=False)
        segs = [s for s in (getattr(tr, "segments", None) or []) if (getattr(s, "text", "") or "").strip()]
        if not segs:
            return 0.0
        first_start = float(getattr(segs[0], "start", 0.0) or 0.0)
        if first_start >= 10.0:
            return max(0.0, min(40.0, round(first_start - 2.0, 2)))
    except Exception:
        pass
    return 0.0


def _proofread_whisper_lines_sync(
    lines: list[dict[str, Any]],
    artist: str,
    title: str,
) -> list[dict[str, Any]]:
    """Быстрая LLM-коррекция фонетических ошибок Whisper (с сохранением точного числа строк и таймкодов)."""
    if not lines or len(lines) > 120:
        return lines
    try:
        import json as _json
        import httpx

        settings = db.get_settings()
        provider = (settings.get("ai_provider") or "ollama").strip().lower()
        texts = [ln["text"] for ln in lines]
        sys_prompt = (
            "Ты корректор распознанного ИИ текста песни. "
            "Исправь ТОЛЬКО очевидные фонетические ошибки распознавания речи поверх музыки "
            "(например «сгляды» -> «взгляды», «без тыжие» -> «бесстыжие», «ветер в арчи» -> «ветер ворчит»). "
            "НЕ придумывай новые строки и НЕ меняй смысл. "
            'Верни ТОЛЬКО JSON вида {"lines": ["...", "..."]} ровно с тем же количеством строк.'
        )
        user_prompt = f"Трек: {artist} - {title}\nСтроки:\n{_json.dumps(texts, ensure_ascii=False)}"

        raw = ""
        if provider == "api" and (settings.get("api_key") or "").strip():
            base = (settings.get("api_base_url") or "https://api.groq.com/openai/v1").strip().rstrip("/")
            endpoint = base if base.endswith("/chat/completions") else f"{base}/chat/completions"
            model = (settings.get("api_model") or "llama-3.3-70b-versatile").strip()
            r = httpx.post(
                endpoint,
                headers={"Authorization": f"Bearer {settings['api_key'].strip()}", "Content-Type": "application/json"},
                json={
                    "model": model,
                    "temperature": 0.15,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {"role": "system", "content": sys_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                },
                timeout=20.0,
            )
            if r.status_code == 200:
                choices = r.json().get("choices") or []
                if choices:
                    raw = str((choices[0].get("message") or {}).get("content") or "")
        else:
            ollama_url = (settings.get("ollama_url") or "http://localhost:11434").strip().rstrip("/")
            model = (settings.get("ollama_model") or "qwen3-vl:8b-instruct").strip()
            r = httpx.post(
                f"{ollama_url}/api/chat",
                json={
                    "model": model,
                    "stream": False,
                    "format": "json",
                    "options": {"temperature": 0.15},
                    "messages": [
                        {"role": "system", "content": sys_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                },
                timeout=25.0,
            )
            if r.status_code == 200:
                raw = str((r.json().get("message") or {}).get("content") or "")

        if not raw.strip():
            return lines
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw.strip(), flags=re.IGNORECASE)
        parsed = _json.loads(cleaned)
        fixed = parsed.get("lines")
        if isinstance(fixed, list) and len(fixed) == len(lines):
            out: list[dict[str, Any]] = []
            for orig, new_txt in zip(lines, fixed):
                s = str(new_txt or "").strip()
                out.append({**orig, "text": s if s else orig["text"]})
            return out
    except Exception:
        pass
    return lines


def align_audio_file_sync(
    audio_path: Path,
    track_id: str,
    artist: str,
    title: str,
    plain_lyrics: str = "",
    proxy: str = "",
) -> dict[str, Any]:
    """Выполняет студийное акустическое выравнивание (stable-ts DTW) по готовому локальному аудиофайлу."""
    clean_artist, clean_title = clean_track_metadata(artist, title)
    cleaned_query = f"{clean_artist} {clean_title}".strip() or title
    cache_key = f"ai_sync::{track_id}"

    model, device, model_key = _get_stable_model(proxy=proxy)
    _set_progress(
        stage="transcribing",
        percent=35,
        message=f"Акустическое выравнивание ({device.upper()} · {model_key})...",
    )

    genius_entries = _extract_genius_lines_with_singers(plain_lyrics)
    audio_np = _decode_audio_to_np(audio_path, vocal_focus=not bool(genius_entries))

    try:
        if genius_entries:
            lang = _detect_lyrics_language(plain_lyrics)
            _set_progress(
                stage="transcribing",
                percent=45,
                message=f"Поиск начала вокала (пропуск интро, {device.upper()})...",
            )
            vocal_start = _detect_vocal_start(model, audio_np, lang)
            trimmed_audio = audio_np[int(vocal_start * 16000) :] if vocal_start > 0 else audio_np

            _set_progress(
                stage="transcribing",
                percent=72,
                message=f"Точное выравнивание строк ({device.upper()} · Forced Alignment)...",
            )
            text_blob = "\n".join(text for text, _ in genius_entries)
            result = model.align(
                trimmed_audio,
                text_blob,
                language=lang,
                original_split=True,
                fast_mode=False,
                verbose=False,
            )
            lines = _map_aligned_segments_to_lines(
                genius_entries,
                list(getattr(result, "segments", None) or []),
                offset_sec=vocal_start,
            )
            # Автопроверка качества: если обрезка интро «смяла» начало или сдвинула старт дальше 40% трека — пересчитываем с 0.0с
            audio_dur = len(audio_np) / 16000.0
            if vocal_start > 0 and lines and audio_dur > 20.0:
                first_t = lines[0]["time"]
                crammed = sum(
                    1 for i in range(1, min(6, len(lines))) if (lines[i]["time"] - lines[i - 1]["time"]) <= 0.2
                )
                if first_t > audio_dur * 0.4 or crammed >= 3:
                    result_full = model.align(
                        audio_np,
                        text_blob,
                        language=lang,
                        original_split=True,
                        fast_mode=False,
                        verbose=False,
                    )
                    lines_full = _map_aligned_segments_to_lines(
                        genius_entries,
                        list(getattr(result_full, "segments", None) or []),
                        offset_sec=0.0,
                    )
                    if lines_full:
                        lines = lines_full
            source_label = f"stable_align ({device})"
        else:
            _set_progress(
                stage="transcribing",
                percent=55,
                message=f"Распознавание вокала ({device.upper()} · Whisper {model_key})...",
            )
            result = model.transcribe(
                audio_np,
                vad=True,
                vad_threshold=0.28,
                beam_size=5,
                best_of=5,
                initial_prompt=cleaned_query,
                condition_on_previous_text=False,
                no_speech_threshold=0.55,
                verbose=False,
            )
            hallucination_re = re.compile(
                r"^(?:спокойная\s+музыка|весёлая\s+музыка|грустная\s+музыка|музыка|music|"
                r"продолжение\s+следует|спасибо\s+за\s+просмотр|подписывайтесь\s+на\s+канал|"
                r"субтитры.*|редактор\s+субтитров.*|thank\s+you\s+for\s+watching.*|[♪♫\.\s\-]+)$",
                flags=re.IGNORECASE,
            )
            lines = [
                {"time": round(float(seg.start), 2), "text": (seg.text or "").strip()}
                for seg in result.segments
                if (seg.text or "").strip() and not hallucination_re.match((seg.text or "").strip())
            ]
            if lines:
                _set_progress(
                    stage="transcribing",
                    percent=88,
                    message="ИИ-коррекция распознанного текста...",
                )
                lines = _proofread_whisper_lines_sync(lines, clean_artist or artist, clean_title or title)
            source_label = f"stable_whisper:{model_key} ({device})"
    except Exception as exc:
        raise AISyncError(f"Ошибка выравнивания stable-ts: {exc}") from exc

    if not lines:
        raise AISyncError("ИИ не смог выровнять вокал в этом треке (возможно, инструментал).")

    full_text = "\n".join(item["text"] for item in lines)
    db.save_cached_lyrics(
        cache_key=cache_key,
        artist=clean_artist or artist,
        title=clean_title or title,
        lyrics=full_text,
        synced=True,
        lines=lines,
        lyrics_type="ai_synced",
        genius_url="",
        source=source_label,
    )
    db.update_track_offline_metadata(
        track_id,
        lyrics_type="ai_synced",
        lyrics_data=lines,
    )

    # Если включён общий Pulse Community Lyrics Hub — делимся готовыми таймкодами (JSON ~3 КБ)
    settings = db.get_settings()
    hub_url = settings.get("community_hub_url", "").strip()
    if hub_url and settings.get("community_share", "0") == "1":
        upload_to_community_hub_background(
            hub_url=hub_url,
            track_id=track_id,
            artist=clean_artist or artist,
            title=clean_title or title,
            lines=lines,
            lyrics_type="ai_synced",
            source=source_label,
            proxy=proxy,
        )

    return {
        "artist": clean_artist or artist,
        "title": clean_title or title,
        "cleaned_query": cleaned_query,
        "synced": True,
        "lines": lines,
        "lyrics": full_text,
        "genius_url": "",
        "source": source_label,
        "cached": False,
    }


def _generate_ai_sync_sync(
    track_id: str,
    webpage_url: str,
    artist: str,
    title: str,
    plain_lyrics: str = "",
    proxy: str = "",
    refresh: bool = False,
) -> dict[str, Any]:
    clean_artist, clean_title = clean_track_metadata(artist, title)
    cleaned_query = f"{clean_artist} {clean_title}".strip() or title
    cache_key = f"ai_sync::{track_id}"

    if not refresh:
        cached = db.get_cached_lyrics(cache_key)
        if cached and cached.get("synced") and cached.get("lines"):
            cache_matches = True
            if plain_lyrics:
                new_lines = _extract_clean_genius_lines(plain_lyrics)
                if new_lines:
                    first_new = re.sub(r"[^a-zа-яё0-9]+", "", new_lines[0].lower())
                    cached_first = re.sub(r"[^a-zа-яё0-9]+", "", str(cached["lines"][0].get("text") or "").lower())
                    if first_new and cached_first and first_new != cached_first:
                        cache_matches = False
            if cache_matches:
                return {
                    "artist": cached["artist"],
                    "title": cached["title"],
                    "cleaned_query": cleaned_query,
                    "synced": True,
                    "lines": cached["lines"],
                    "lyrics": cached["lyrics"],
                    "genius_url": "",
                    "source": cached["source"],
                    "cached": True,
                }

    try:
        with tempfile.TemporaryDirectory(prefix="pulse_ai_sync_") as tmp:
            audio_path = _download_temp_audio(webpage_url, Path(tmp), proxy=proxy)
            return align_audio_file_sync(
                audio_path=audio_path,
                track_id=track_id,
                artist=artist,
                title=title,
                plain_lyrics=plain_lyrics,
                proxy=proxy,
            )
    finally:
        _set_progress(active=False, stage="idle", percent=100, message="")


async def generate_ai_synced_lyrics(
    track_id: str,
    webpage_url: str,
    artist: str,
    title: str,
    plain_lyrics: str = "",
    proxy: str = "",
    refresh: bool = False,
) -> dict[str, Any]:
    return await asyncio.to_thread(
        _generate_ai_sync_sync,
        track_id,
        webpage_url,
        artist,
        title,
        plain_lyrics,
        proxy,
        refresh,
    )
