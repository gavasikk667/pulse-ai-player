from __future__ import annotations

import hashlib
import io
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

import requests

from backend import database as db
from backend.ai_sync_service import align_audio_file_sync
from backend.lyrics_service import _get_lyrics_sync, clean_track_metadata
from backend.ytdlp_service import _find_ffmpeg_path, download_audio_chunked_sync

if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent.parent

OFFLINE_CACHE_DIR = BASE_DIR / "offline_cache"
OFFLINE_AUDIO_DIR = OFFLINE_CACHE_DIR / "audio"
OFFLINE_COVERS_DIR = OFFLINE_CACHE_DIR / "covers"

_PREP_LOCK = threading.Lock()
_PREP_STATUS: dict[str, Any] = {
    "active": False,
    "playlist_id": None,
    "playlist_name": "",
    "current": 0,
    "total": 0,
    "percent": 0,
    "track_title": "",
    "message": "",
    "errors": [],
}

_BG_SEMAPHORE = threading.Semaphore(2)


def _set_prep_status(**kwargs: Any) -> None:
    with _PREP_LOCK:
        _PREP_STATUS.update(kwargs)


def get_prepare_status() -> dict[str, Any]:
    with _PREP_LOCK:
        return dict(_PREP_STATUS)


def get_local_lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if ip and not ip.startswith("127."):
                return ip
    except Exception:
        pass
    return "127.0.0.1"


def generate_qr_svg(url: str) -> str:
    """Генерирует строгий монохромный SVG QR-код без внешних зависимостей."""
    import segno

    qr = segno.make(url, error="m")
    buf = io.BytesIO()
    # Классический контраст (чёрное на белом + quiet zone 4) для мгновенного сканирования камерой Android/ZXing
    qr.save(buf, kind="svg", scale=5, border=4, dark="#000000", light="#ffffff", xmldecl=False)
    return buf.getvalue().decode("utf-8")


def safe_track_stem(track_id: str) -> str:
    clean = re.sub(r"[^a-zA-Z0-9_-]", "_", track_id)
    digest = hashlib.md5(track_id.encode("utf-8")).hexdigest()[:8]
    return f"{clean[:48]}_{digest}"


def safe_audio_filename(track_id: str) -> str:
    return f"{safe_track_stem(track_id)}.mp3"


def safe_cover_filename(track_id: str) -> str:
    return f"{safe_track_stem(track_id)}.jpg"


def get_offline_mp3_path(track_id: str) -> Path:
    return OFFLINE_AUDIO_DIR / safe_audio_filename(track_id)


def get_offline_cover_path(track_id: str) -> Path:
    return OFFLINE_COVERS_DIR / safe_cover_filename(track_id)


def is_track_prepared(track_id: str) -> bool:
    p = get_offline_mp3_path(track_id)
    if p.exists() and p.stat().st_size > 16384:
        return True
    # Совместимость со старой структурой offline_cache/*.mp3
    legacy = OFFLINE_CACHE_DIR / safe_audio_filename(track_id)
    if legacy.exists() and legacy.stat().st_size > 16384:
        OFFLINE_AUDIO_DIR.mkdir(parents=True, exist_ok=True)
        try:
            legacy.replace(p)
            return True
        except OSError:
            return True
    return False


