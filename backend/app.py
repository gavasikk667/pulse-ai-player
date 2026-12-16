from __future__ import annotations

import asyncio
import os
import re
import sys
from pathlib import Path
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend import database as db
from backend.ai_dj import OllamaError, check_ollama_status, generate_ai_playlist
from backend.ai_sync_service import AISyncError, generate_ai_synced_lyrics, get_ai_sync_progress
from backend.llm_client import (
    LLMError,
    chat_json,
    get_active_ai_info,
    get_pull_status,
    list_ollama_models,
    start_ollama_pull,
)
from backend.lyrics_service import (
    LyricsNetworkError,
    LyricsNotFoundError,
    get_lyrics,
    translate_lyrics_lines,
    vote_on_community_hub,
)
from backend.offline_sync_service import (
    OFFLINE_AUDIO_DIR,
    OFFLINE_CACHE_DIR,
    OFFLINE_COVERS_DIR,
    build_sync_manifest,
    generate_qr_svg,
    get_playlist_sync_bundle,
    get_prepare_status,
    get_sync_overview,
    prepare_tracks_in_background,
    start_prepare_playlist,
)
from backend.system_integration import (
    configure_audio_ducking,
    configure_discord_rpc,
    set_window_mini_mode,
    subscribe_commands,
    update_discord_presence,
)
from backend.wave_service import generate_wave_batch, prepare_offline_wave_pool
from backend.ytdlp_service import (
    TrackUnavailableError,
    _find_ffmpeg_path,
    detect_local_proxies,
    download_mp3,
    get_stream_info,
    import_playlist_by_url,
    invalidate_stream_cache,
    list_downloaded_files,
    search_similar_tracks,
    search_tracks,
)

if getattr(sys, "frozen", False):
    BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
else:
    BUNDLE_DIR = Path(__file__).resolve().parent.parent
FRONTEND_DIR = BUNDLE_DIR / "frontend"

# 1 МБ чанк для обхода троттлинга YouTube googlevideo и мгновенного старта/перемотки
STREAM_CHUNK_LIMIT = 1024 * 1024
_RANGE_RE = re.compile(r"bytes=(\d+)-(\d*)")

app = FastAPI(title="Pulse AI Player", version="1.1.0", docs_url=None, redoc_url=None)

# Разрешаем CORS только для локального ПК, приватной Wi-Fi сети (Android sync) и Capacitor WebView
_ALLOWED_ORIGIN_REGEX = (
    r"^(https?://(localhost|127\.0\.0\.1|"
    r"192\.168\.\d{1,3}\.\d{1,3}|"
    r"10\.\d{1,3}\.\d{1,3}\.\d{1,3}|"
    r"172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?|"
    r"capacitor://localhost|ionic://localhost)$"
)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_ALLOWED_ORIGIN_REGEX,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Range", "Authorization"],
)


import secrets
import time
from collections import deque

_LAN_SERVER_CONTROLLER = None
_AUTH_FAILS: dict[str, deque[float]] = {}
_AUTH_MAX_FAILS = 10
_AUTH_WINDOW_SEC = 300.0
_PUBLIC_PATHS = {"/api/health", "/mobile", "/manifest.json", "/sw.js", "/service-worker.js", "/favicon.ico"}


def register_lan_server_controller(fn) -> None:
    global _LAN_SERVER_CONTROLLER
    _LAN_SERVER_CONTROLLER = fn


def _mask_secret(val: str) -> str:
    s = (val or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "****"
    return f"{s[:4]}...{s[-4:]}"


def _mask_settings_dict(raw: dict[str, str]) -> dict[str, Any]:
    out: dict[str, Any] = dict(raw)
    api_key = raw.get("api_key", "")
    genius_tok = raw.get("genius_token", "")
    out["api_key"] = ""
    out["api_key_set"] = bool(api_key)
    out["api_key_masked"] = _mask_secret(api_key)
    out["genius_token"] = ""
    out["genius_token_set"] = bool(genius_tok)
    out["genius_token_masked"] = _mask_secret(genius_tok)
    out.pop("sync_token", None)
    return out


def _is_rate_limited_auth(ip: str) -> bool:
    now = time.monotonic()
    q = _AUTH_FAILS.get(ip)
    if not q:
        return False
    while q and now - q[0] > _AUTH_WINDOW_SEC:
        q.popleft()
    return len(q) >= _AUTH_MAX_FAILS


def _record_auth_fail(ip: str) -> None:
    now = time.monotonic()
    q = _AUTH_FAILS.setdefault(ip, deque())
    while q and now - q[0] > _AUTH_WINDOW_SEC:
        q.popleft()
    q.append(now)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    path = request.url.path
    client_ip = request.client.host if request.client else "unknown"

    if request.method != "OPTIONS" and path.startswith("/api/") and path not in _PUBLIC_PATHS:
        is_loopback = client_ip in ("127.0.0.1", "::1", "localhost")
        if not is_loopback and _is_rate_limited_auth(client_ip):
            return JSONResponse(
                {"detail": "Too many failed authentication attempts. Try again later."},
                status_code=429,
                headers={"X-Content-Type-Options": "nosniff"},
            )

        expected = db.get_or_create_sync_token()
        auth_hdr = request.headers.get("authorization", "")
        provided = ""
        if auth_hdr.lower().startswith("bearer "):
            provided = auth_hdr[7:].strip()
        elif request.query_params.get("token"):
            provided = request.query_params.get("token", "").strip()

        if not provided or not secrets.compare_digest(provided, expected):
            if not is_loopback:
                _record_auth_fail(client_ip)
            return JSONResponse(
                {"detail": "Unauthorized"},
                status_code=401,
                headers={"WWW-Authenticate": "Bearer", "X-Content-Type-Options": "nosniff"},
            )

    try:
        response = await call_next(request)
    except Exception:
        return JSONResponse(
            {"detail": "Internal server error"},
            status_code=500,
            headers={"X-Content-Type-Options": "nosniff"},
        )

    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


_SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9._-]{1,200}$")