def _download_offline_mp3(webpage_url: str, target_mp3: Path, proxy: str = "") -> Path:
    ffmpeg_exe = _find_ffmpeg_path()
    if not ffmpeg_exe:
        raise RuntimeError("FFmpeg не найден в системе для подготовки MP3.")

    OFFLINE_AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="pulse_mp3_") as tmp:
        raw_audio = download_audio_chunked_sync(webpage_url, Path(tmp), proxy=proxy)
        creationflags = 0x08000000 if sys.platform == "win32" else 0
        proc = subprocess.run(
            [
                ffmpeg_exe,
                "-nostdin",
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(raw_audio),
                "-vn",
                "-af",
                "silenceremove=start_periods=1:start_duration=0.3:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_duration=0.3:start_threshold=-45dB,areverse",
                "-acodec",
                "libmp3lame",
                "-b:a",
                "192k",
                str(target_mp3),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            creationflags=creationflags,
            check=False,
        )
        if proc.returncode != 0 or not target_mp3.exists():
            err = proc.stderr.decode("utf-8", errors="ignore").strip()
            raise RuntimeError(f"Ошибка конвертации MP3: {err}")

    return target_mp3


def _download_offline_cover(thumbnail_url: str, target_cover: Path, proxy: str = "") -> Path | None:
    if not thumbnail_url or not thumbnail_url.startswith("http"):
        return None
    OFFLINE_COVERS_DIR.mkdir(parents=True, exist_ok=True)
    if target_cover.exists() and target_cover.stat().st_size > 512:
        return target_cover
    try:
        proxies = {"http": proxy.strip(), "https": proxy.strip()} if proxy and proxy.strip() else None
        resp = requests.get(
            thumbnail_url,
            headers={"User-Agent": "Mozilla/5.0"},
            proxies=proxies,
            timeout=10,
        )
        if resp.status_code == 200 and len(resp.content) > 512:
            target_cover.write_bytes(resp.content)
            return target_cover
    except Exception:
        pass
    return None


def resolve_track_lyrics_object(track: dict[str, Any]) -> tuple[str, Any]:
    """Возвращает (lyrics_type, lyrics_data) с приоритетом: ai_synced > lrc_synced > genius_plain > none."""
    # 1. Приоритет №1: ai_synced из lyrics_cache
    ai_cached = db.get_cached_lyrics(f"ai_sync::{track['id']}")
    if ai_cached and ai_cached.get("lines"):
        return "ai_synced", ai_cached["lines"]

    # 2. Сохранённое в самой таблице playlist_tracks
    pt_type = str(track.get("lyrics_type") or "none")
    pt_raw = str(track.get("lyrics_data") or "")
    if pt_type in ("ai_synced", "lrc_synced") and pt_raw:
        try:
            parsed = json.loads(pt_raw)
            if isinstance(parsed, list) and parsed:
                return pt_type, parsed
        except Exception:
            pass
    elif pt_type == "genius_plain" and pt_raw:
        return "genius_plain", pt_raw

    # 3. Обычный/LRC кэш по названию
    ca, ct = clean_track_metadata(track.get("artist", ""), track.get("title", ""))
    cached = db.get_cached_lyrics(f"{ca.lower()}::{ct.lower()}")
    if cached:
        if cached.get("synced") and cached.get("lines"):
            return "lrc_synced", cached["lines"]
        if cached.get("lyrics"):
            return "genius_plain", cached["lyrics"]

    return "none", ""


def _prepare_single_track_sync(track: dict[str, Any], with_ai_karaoke: bool = True) -> None:
    settings = db.get_settings()
    proxy = settings.get("proxy", "")
    genius_token = settings.get("genius_token", "")

    track_id = str(track["id"])
    title = str(track.get("title") or "Трек")
    artist = str(track.get("artist") or "")
    mp3_path = get_offline_mp3_path(track_id)
    cover_path = get_offline_cover_path(track_id)

    # 1. Аудио MP3
    if not is_track_prepared(track_id):
        _download_offline_mp3(track["webpage_url"], mp3_path, proxy=proxy)

    # 2. Обложка
    saved_cover = _download_offline_cover(str(track.get("thumbnail") or ""), cover_path, proxy=proxy)

    # 3. Текст / Караоке (никогда не перезаписываем существующий ai_synced!)
    lyr_type, lyr_data = resolve_track_lyrics_object(track)
    if lyr_type != "ai_synced":
        if lyr_type == "none":
            try:
                fetched = _get_lyrics_sync(
                    artist=artist,
                    title=title,
                    duration=int(track.get("duration") or 0),
                    genius_token=genius_token,
                    proxy=proxy,
                    refresh=False,
                )
                if fetched.get("synced") and fetched.get("lines"):
                    lyr_type, lyr_data = "lrc_synced", fetched["lines"]
                elif fetched.get("lyrics"):
                    lyr_type, lyr_data = "genius_plain", fetched["lyrics"]
            except Exception:
                pass

        if with_ai_karaoke and lyr_type in ("genius_plain", "none"):
            try:
                aligned = align_audio_file_sync(
                    audio_path=mp3_path,
                    track_id=track_id,
                    artist=artist,
                    title=title,
                    plain_lyrics=lyr_data if isinstance(lyr_data, str) else "",
                    proxy=proxy,
                )
                if aligned.get("lines"):
                    lyr_type, lyr_data = "ai_synced", aligned["lines"]
            except Exception:
                pass

    db.update_track_offline_metadata(
        track_id,
        audio_file=safe_audio_filename(track_id) if is_track_prepared(track_id) else "",
        cover_file=safe_cover_filename(track_id) if saved_cover else "",
        lyrics_type=lyr_type,
        lyrics_data=lyr_data,
    )


def prepare_tracks_in_background(tracks: list[dict[str, Any]], with_ai_karaoke: bool = False) -> None:
    """Автоматически в фоне скачивает MP3, обложки и тексты при добавлении треков в плейлист."""
    def worker() -> None:
        with _BG_SEMAPHORE:
            for tr in tracks:
                try:
                    _prepare_single_track_sync(tr, with_ai_karaoke=with_ai_karaoke)
                except Exception:
                    continue

    threading.Thread(target=worker, daemon=True).start()


def _prepare_playlist_worker(playlist_id: int, with_ai_karaoke: bool = True) -> None:
    playlists = {p["id"]: p for p in db.list_playlists()}
    pl = playlists.get(playlist_id)
    if not pl:
        _set_prep_status(active=False, message="Плейлист не найден.")
        return

    tracks = db.get_playlist_tracks(playlist_id)
    total = len(tracks)
    errors: list[str] = []

    _set_prep_status(
        active=True,
        playlist_id=playlist_id,
        playlist_name=pl["name"],
        current=0,
        total=total,
        percent=0,
        track_title="",
        message=f"Подготовка «{pl['name']}» ({total} треков)...",
        errors=[],
    )

    try:
        for idx, track in enumerate(tracks, start=1):
            title = track.get("title") or "Трек"
            base_pct = int(((idx - 1) / max(1, total)) * 100)
            _set_prep_status(
                current=idx,
                percent=base_pct,
                track_title=title,
                message=f"[{idx}/{total}] Подготовка MP3, обложки и караоке: {title}",
            )
            try:
                _prepare_single_track_sync(track, with_ai_karaoke=with_ai_karaoke)
            except Exception as exc:
                errors.append(f"{title}: {exc}")
                _set_prep_status(errors=list(errors))

        _set_prep_status(
            active=False,
            current=total,
            percent=100,
            message=f"Плейлист «{pl['name']}» готов для офлайн-синхронизации.",
            errors=errors,
        )
    except Exception as exc:
        _set_prep_status(active=False, message=f"Ошибка подготовки: {exc}", errors=errors + [str(exc)])


def start_prepare_playlist(playlist_id: int, with_ai_karaoke: bool = True) -> dict[str, Any]:
    with _PREP_LOCK:
        if _PREP_STATUS.get("active"):
            return dict(_PREP_STATUS)
    threading.Thread(target=_prepare_playlist_worker, args=(playlist_id, with_ai_karaoke), daemon=True).start()
    return {"started": True, "playlist_id": playlist_id}


def build_sync_manifest() -> dict[str, Any]:
    """Формирует полный манифест GET /api/sync/manifest для инкрементальной синхронизации Android."""
    lan_ip = get_local_lan_ip()
    port = int(os.environ.get("PULSE_PORT", "8765"))
    reactions_map = db.get_all_reactions()
    playlists_out: list[dict[str, Any]] = []

    for pl in db.list_playlists():
        tracks_out: list[dict[str, Any]] = []
        for t in db.get_playlist_tracks(pl["id"]):
            prepared = is_track_prepared(t["id"])
            cover_ready = get_offline_cover_path(t["id"]).exists()
            lyr_type, lyr_data = resolve_track_lyrics_object(t)

            # Учитываем время обновления ai_synced в updated_at для инкрементального синка ремиксов
            ai_cached = db.get_cached_lyrics(f"ai_sync::{t['id']}")
            updated_at = max(
                str(t.get("updated_at") or ""),
                str((ai_cached or {}).get("updated_at") or ""),
            )

            tracks_out.append(
                {
                    "id": t["id"],
                    "title": t["title"],
                    "artist": t["artist"],
                    "duration": t["duration"],
                    "mood_tag": t.get("mood_tag") or "any",
                    "reaction": reactions_map.get(t["id"], 0),
                    "updated_at": updated_at,
                    "prepared": prepared,
                    "audio_url": f"/api/sync/file/audio/{safe_audio_filename(t['id'])}" if prepared else None,
                    "cover_url": f"/api/sync/file/covers/{safe_cover_filename(t['id'])}" if cover_ready else None,
                    "lyrics_type": lyr_type,
                    "lyrics_data": lyr_data,
                }
            )

        playlists_out.append(
            {
                "id": pl["id"],
                "name": pl["name"],
                "created_at": pl["created_at"],
                "track_count": len(tracks_out),
                "prepared_count": sum(1 for x in tracks_out if x["prepared"]),
                "tracks": tracks_out,
            }
        )

    return {
        "server": f"http://{lan_ip}:{port}",
        "mobile_url": f"http://{lan_ip}:{port}/mobile",
        "reactions": reactions_map,
        "playlists": playlists_out,
    }


def get_sync_overview() -> dict[str, Any]:
    lan_ip = get_local_lan_ip()
    port = int(os.environ.get("PULSE_PORT", "8765"))
    playlists = db.list_playlists()
    enriched: list[dict[str, Any]] = []
    for pl in playlists:
        tracks = db.get_playlist_tracks(pl["id"])
        prep_count = sum(1 for t in tracks if is_track_prepared(t["id"]))
        karaoke_count = sum(
            1 for t in tracks if resolve_track_lyrics_object(t)[0] in ("ai_synced", "lrc_synced")
        )
        enriched.append(
            {
                **pl,
                "prepared_count": prep_count,
                "karaoke_count": karaoke_count,
            }
        )

    lan_sync_enabled = db.get_setting("lan_sync_enabled", "0") == "1"
    sync_token = db.get_or_create_sync_token()
    lan_port = int(os.environ.get("PULSE_LAN_PORT", str(port + 1)))
    tls_pin = os.environ.get("PULSE_TLS_PIN", "")
    if lan_sync_enabled and not tls_pin:
        try:
            from backend.tls_helper import ensure_lan_tls_cert

            tls_pin = ensure_lan_tls_cert(lan_ip)["pin_sha256"]
            os.environ["PULSE_TLS_PIN"] = tls_pin
        except Exception:
            tls_pin = ""

    scheme = "https" if tls_pin else "http"
    target_port = lan_port if tls_pin else port
    mobile_url = f"{scheme}://{lan_ip}:{target_port}/mobile#token={sync_token}"
    if tls_pin:
        mobile_url += f"&pin={tls_pin}"

    return {
        "lan_ip": lan_ip,
        "port": target_port,
        "lan_sync_enabled": lan_sync_enabled,
        "sync_token": sync_token,
        "tls_enabled": bool(tls_pin),
        "tls_pin_sha256": tls_pin,
        "mobile_url": mobile_url,
        "playlists": enriched,
        "prepare_status": get_prepare_status(),
    }


def get_playlist_sync_bundle(playlist_id: int) -> dict[str, Any] | None:
    manifest = build_sync_manifest()
    for pl in manifest["playlists"]:
        if pl["id"] == playlist_id:
            return pl
    return None