def _safe_resolve_under(base_dir: Path, filename: str) -> Path:
    if not filename or ".." in filename or "/" in filename or "\\" in filename or not _SAFE_FILENAME_RE.match(filename):
        raise HTTPException(status_code=400, detail="Недопустимое имя файла.")
    base_resolved = base_dir.resolve()
    target = (base_resolved / filename).resolve()
    if not target.is_relative_to(base_resolved):
        raise HTTPException(status_code=400, detail="Недопустимый путь к файлу.")
    return target


@app.on_event("startup")
def on_startup() -> None:
    db.init_db()
    settings = db.get_settings()
    configure_audio_ducking(
        enabled=settings.get("audio_ducking") == "1",
        apps_csv=settings.get("ducking_apps", ""),
    )
    configure_discord_rpc(
        enabled=settings.get("discord_rpc", "1") == "1",
        client_id=settings.get("discord_client_id", ""),
    )


class SettingsUpdate(BaseModel):
    ollama_url: str | None = None
    ollama_model: str | None = None
    proxy: str | None = None
    genius_token: str | None = None
    audio_ducking: str | None = None
    ducking_apps: str | None = None
    discord_rpc: str | None = None
    discord_client_id: str | None = None
    community_hub_url: str | None = None
    community_share: str | None = None
    ai_provider: str | None = None
    api_base_url: str | None = None
    api_key: str | None = None
    api_model: str | None = None
    whisper_model: str | None = None


class AIRecommendRequest(BaseModel):
    prompt: str = Field(..., min_length=2, max_length=1000)
    model: str | None = None
    source: str = "youtube"
    exclude_ids: list[str] = Field(default_factory=list)


class PlaylistCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)


class TrackPayload(BaseModel):
    id: str
    source: str = "youtube"
    title: str
    artist: str = "Неизвестный исполнитель"
    duration: int = 0
    thumbnail: str = ""
    webpage_url: str


class DownloadRequest(BaseModel):
    webpage_url: str
    title: str
    artist: str = "Неизвестный исполнитель"


class AISyncLyricsRequest(BaseModel):
    track_id: str
    webpage_url: str
    artist: str = ""
    title: str = ""
    plain_lyrics: str = ""
    refresh: bool = False


class SavePlaylistFromTracksRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    tracks: list[TrackPayload]


class PreparePlaylistRequest(BaseModel):
    with_ai_karaoke: bool = True


class TrackReactionRequest(BaseModel):
    track: TrackPayload
    reaction: int = Field(..., ge=-1, le=1)


class TrackEventRequest(BaseModel):
    track: TrackPayload
    event: str = Field(..., pattern="^(play|skip)$")


class WaveNextRequest(BaseModel):
    mood: str = "any"
    count: int = Field(default=6, ge=3, le=20)
    exclude_ids: list[str] = Field(default_factory=list)
    model: str | None = None


class WaveOfflinePrepareRequest(BaseModel):
    mood: str = "any"
    count: int = Field(default=20, ge=5, le=30)
    played_ids: list[str] = Field(default_factory=list)
    replace_all: bool = False


class SyncFeedbackRequest(BaseModel):
    reactions: list[dict[str, Any]] = Field(default_factory=list)
    events: list[dict[str, Any]] = Field(default_factory=list)
    played_wave_ids: list[str] = Field(default_factory=list)


class PlaylistImportRequest(BaseModel):
    url: str = Field(..., min_length=8, max_length=1000)
    name: str | None = None


class LyricsTranslateRequest(BaseModel):
    lines: list[str] = Field(..., min_length=1, max_length=250)


class NowPlayingPresenceRequest(BaseModel):
    title: str = ""
    artist: str = ""
    duration: int = 0
    position: float = 0.0
    playing: bool = True
    thumbnail: str = ""


class WindowModeRequest(BaseModel):
    mini: bool | None = None


class HubVoteRequest(BaseModel):
    track_id: str = Field(..., min_length=3, max_length=120)
    vote: int = Field(..., ge=-1, le=1)
    offset_sec: float = Field(default=0.0, ge=-10.0, le=10.0)


class OllamaPullRequest(BaseModel):
    model: str = Field(..., min_length=2, max_length=120)


class AutoRadioRequest(BaseModel):
    title: str = ""
    artist: str = ""
    exclude_ids: list[str] = Field(default_factory=list)


def _build_chunked_range(range_header: str | None) -> str:
    """Превращает открытый Range: bytes=N- в ограниченный 1 МБ чанк для стабильной скорости."""
    if not range_header:
        return f"bytes=0-{STREAM_CHUNK_LIMIT - 1}"
    match = _RANGE_RE.search(range_header)
    if not match:
        return range_header
    start = int(match.group(1))
    end_str = match.group(2)
    if not end_str:
        return f"bytes={start}-{start + STREAM_CHUNK_LIMIT - 1}"
    end = int(end_str)
    if end - start >= STREAM_CHUNK_LIMIT:
        end = start + STREAM_CHUNK_LIMIT - 1
    return f"bytes={start}-{end}"


@app.get("/")
async def serve_index(request: Request) -> Response:
    client_ip = request.client.host if request.client else ""
    if client_ip not in ("127.0.0.1", "::1", "localhost"):
        raise HTTPException(status_code=403, detail="Desktop UI is available on localhost only.")
    html = (FRONTEND_DIR / "index.html").read_text(encoding="utf-8")
    token = db.get_or_create_sync_token()
    meta_tag = f'<meta name="pulse-token" content="{token}" />'
    html = html.replace("</head>", f"  {meta_tag}\n</head>", 1)
    return HTMLResponse(content=html, headers={"Cache-Control": "no-store"})


@app.get("/mobile")
async def serve_mobile() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "mobile.html")


@app.get("/manifest.json")
async def serve_manifest() -> FileResponse:
    return FileResponse(FRONTEND_DIR / "manifest.json", media_type="application/manifest+json")


@app.get("/sw.js")
@app.get("/service-worker.js")
async def serve_sw() -> FileResponse:
    return FileResponse(
        FRONTEND_DIR / "service-worker.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
    )


@app.get("/api/health")
async def api_health() -> dict[str, Any]:
    return {"status": "ok"}


@app.get("/api/ollama/status")
async def api_ollama_status() -> dict[str, Any]:
    settings = db.get_settings()
    ollama_status = await check_ollama_status(settings["ollama_url"])
    return {
        "status": "ok",
        "ollama": ollama_status,
        "active_model": settings["ollama_model"],
    }


@app.get("/api/settings")
async def api_get_settings() -> dict[str, Any]:
    return _mask_settings_dict(db.get_settings())


@app.put("/api/settings")
async def api_update_settings(payload: SettingsUpdate) -> dict[str, Any]:
    updates = {k: v for k, v in payload.model_dump().items() if v is not None}
    # Не перезаписываем сохранённые секреты пустой строкой или маской
    for secret_key in ("api_key", "genius_token"):
        if secret_key in updates:
            val = str(updates[secret_key]).strip()
            if not val or "..." in val or val == "****":
                updates.pop(secret_key, None)
    updated = db.update_settings(updates)
    configure_audio_ducking(
        enabled=updated.get("audio_ducking") == "1",
        apps_csv=updated.get("ducking_apps", ""),
    )
    configure_discord_rpc(
        enabled=updated.get("discord_rpc", "1") == "1",
        client_id=updated.get("discord_client_id", ""),
    )
    return _mask_settings_dict(updated)


@app.get("/api/proxy/detect")
async def api_detect_proxy() -> dict[str, Any]:
    return {"proxies": detect_local_proxies()}


@app.get("/api/lyrics")
async def api_get_lyrics(
    artist: str = Query(""),
    title: str = Query(""),
    query: str = Query(""),
    track_id: str = Query(""),
    duration: int = Query(0),
    refresh: bool = Query(False),
) -> dict[str, Any]:
    settings = db.get_settings()
    # Если для этого конкретного трека (например, sped up) уже есть ИИ-караоке в кэше — отдаём сразу
    if track_id and not query and not refresh:
        ai_cached = db.get_cached_lyrics(f"ai_sync::{track_id}")
        if ai_cached and ai_cached.get("synced") and ai_cached.get("lines"):
            return {
                "artist": ai_cached["artist"],
                "title": ai_cached["title"],
                "cleaned_query": f"{ai_cached['artist']} {ai_cached['title']}".strip(),
                "synced": True,
                "lines": ai_cached["lines"],
                "lyrics": ai_cached["lyrics"],
                "genius_url": "",
                "source": ai_cached["source"],
                "cached": True,
            }
    try:
        return await get_lyrics(
            artist=artist,
            title=title,
            custom_query=query,
            duration=duration,
            genius_token=settings.get("genius_token", ""),
            proxy=settings.get("proxy", ""),
            refresh=refresh,
            track_id=track_id,
            hub_url=settings.get("community_hub_url", ""),
        )
    except LyricsNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except LyricsNetworkError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/lyrics/ai-sync/status")
async def api_ai_sync_status() -> dict[str, Any]:
    return get_ai_sync_progress()


@app.post("/api/lyrics/ai-sync")
async def api_ai_sync_lyrics(payload: AISyncLyricsRequest) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        return await generate_ai_synced_lyrics(
            track_id=payload.track_id,
            webpage_url=payload.webpage_url,
            artist=payload.artist,
            title=payload.title,
            plain_lyrics=payload.plain_lyrics,
            proxy=settings.get("proxy", ""),
            refresh=payload.refresh,
        )
    except AISyncError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.get("/api/search")
async def api_search(
    q: str = Query(..., min_length=1),
    source: str = Query("youtube"),
    limit: int = Query(10, ge=5, le=40),
) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        tracks = await search_tracks(
            query=q,
            source=source,
            limit=limit,
            proxy=settings.get("proxy", ""),
        )
        return {"tracks": tracks}
    except TrackUnavailableError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/ai/recommend")
async def api_ai_recommend(payload: AIRecommendRequest) -> dict[str, Any]:
    settings = db.get_settings()
    model = (payload.model or settings["ollama_model"]).strip()
    try:
        return await generate_ai_playlist(
            prompt=payload.prompt,
            ollama_url=settings["ollama_url"],
            model=model,
            source=payload.source,
            proxy=settings.get("proxy", ""),
            exclude_ids=payload.exclude_ids,
        )
    except OllamaError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Внутренняя ошибка ИИ-диджея: {exc}") from exc


@app.get("/api/stream")
async def api_stream_audio(
    request: Request,
    url: str = Query(..., min_length=5),
) -> StreamingResponse:
    """Проксирует аудиопоток 1 МБ чанками с автообновлением истёкших ссылок и Piped-резервом."""
    settings = db.get_settings()
    proxy = settings.get("proxy", "").strip() or None
    chunked_range = _build_chunked_range(request.headers.get("range"))

    async def stream_hls_via_ffmpeg(info: dict[str, Any]) -> StreamingResponse:
        ffmpeg_exe = _find_ffmpeg_path()
        if not ffmpeg_exe:
            raise HTTPException(
                status_code=500,
                detail="Для воспроизведения HLS-потоков (SoundCloud) требуется FFmpeg.",
            )
        cmd = [ffmpeg_exe, "-nostdin", "-loglevel", "error"]
        header_lines = "".join(f"{k}: {v}\r\n" for k, v in info.get("headers", {}).items())
        if header_lines:
            cmd += ["-headers", header_lines]
        cmd += ["-i", info["stream_url"], "-vn", "-acodec", "libmp3lame", "-b:a", "192k", "-f", "mp3", "pipe:1"]

        env = os.environ.copy()
        if proxy:
            env["http_proxy"] = proxy
            env["https_proxy"] = proxy

        creationflags = 0x08000000 if sys.platform == "win32" else 0
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env=env,
            creationflags=creationflags,
        )

        async def ffmpeg_gen():
            try:
                assert proc.stdout is not None
                while True:
                    chunk = await proc.stdout.read(32768)
                    if not chunk:
                        break
                    yield chunk
            finally:
                if proc.returncode is None:
                    proc.kill()
                await proc.wait()

        return StreamingResponse(
            ffmpeg_gen(),
            status_code=200,
            media_type="audio/mpeg",
            headers={"Cache-Control": "no-store"},
        )

    # Проверяем, не является ли поток HLS (.m3u8) — например, SoundCloud
    try:
        initial_info = await get_stream_info(url, proxy=proxy or "", force_refresh=False)
        if initial_info.get("is_hls"):
            return await stream_hls_via_ffmpeg(initial_info)
    except HTTPException:
        raise
    except Exception:
        pass

    async def open_upstream(
        force_refresh: bool = False,
        prefer_piped: bool = False,
    ) -> tuple[httpx.AsyncClient, httpx.Response, str]:
        info = await get_stream_info(
            url,
            proxy=proxy or "",
            force_refresh=force_refresh,
            prefer_piped=prefer_piped,
        )
        req_headers = dict(info["headers"])
        req_headers["Range"] = chunked_range

        client = httpx.AsyncClient(
            proxy=proxy,
            follow_redirects=True,
            timeout=httpx.Timeout(connect=12.0, read=25.0, write=12.0, pool=12.0),
        )
        try:
            req = client.build_request("GET", info["stream_url"], headers=req_headers)
            resp = await client.send(req, stream=True)
        except Exception:
            await client.aclose()
            raise
        return client, resp, info["mime_type"]

    client: httpx.AsyncClient | None = None
    upstream: httpx.Response | None = None
    mime_type = "audio/webm"

    try:
        client, upstream, mime_type = await open_upstream(force_refresh=False, prefer_piped=False)
        if upstream.status_code in (403, 404, 410):
            await upstream.aclose()
            await client.aclose()
            invalidate_stream_cache(url, proxy=proxy or "")
            client, upstream, mime_type = await open_upstream(force_refresh=True, prefer_piped=False)
    except Exception:
        # Автоматический резерв через встроенный Piped-прокси, если прямой поток недоступен
        try:
            client, upstream, mime_type = await open_upstream(force_refresh=True, prefer_piped=True)
        except TrackUnavailableError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Ошибка подключения к аудиопотоку: {exc}") from exc

    if upstream is None or client is None or upstream.status_code >= 400:
        status = upstream.status_code if upstream is not None else 502
        if upstream is not None:
            await upstream.aclose()
        if client is not None:
            await client.aclose()
        raise HTTPException(
            status_code=502,
            detail=f"Источник отклонил запрос аудиопотока (HTTP {status}).",
        )

    response_headers: dict[str, str] = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
    }
    for header_name in ("content-length", "content-range"):
        if header_name in upstream.headers:
            response_headers[header_name.title()] = upstream.headers[header_name]

    content_type = upstream.headers.get("content-type") or mime_type

    async def stream_generator():
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=65536):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(
        stream_generator(),
        status_code=upstream.status_code,
        media_type=content_type,
        headers=response_headers,
    )


@app.post("/api/download")
async def api_download(payload: DownloadRequest) -> dict[str, str]:
    settings = db.get_settings()
    try:
        return await download_mp3(
            webpage_url=payload.webpage_url,
            title=payload.title,
            artist=payload.artist,
            proxy=settings.get("proxy", ""),
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except TrackUnavailableError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/downloads")
async def api_list_downloads() -> dict[str, Any]:
    return {"files": list_downloaded_files()}


@app.get("/api/playlists")
async def api_list_playlists() -> dict[str, Any]:
    return {"playlists": db.list_playlists()}


@app.post("/api/playlists")
async def api_create_playlist(payload: PlaylistCreate) -> dict[str, Any]:
    try:
        return db.create_playlist(payload.name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.delete("/api/playlists/{playlist_id}")
async def api_delete_playlist(playlist_id: int) -> dict[str, bool]:
    deleted = db.delete_playlist(playlist_id)
    if not deleted:
        raise HTTPException(status_code=404, detail="Плейлист не найден.")
    return {"deleted": True}


@app.get("/api/playlists/{playlist_id}/tracks")
async def api_get_playlist_tracks(playlist_id: int) -> dict[str, Any]:
    return {"tracks": db.get_playlist_tracks(playlist_id)}


@app.post("/api/playlists/{playlist_id}/tracks")
async def api_add_track_to_playlist(playlist_id: int, track: TrackPayload) -> dict[str, bool]:
    tr_dict = track.model_dump()
    added = db.add_track_to_playlist(playlist_id, tr_dict)
    if added:
        prepare_tracks_in_background([tr_dict], with_ai_karaoke=False)
    return {"added": added}


@app.delete("/api/playlists/{playlist_id}/tracks/{track_id:path}")
async def api_remove_track_from_playlist(playlist_id: int, track_id: str) -> dict[str, bool]:
    removed = db.remove_track_from_playlist(playlist_id, track_id)
    return {"removed": removed}


@app.post("/api/playlists/from-tracks")
async def api_create_playlist_from_tracks(payload: SavePlaylistFromTracksRequest) -> dict[str, Any]:
    try:
        pl = db.create_playlist(payload.name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    added_tracks: list[dict[str, Any]] = []
    for tr in payload.tracks:
        tr_dict = tr.model_dump()
        if db.add_track_to_playlist(pl["id"], tr_dict):
            added_tracks.append(tr_dict)
    if added_tracks:
        prepare_tracks_in_background(added_tracks, with_ai_karaoke=False)
    pl["track_count"] = len(added_tracks)
    return pl


@app.get("/api/sync/info")
async def api_sync_info() -> dict[str, Any]:
    return get_sync_overview()


class ToggleLanRequest(BaseModel):
    enabled: bool


@app.post("/api/sync/toggle-lan")
async def api_sync_toggle_lan(payload: ToggleLanRequest) -> dict[str, Any]:
    db.set_setting("lan_sync_enabled", "1" if payload.enabled else "0")
    if _LAN_SERVER_CONTROLLER is not None:
        _LAN_SERVER_CONTROLLER(payload.enabled)
    return get_sync_overview()


@app.post("/api/sync/rotate-token")
async def api_sync_rotate_token() -> dict[str, Any]:
    new_token = db.rotate_sync_token()
    info = get_sync_overview()
    info["sync_token"] = new_token
    return info


@app.get("/api/sync/manifest")
async def api_sync_manifest() -> dict[str, Any]:
    return build_sync_manifest()


@app.get("/api/sync/qr")
async def api_sync_qr() -> Response:
    info = get_sync_overview()
    svg = generate_qr_svg(info["mobile_url"])
    return Response(content=svg, media_type="image/svg+xml")


@app.get("/api/sync/apk")
async def api_download_apk() -> FileResponse:
    apk_path = BUNDLE_DIR / "dist" / "Pulse.apk"
    if not apk_path.exists():
        raise HTTPException(status_code=404, detail="Файл Pulse.apk не найден.")
    return FileResponse(
        apk_path,
        media_type="application/vnd.android.package-archive",
        filename="Pulse.apk",
    )


@app.get("/api/sync/file/{file_type}/{filename}")
async def api_sync_file(file_type: str, filename: str) -> FileResponse:
    if file_type == "audio":
        path = _safe_resolve_under(OFFLINE_AUDIO_DIR, filename)
        if not path.exists():
            path = _safe_resolve_under(OFFLINE_CACHE_DIR, filename)
        if not path.exists():
            raise HTTPException(status_code=404, detail="Аудиофайл не найден.")
        return FileResponse(path, media_type="audio/mpeg", headers={"Accept-Ranges": "bytes"})
    if file_type == "covers":
        path = _safe_resolve_under(OFFLINE_COVERS_DIR, filename)
        if not path.exists():
            raise HTTPException(status_code=404, detail="Обложка не найдена.")
        return FileResponse(path, media_type="image/jpeg")
    raise HTTPException(status_code=400, detail="Недопустимый тип файла (ожидается audio или covers).")


@app.post("/api/sync/prepare/{playlist_id}")
async def api_sync_prepare_playlist(
    playlist_id: int,
    payload: PreparePlaylistRequest | None = None,
) -> dict[str, Any]:
    with_ai = payload.with_ai_karaoke if payload is not None else True
    return start_prepare_playlist(playlist_id, with_ai_karaoke=with_ai)


@app.get("/api/sync/prepare/status")
async def api_sync_prepare_status() -> dict[str, Any]:
    return get_prepare_status()


@app.get("/api/sync/playlists/{playlist_id}/bundle")
async def api_sync_playlist_bundle(playlist_id: int) -> dict[str, Any]:
    bundle = get_playlist_sync_bundle(playlist_id)
    if not bundle:
        raise HTTPException(status_code=404, detail="Плейлист не найден.")
    return bundle


@app.get("/api/offline/audio/{filename}")
async def api_offline_audio(filename: str) -> FileResponse:
    path = _safe_resolve_under(OFFLINE_CACHE_DIR, filename)
    if not path.exists():
        raise HTTPException(status_code=404, detail="Офлайн-аудиофайл не найден.")
    return FileResponse(path, media_type="audio/mpeg", headers={"Accept-Ranges": "bytes"})


@app.get("/api/tracks/{track_id:path}/playlists")
async def api_track_playlists(track_id: str) -> dict[str, Any]:
    return {"playlist_ids": db.get_track_playlist_ids(track_id)}


@app.get("/api/reactions")
async def api_get_reactions() -> dict[str, Any]:
    return {"reactions": db.get_all_reactions()}


@app.post("/api/tracks/reaction")
async def api_set_track_reaction(payload: TrackReactionRequest) -> dict[str, Any]:
    track_dict = payload.track.model_dump()
    res = db.set_track_reaction(track_dict, payload.reaction)
    if payload.reaction == 1 and track_dict.get("webpage_url"):
        prepare_tracks_in_background([track_dict], with_ai_karaoke=False)
    return res


@app.post("/api/tracks/event")
async def api_record_track_event(payload: TrackEventRequest) -> dict[str, Any]:
    return db.record_track_event(payload.track.model_dump(), payload.event)


@app.post("/api/wave/next")
async def api_wave_next(payload: WaveNextRequest) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        return await generate_wave_batch(
            mood=payload.mood,
            count=payload.count,
            exclude_ids=payload.exclude_ids,
            model=payload.model,
            proxy=settings.get("proxy", ""),
            prefetch=True,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Ошибка «Моей волны»: {exc}") from exc


@app.post("/api/wave/prepare-offline")
async def api_wave_prepare_offline(payload: WaveOfflinePrepareRequest) -> dict[str, Any]:
    try:
        return await prepare_offline_wave_pool(
            mood=payload.mood,
            target_count=payload.count,
            played_ids=payload.played_ids,
            replace_all=payload.replace_all,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Ошибка подготовки офлайн-волны: {exc}") from exc


@app.post("/api/sync/feedback")
async def api_sync_feedback(payload: SyncFeedbackRequest) -> dict[str, Any]:
    """Принимает офлайн-реакции и прослушивания с Android и обновляет пул 'My Wave Offline'."""
    for item in payload.reactions:
        if item.get("id"):
            db.set_track_reaction(item, int(item.get("reaction") or 0))
    for ev in payload.events:
        if ev.get("id") and ev.get("event") in ("play", "skip"):
            db.record_track_event(ev, str(ev["event"]))

    replaced = None
    if payload.played_wave_ids:
        try:
            replaced = await prepare_offline_wave_pool(
                mood="any",
                target_count=20,
                played_ids=payload.played_wave_ids,
                replace_all=False,
            )
        except Exception:
            replaced = None

    return {"ok": True, "wave_refresh": replaced}


@app.get("/api/hub/list")
async def api_hub_list(q: str = Query(""), limit: int = Query(50, ge=1, le=100)) -> dict[str, Any]:
    settings = db.get_settings()
    hub_url = settings.get("community_hub_url", "").strip().rstrip("/")
    if not hub_url:
        return {"tracks": [], "total": 0}
    proxy = settings.get("proxy", "").strip()
    client_kwargs: dict[str, Any] = {"timeout": 8.0, "follow_redirects": True}
    if proxy:
        client_kwargs["proxy"] = proxy
    try:
        async with httpx.AsyncClient(**client_kwargs) as client:
            resp = await client.get(f"{hub_url}/api/hub/list", params={"q": q, "limit": limit})
            if resp.status_code != 200:
                return {"tracks": [], "total": 0}
            data = resp.json()
    except Exception:
        return {"tracks": [], "total": 0}

    out: list[dict[str, Any]] = []
    for item in data.get("tracks") or []:
        tid = str(item.get("track_id") or "")
        source = "youtube"
        webpage_url = ""
        thumb = ""
        if tid.startswith("youtube:"):
            vid = tid.split(":", 1)[1]
            webpage_url = f"https://www.youtube.com/watch?v={vid}"
            thumb = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
        elif tid.startswith("soundcloud:"):
            source = "soundcloud"
        out.append(
            {
                "id": tid,
                "source": source,
                "title": str(item.get("title") or "Без названия"),
                "artist": str(item.get("artist") or ""),
                "duration": int(item.get("duration") or 0),
                "thumbnail": thumb,
                "webpage_url": webpage_url,
                "votes_up": int(item.get("votes_up") or 0),
                "verified": bool(item.get("verified")),
            }
        )
    return {"tracks": out, "total": len(out)}


@app.get("/api/hub/lyrics/{track_id:path}")
async def api_hub_get_lyrics_proxy(track_id: str) -> dict[str, Any]:
    """Проксирует запрос караоке с Community Hub (для Android по Wi-Fi без VPN)."""
    settings = db.get_settings()
    hub_url = settings.get("community_hub_url", "").strip().rstrip("/")
    if not hub_url:
        raise HTTPException(status_code=404, detail="Hub URL не задан.")
    proxy = settings.get("proxy", "").strip()
    client_kwargs: dict[str, Any] = {"timeout": 8.0, "follow_redirects": True}
    if proxy:
        client_kwargs["proxy"] = proxy
    try:
        async with httpx.AsyncClient(**client_kwargs) as client:
            resp = await client.get(f"{hub_url}/api/hub/lyrics/{track_id}")
            if resp.status_code != 200:
                raise HTTPException(status_code=resp.status_code, detail="Караоке не найдено в Hub.")
            return resp.json()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Нет связи с Community Hub.") from exc


class PrepareSingleTrackRequest(BaseModel):
    id: str = Field(..., min_length=3, max_length=120)
    title: str = Field(..., min_length=1, max_length=250)
    artist: str = Field(default="", max_length=200)
    duration: int = Field(default=0, ge=0, le=7200)
    webpage_url: str = Field(default="")
    thumbnail: str = Field(default="")


@app.post("/api/sync/prepare-track")
async def api_sync_prepare_track(payload: PrepareSingleTrackRequest) -> dict[str, Any]:
    """Подготавливает 1 трек (MP3 + обложка) для мгновенного сохранения в офлайн на Android."""
    from backend.offline_sync_service import (
        _prepare_single_track_sync,
        is_cover_prepared,
        is_track_prepared,
        safe_audio_filename,
        safe_cover_filename,
    )

    tid = payload.id.strip()
    webpage_url = payload.webpage_url.strip()
    thumb = payload.thumbnail.strip()
    source = "youtube"
    if tid.startswith("youtube:"):
        vid = tid.split(":", 1)[1]
        if not webpage_url:
            webpage_url = f"https://www.youtube.com/watch?v={vid}"
        if not thumb:
            thumb = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    elif tid.startswith("soundcloud:"):
        source = "soundcloud"

    if not webpage_url:
        raise HTTPException(status_code=400, detail="Не удалось определить ссылку на трек.")

    tr = {
        "id": tid,
        "source": source,
        "title": payload.title.strip(),
        "artist": payload.artist.strip(),
        "duration": payload.duration,
        "thumbnail": thumb,
        "webpage_url": webpage_url,
    }
    try:
        await asyncio.to_thread(_prepare_single_track_sync, tr, with_ai_karaoke=False)
    except Exception as exc:
        raise HTTPException(status_code=502, detail="Не удалось подготовить аудиофайл.") from exc

    if not is_track_prepared(tid):
        raise HTTPException(status_code=502, detail="Аудиофайл не был сохранён.")

    return {
        "ok": True,
        "id": tid,
        "audio_url": f"/api/sync/file/audio/{safe_audio_filename(tid)}",
        "cover_url": f"/api/sync/file/covers/{safe_cover_filename(tid)}" if is_cover_prepared(tid) else None,
    }


@app.post("/api/lyrics/hub/vote")
async def api_hub_vote(payload: HubVoteRequest) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        return await asyncio.to_thread(
            vote_on_community_hub,
            hub_url=settings.get("community_hub_url", ""),
            track_id=payload.track_id,
            vote=payload.vote,
            offset_sec=payload.offset_sec,
            proxy=settings.get("proxy", ""),
        )
    except LyricsNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except LyricsNetworkError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.get("/api/ollama/models")
async def api_ollama_models() -> dict[str, Any]:
    settings = db.get_settings()
    models = await list_ollama_models(settings.get("ollama_url", "http://localhost:11434"))
    return {"models": models, "active": get_active_ai_info()}


@app.post("/api/ollama/pull")
async def api_ollama_pull(payload: OllamaPullRequest) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        return start_ollama_pull(settings.get("ollama_url", "http://localhost:11434"), payload.model)
    except LLMError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/ollama/pull/status")
async def api_ollama_pull_status() -> dict[str, Any]:
    return get_pull_status()


@app.post("/api/ai/test")
async def api_ai_test() -> dict[str, Any]:
    try:
        _, label = await chat_json(
            system_prompt='Верни JSON: {"ok": true}',
            user_prompt="ping",
            temperature=0.0,
            timeout=25.0,
        )
        return {"ok": True, "model": label}
    except LLMError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@app.get("/api/stats/taste")
async def api_stats_taste() -> dict[str, Any]:
    return db.get_taste_stats()


@app.post("/api/radio/auto")
async def api_auto_radio(payload: AutoRadioRequest) -> dict[str, Any]:
    """Умное продолжение очереди (Auto-Radio): подбирает похожие треки, когда очередь заканчивается."""
    settings = db.get_settings()
    query = f"{payload.artist} {payload.title}".strip()
    if not query:
        return {"tracks": []}
    profile = db.get_taste_profile()
    blocked = set(profile["disliked_ids"]) | set(payload.exclude_ids or [])
    try:
        res = await search_similar_tracks(query=query, limit=12, proxy=settings.get("proxy", ""))
        fresh = [t for t in (res.get("tracks") or []) if t["id"] not in blocked][:6]
        return {"tracks": fresh, "seed_title": res.get("seed_title", query)}
    except Exception:
        return {"tracks": []}


@app.post("/api/playlists/import")
async def api_import_playlist(payload: PlaylistImportRequest) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        imported = await import_playlist_by_url(payload.url, proxy=settings.get("proxy", ""))
    except TrackUnavailableError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    pl_name = (payload.name or imported["title"] or "Импортированный плейлист").strip()[:80]
    pl = db.get_or_create_playlist(pl_name)
    added = 0
    for tr in imported["tracks"]:
        if db.add_track_to_playlist(int(pl["id"]), tr):
            added += 1
    if imported["tracks"]:
        prepare_tracks_in_background(imported["tracks"], with_ai_karaoke=False)
    return {
        "playlist": pl,
        "added_count": added,
        "total_count": len(imported["tracks"]),
    }


@app.post("/api/lyrics/translate")
async def api_translate_lyrics(payload: LyricsTranslateRequest) -> dict[str, Any]:
    settings = db.get_settings()
    try:
        translations = await translate_lyrics_lines(
            lines=payload.lines,
            ollama_url=settings.get("ollama_url", "http://localhost:11434"),
            model=settings.get("ollama_model", "qwen3-vl:8b-instruct"),
        )
        return {"translations": translations}
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Не удалось перевести текст через Ollama: {exc}") from exc


@app.post("/api/system/now-playing")
async def api_system_now_playing(payload: NowPlayingPresenceRequest) -> dict[str, Any]:
    update_discord_presence(
        title=payload.title,
        artist=payload.artist,
        duration=payload.duration,
        position=payload.position,
        playing=payload.playing,
        thumbnail=payload.thumbnail,
    )
    return {"ok": True}


@app.post("/api/system/window-mode")
async def api_system_window_mode(payload: WindowModeRequest) -> dict[str, Any]:
    mini = set_window_mini_mode(payload.mini)
    return {"mini": mini}


_GPU_INFO_CACHE: dict[str, Any] | None = None


def _detect_gpu_info() -> dict[str, Any]:
    global _GPU_INFO_CACHE
    if _GPU_INFO_CACHE is not None:
        return _GPU_INFO_CACHE

    import subprocess

    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    gpu_name = ""
    gpu_vendor = "unknown"
    vram_mb = 0

    # 1. Быстрая проверка NVIDIA через nvidia-smi
    try:
        res = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
            capture_output=True,
            text=True,
            timeout=3,
            creationflags=creationflags,
        )
        if res.returncode == 0 and res.stdout.strip():
            line = res.stdout.strip().splitlines()[0]
            parts = [p.strip() for p in line.split(",")]
            if parts:
                gpu_name = parts[0]
                gpu_vendor = "nvidia"
            if len(parts) > 1 and parts[1].isdigit():
                vram_mb = int(parts[1])
    except Exception:
        pass

    # 2. Fallback через Windows WMI (AMD / Intel / NVIDIA без nvidia-smi)
    if not gpu_name:
        try:
            res = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join '|'",
                ],
                capture_output=True,
                text=True,
                timeout=4,
                creationflags=creationflags,
            )
            if res.returncode == 0 and res.stdout.strip():
                names = [n.strip() for n in res.stdout.strip().split("|") if n.strip()]
                # Предпочитаем дискретную карту (NVIDIA/AMD/Arc), а не базовый адаптер
                preferred = next(
                    (n for n in names if any(k in n.lower() for k in ("nvidia", "geforce", "rtx", "gtx", "quadro"))),
                    None,
                )
                if not preferred:
                    preferred = next(
                        (n for n in names if any(k in n.lower() for k in ("radeon", "amd", "arc"))),
                        names[0] if names else "",
                    )
                gpu_name = preferred or ""
                low = gpu_name.lower()
                if any(k in low for k in ("nvidia", "geforce", "rtx", "gtx", "quadro")):
                    gpu_vendor = "nvidia"
                elif any(k in low for k in ("amd", "radeon")):
                    gpu_vendor = "amd"
                elif "intel" in low:
                    gpu_vendor = "intel"
        except Exception:
            pass

    _GPU_INFO_CACHE = {
        "gpu_name": gpu_name or "Unknown GPU",
        "gpu_vendor": gpu_vendor,
        "vram_mb": vram_mb,
        "cuda_recommended": gpu_vendor == "nvidia",
    }
    return _GPU_INFO_CACHE


@app.get("/api/system/gpu-karaoke-status")
async def api_gpu_karaoke_status() -> dict[str, Any]:
    is_frozen = bool(getattr(sys, "frozen", False))
    installed = False
    if not is_frozen:
        try:
            import stable_whisper  # noqa: F401
            installed = True
        except Exception:
            installed = False
    weights_ok = (BUNDLE_DIR / "dist" / "models" / "faster-whisper-small" / "model.bin").exists()
    gpu = await asyncio.to_thread(_detect_gpu_info)
    prompt_seen = db.get_setting("gpu_onboarding_seen", "0") == "1"
    return {
        "is_frozen": is_frozen,
        "releases_url": "https://github.com/gavasikk667/pulse-ai-player/releases/latest",
        "installed": installed,
        "weights_ready": weights_ok,
        "prompt_seen": prompt_seen,
        **gpu,
    }


@app.post("/api/system/gpu-onboarding-dismiss")
async def api_gpu_onboarding_dismiss() -> dict[str, Any]:
    db.set_setting("gpu_onboarding_seen", "1")
    return {"ok": True}


@app.post("/api/system/install-gpu-karaoke")
async def api_install_gpu_karaoke() -> dict[str, Any]:
    releases_url = "https://github.com/gavasikk667/pulse-ai-player/releases/latest"
    if getattr(sys, "frozen", False):
        return {
            "started": False,
            "is_frozen": True,
            "releases_url": releases_url,
            "message": "Локальное ИИ-караоке на GPU доступно в полной версии (Pulse-Windows.zip). В этой версии таймкоды берутся из Community Hub и LRCLIB.",
        }
    bat = BUNDLE_DIR / "install_gpu_karaoke.bat"
    if not bat.is_file():
        return {
            "started": False,
            "is_frozen": True,
            "releases_url": releases_url,
            "message": "Локальное ИИ-караоке на GPU доступно в полной версии (Pulse-Windows.zip). В этой версии таймкоды берутся из Community Hub и LRCLIB.",
        }
    import subprocess

    subprocess.Popen(["cmd.exe", "/c", "start", "", str(bat)], cwd=str(BUNDLE_DIR))
    return {"started": True, "is_frozen": False}


@app.get("/api/system/commands")
async def api_system_commands() -> StreamingResponse:
    """SSE-поток мгновенных команд от глобальных хоткеев и системного трея Windows."""
    return StreamingResponse(
        subscribe_commands(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/favicon.ico")
async def favicon() -> FileResponse:
    icon_path = BUNDLE_DIR / "pulse.ico"
    if not icon_path.exists():
        raise HTTPException(status_code=404, detail="Favicon not found.")
    return FileResponse(icon_path, media_type="image/x-icon")


app.mount("/static", StaticFiles(directory=str(FRONTEND_DIR)), name="static")
