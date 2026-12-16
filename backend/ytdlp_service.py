from __future__ import annotations

import asyncio
import os
import re
import shutil
import socket
import sys
import time
import winreg
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote_plus, urlparse

import httpx
import yt_dlp

if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent.parent
DOWNLOADS_DIR = BASE_DIR / "downloads"

_STREAM_CACHE: dict[str, dict[str, Any]] = {}
_CACHE_TTL_SECONDS = 1200

MIME_BY_EXT: dict[str, str] = {
    "webm": "audio/webm",
    "opus": "audio/webm",
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "mp3": "audio/mpeg",
    "ogg": "audio/ogg",
    "wav": "audio/wav",
}

PIPED_INSTANCES: list[str] = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee",
]


class TrackUnavailableError(Exception):
    """Исключение для недоступного трека или ошибки извлечения потока."""


def detect_local_proxies() -> list[dict[str, str]]:
    """Ищет активный системный прокси Windows и локальные прокси-порты (VPN/Clash/v2rayN/Nekoray)."""
    found: list[dict[str, str]] = []
    seen: set[str] = set()

    # 1. Проверяем системный прокси Windows из реестра
    try:
        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ) as key:
            enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
            server, _ = winreg.QueryValueEx(key, "ProxyServer")
            if enabled and server:
                raw = str(server).strip()
                if "://" not in raw:
                    raw = f"http://{raw}"
                if raw not in seen:
                    seen.add(raw)
                    found.append({"url": raw, "label": f"Системный прокси Windows ({raw})"})
    except Exception:
        pass

    # 2. Проверяем стандартные локальные порты популярных прокси-клиентов
    candidates = [
        ("http://127.0.0.1:10809", "v2rayN HTTP (10809)"),
        ("socks5://127.0.0.1:10808", "v2rayN SOCKS5 (10808)"),
        ("http://127.0.0.1:7890", "Clash / Mihomo (7890)"),
        ("socks5://127.0.0.1:2080", "Nekoray / Nekobox SOCKS5 (2080)"),
        ("http://127.0.0.1:2081", "Nekoray / Nekobox HTTP (2081)"),
        ("socks5://127.0.0.1:1080", "Локальный SOCKS5 (1080)"),
        ("http://127.0.0.1:8080", "Локальный HTTP (8080)"),
    ]
    for url, label in candidates:
        parsed = urlparse(url)
        port = parsed.port
        if not port or url in seen:
            continue
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(0.15)
            if sock.connect_ex(("127.0.0.1", port)) == 0:
                seen.add(url)
                found.append({"url": url, "label": label})

    return found


def _base_ydl_opts(proxy: str = "") -> dict[str, Any]:
    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "nocheckcertificate": True,
        "socket_timeout": 15,
        "retries": 2,
    }
    if proxy and proxy.strip():
        opts["proxy"] = proxy.strip()
    return opts


def _extract_youtube_id(webpage_url: str) -> str | None:
    parsed = urlparse(webpage_url)
    if "youtu.be" in parsed.netloc:
        return parsed.path.lstrip("/") or None
    if "youtube.com" in parsed.netloc:
        qs = parse_qs(parsed.query)
        if "v" in qs and qs["v"]:
            return qs["v"][0]
    return None


def _upgrade_thumbnail_url(url: str) -> str:
    if not url:
        return ""
    # YouTube Music / Googleusercontent: поднимаем с w120-h120 до w1000-h1000
    if "googleusercontent.com" in url:
        return re.sub(r"=w\d+-h\d+", "=w1000-h1000", url)
    # SoundCloud: поднимаем с -large (100x100) до -t500x500 (500x500)
    if "sndcdn.com" in url:
        return re.sub(r"-(?:large|t200x200|t300x300)\.", "-t500x500.", url)
    return url


def _pick_thumbnail(entry: dict[str, Any], source: str, track_id: str) -> str:
    thumbs = entry.get("thumbnails")
    if isinstance(thumbs, list) and thumbs:
        # Выбираем самую крупную доступную обложку по ширине
        best_url = ""
        best_w = -1
        for item in thumbs:
            if isinstance(item, dict) and item.get("url"):
                w = int(item.get("width") or 0)
                if w >= best_w:
                    best_w = w
                    best_url = str(item["url"])
        if best_url:
            return _upgrade_thumbnail_url(best_url)
    thumb = entry.get("thumbnail")
    if thumb:
        return _upgrade_thumbnail_url(str(thumb))
    if source == "youtube" and track_id:
        return f"https://i.ytimg.com/vi/{track_id}/sddefault.jpg"
    return ""


_NON_MUSIC_KEYWORDS = (
    "вдудь",
    "интервью",
    "подкаст",
    "podcast",
    "interview",
    "реакция",
    "реакц",
    "reaction",
    "reacts",
    "слушаем вместе",
    "слушает ",
    "смотрит ",
    "братишкин",
    "нарезки",
    "нарезка",
    "стрим",
    "разбор",
    "обзор",
    "мнение о",
    "тир лист",
    "tier list",
    "новичок года",
    "choosing an album",
    "риса за творчество",
    "фломастер",
    "тшс",
    "шумные соседи",
    "трейлер",
    "trailer",
    "тизер",
    "teaser",
    "подписчики",
    "атакуют",
    "пранк",
    "челлендж",
    "влог",
    "vlog",
    "румтур",
    "room tour",
    "распаковка",
    "прикол",
    "выпуск",
    "разоблачение",
    "конфликт",
    "скандал",
    "behind the scenes",
    "making of",
    "#shorts",
    "gameplay",
    "прохождение",
    "cs go",
    "cs:go",
    "cs2 ",
    "highlights",
    "moments",
    "влог",
    "vlog",
    "новости",
    "эвакуация",
    "reveal",
    "unboxing",
    "сезон",
    "серия",
    "episode",
    "книг",
    "лекция",
    "травят",
    "рецепт",
    "фильм",
    "documentary",
    "плей лист",
    "плейлист лучших",
    "лучшие песни",
)


_YT_REUPLOADER_CHANNEL_KW = (
    "hypertunes",
    "7clouds",
    "unique vibes",
    "syrebralvibes",
    "shadow music",
    "vibe music",
    "superb lyrics",
    "chilltracks",
    "lyrics",
    "lyric video",
    "nightcore",
    "slowed",
    "sped up",
    "speed up",
    "bass boosted",
    "8d audio",
    "tiktok",
)


def _is_youtube_reuploader(title: str, artist: str, query_lower: str) -> bool:
    """Отсекает фейковые/перезалитые треки от ноунейм-каналов (только для YouTube, не SoundCloud)."""
    t_low = title.lower()
    a_low = artist.lower().strip()
    if a_low.endswith("- topic") or "vevo" in a_low:
        return False

    # 1. Известные каналы-перезаливщики и lyric-каналы
    if any(kw in a_low for kw in _YT_REUPLOADER_CHANNEL_KW):
        if not any(kw in query_lower for kw in _YT_REUPLOADER_CHANNEL_KW):
            return True

    # 2. В названии "(Lyrics)" / "[Lyrics]" и канал не совпадает с исполнителем из названия
    if re.search(r"[\(\[\|]\s*lyrics?\s*[\)\]\s]*$", t_low) or "(lyrics)" in t_low or "[lyrics]" in t_low:
        if "lyrics" not in query_lower:
            a_norm = re.sub(r"[^a-zа-яё0-9]+", "", a_low)
            t_norm = re.sub(r"[^a-zа-яё0-9]+", "", t_low)
            if a_norm and a_norm not in t_norm:
                return True

    # 3. Незапрошенные slowed / sped up / nightcore / cover / mashup / 8D перезаливы
    bootleg_tags = ("slowed", "sped up", "speed up", "nightcore", "8d audio", "mashup", "cover by", "кавер")
    for tag in bootleg_tags:
        if tag in t_low and tag not in query_lower:
            return True

    return False


def _normalize_entry(entry: dict[str, Any], source: str, raw_query: str = "") -> dict[str, Any] | None:
    if not entry:
        return None
    raw_id = str(entry.get("id") or "")
    webpage_url = str(entry.get("webpage_url") or entry.get("url") or "")
    ie_key = str(entry.get("ie_key") or "").lower()

    if source == "youtube":
        # Отсекаем YouTube-каналы, плейлисты и вкладки (их нельзя воспроизвести как трек)
        if ie_key and ie_key not in ("youtube", ""):
            return None
        if any(seg in webpage_url for seg in ("/channel/", "/@", "/c/", "/user/", "/playlist")):
            return None
        if not webpage_url.startswith("http"):
            if not raw_id or raw_id.startswith("UC"):
                return None
            webpage_url = f"https://www.youtube.com/watch?v={raw_id}"
    elif not webpage_url.startswith("http"):
        return None

    if not webpage_url:
        return None

    duration = int(entry.get("duration") or 0)
    # Отсекаем пустые записи (0:00), короткие шортсы (<25с) и длинные видео/стримы/сборники (>9 мин)
    q_lower = raw_query.lower()
    allow_long = any(w in q_lower for w in ("dj set", "техно-сет", "сет ", "микс ", "mix ", "1 hour", "час "))
    if duration <= 25:
        return None
    if not allow_long and duration > 540:
        return None
    if allow_long and duration > 5400:
        return None

    title = str(entry.get("title") or "Без названия").strip()
    artist = str(
        entry.get("artist")
        or entry.get("uploader")
        or entry.get("channel")
        or "Неизвестный исполнитель"
    ).strip()

    # Всегда отсекаем реакции, стримы, разборы, обзоры и нарезки (проверяем И название, И канал!)
    combined_lower = f"{title} {artist}".lower()
    if any(bad in combined_lower for bad in _NON_MUSIC_KEYWORDS):
        if not any(bad in q_lower for bad in _NON_MUSIC_KEYWORDS):
            return None

    # Только для YouTube: убираем перезаливы от ноунейм-каналов (HyperTunes, lyric-каналы, бутлеги)
    if source == "youtube" and _is_youtube_reuploader(title, artist, q_lower):
        return None
    track_id = f"{source}:{raw_id}" if raw_id else f"{source}:{abs(hash(webpage_url))}"

    return {
        "id": track_id,
        "source": source,
        "title": title,
        "artist": artist,
        "duration": duration,
        "thumbnail": _pick_thumbnail(entry, source, raw_id),
        "webpage_url": webpage_url,
    }


def _search_sync(query: str, source: str, limit: int, proxy: str) -> list[dict[str, Any]]:
    prefix = "ytsearch" if source == "youtube" else "scsearch"
    # Берём с запасом, чтобы после фильтрации каналов и интервью осталось нужное число треков
    fetch_limit = min(25, max(limit + 6, limit * 2)) if source == "youtube" else limit
    search_expr = f"{prefix}{fetch_limit}:{query}"

    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            "extract_flat": "in_playlist",
            "skip_download": True,
            "ignoreerrors": True,
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(search_expr, download=False)
    except Exception as exc:
        raise TrackUnavailableError(f"Ошибка поиска ({source}): {exc}") from exc

    entries = info.get("entries") if isinstance(info, dict) else []
    candidates: list[dict[str, Any]] = []
    for entry in entries or []:
        normalized = _normalize_entry(entry, source, raw_query=query)
        if normalized:
            candidates.append(normalized)

    q_low = query.lower()
    wants_live = any(k in q_low for k in ("live", "лайв", "концерт", "concert", "acoustic"))

    def _music_rank_score(tr: dict[str, Any]) -> int:
        title_raw = str(tr.get("title") or "")
        title_l = title_raw.lower()
        artist_l = str(tr.get("artist") or "").lower().strip()
        score = 0
        # Официальные авто-каналы YouTube Music (- Topic) и VEVO всегда в приоритете
        if artist_l.endswith("- topic") or "vevo" in artist_l:
            score += 12
        # Если имя канала совпадает с артистом в названии или запросе — это оригинальный автор
        a_norm = re.sub(r"[^a-zа-яё0-9]+", "", artist_l.replace("- topic", ""))
        t_norm = re.sub(r"[^a-zа-яё0-9]+", "", title_l)
        q_norm = re.sub(r"[^a-zа-яё0-9]+", "", q_low)
        if a_norm and len(a_norm) >= 3 and (a_norm in t_norm or a_norm in q_norm):
            score += 8
        elif " - " in title_raw or " — " in title_raw or " – " in title_raw:
            # В названии «Артист - Трек», но канал-заливщик вообще не совпадает с артистом -> понижаем ноунейм-перезалив
            if not artist_l.endswith("- topic") and "vevo" not in artist_l:
                score -= 7
        if any(k in title_l for k in ("official audio", "official video", "official music video", "visualizer")):
            score += 4
        if " - " in title_raw or " — " in title_raw or " – " in title_raw:
            score += 1
        else:
            letters = [c for c in title_raw if c.isalpha()]
            if len(letters) >= 12 and all(c.isupper() for c in letters):
                score -= 4
        if not wants_live and any(k in title_l for k in ("live in", "live at", "концерт", "выступление", "лайф 20")):
            score -= 3
        return score

    if source == "youtube" and len(candidates) > 1:
        candidates.sort(key=_music_rank_score, reverse=True)
    return candidates[:limit]


def _relevance_score(track: dict[str, Any], query: str) -> int:
    haystack = f"{track.get('title', '')} {track.get('artist', '')}".lower()
    words = [w for w in re.split(r"[\s\-_,.;:!?/\\()\[\]\"']+", query.lower()) if len(w) >= 2]
    if not words:
        return 0
    score = 0
    for w in words:
        if w in haystack:
            score += 3
        elif len(w) >= 4 and w[:4] in haystack:
            score += 1
    return score


async def search_tracks(
    query: str,
    source: str = "youtube",
    limit: int = 10,
    proxy: str = "",
) -> list[dict[str, Any]]:
    clean_query = query.strip()
    if not clean_query:
        return []

    if source == "all":
        yt_task = asyncio.to_thread(_search_sync, clean_query, "youtube", limit, proxy)
        sc_task = asyncio.to_thread(_search_sync, clean_query, "soundcloud", limit, proxy)
        yt_res, sc_res = await asyncio.gather(yt_task, sc_task, return_exceptions=True)

        yt_list = yt_res if isinstance(yt_res, list) else []
        sc_list = sc_res if isinstance(sc_res, list) else []

        if not yt_list and not sc_list:
            errors = [str(r) for r in (yt_res, sc_res) if isinstance(r, Exception)]
            if errors:
                raise TrackUnavailableError(" | ".join(errors))

        combined = yt_list + sc_list
        scored = [(_relevance_score(t, clean_query), idx, t) for idx, t in enumerate(combined)]
        scored.sort(key=lambda x: (-x[0], x[1]))

        # Если есть релевантные совпадения — скрываем полностью случайный мусор с 0 совпадений
        matched = [t for s, _, t in scored if s > 0]
        if matched:
            return matched[: limit * 2]
        return [t for _, _, t in scored[: limit * 2]]

    if source not in ("youtube", "soundcloud"):
        source = "youtube"

    items = await asyncio.to_thread(_search_sync, clean_query, source, limit, proxy)
    scored = [(_relevance_score(t, clean_query), idx, t) for idx, t in enumerate(items)]
    scored.sort(key=lambda x: (-x[0], x[1]))
    return [t for _, _, t in scored]


def _search_album_sync(query: str, proxy: str = "") -> dict[str, Any]:
    """Ищет YouTube-плейлист альбома (включая официальные OLAK5uy_ и Full Album) и возвращает все его треки."""
    clean_q = query.strip()
    if not clean_q:
        return {"album_title": "", "tracks": []}

    # sp=EgIQAw%3D%3D — фильтр YouTube "Только плейлисты"
    search_url = f"https://www.youtube.com/results?search_query={quote_plus(clean_q)}&sp=EgIQAw%253D%253D"
    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            "extract_flat": True,
            "skip_download": True,
            "ignoreerrors": True,
            "playlistend": 8,
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(search_url, download=False)
            entries = [e for e in (info.get("entries") or []) if isinstance(e, dict) and e.get("url")]
            if not entries:
                return {"album_title": "", "tracks": []}

            q_words = [w for w in re.split(r"[\s\-_,.;:!?/\\()\[\]\"']+", clean_q.lower()) if len(w) >= 2]

            def score_playlist(pl: dict[str, Any]) -> int:
                title = str(pl.get("title") or "").lower()
                pl_id = str(pl.get("id") or "")
                sc = 0
                for w in q_words:
                    if w in title:
                        sc += 4
                    elif len(w) >= 4 and w[:4] in title:
                        sc += 2
                if pl_id.startswith("OLAK5uy_"):
                    sc += 5
                if any(k in title for k in ("album", "альбом", "ep", "full")):
                    sc += 3
                return sc

            entries.sort(key=score_playlist, reverse=True)
            best_pl = entries[0]
            if score_playlist(best_pl) <= 0:
                return {"album_title": "", "tracks": []}

            pl_opts = _base_ydl_opts(proxy)
            pl_opts.update(
                {
                    "extract_flat": "in_playlist",
                    "skip_download": True,
                    "ignoreerrors": True,
                    "playlistend": 40,
                }
            )
            with yt_dlp.YoutubeDL(pl_opts) as ydl_pl:
                pl_info = ydl_pl.extract_info(best_pl["url"], download=False)
    except Exception as exc:
        raise TrackUnavailableError(f"Ошибка поиска альбома: {exc}") from exc

    album_title = str((pl_info or {}).get("title") or best_pl.get("title") or clean_q)
    tracks: list[dict[str, Any]] = []
    for entry in (pl_info or {}).get("entries") or []:
        norm = _normalize_entry(entry, "youtube", raw_query=clean_q)
        if norm:
            tracks.append(norm)
    return {"album_title": album_title, "tracks": tracks}


async def search_album_tracks(query: str, proxy: str = "") -> dict[str, Any]:
    return await asyncio.to_thread(_search_album_sync, query, proxy)


def _search_similar_sync(query: str, limit: int = 12, proxy: str = "") -> dict[str, Any]:
    """Строит подборку похожих треков через официальный YouTube Radio Mix (list=RD...) от трека-источника."""
    clean_q = query.strip()
    if not clean_q:
        return {"seed_title": "", "tracks": []}

    has_cyrillic = bool(re.search(r"[а-яА-ЯёЁ]", clean_q))
    seed_query = f"{clean_q} трек" if has_cyrillic else f"{clean_q} song"

    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            "extract_flat": "in_playlist",
            "skip_download": True,
            "ignoreerrors": True,
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            search_info = ydl.extract_info(f"ytsearch6:{seed_query}", download=False)
            entries = [e for e in (search_info.get("entries") or []) if isinstance(e, dict) and e.get("id")]
            if not entries:
                search_info = ydl.extract_info(f"ytsearch6:{clean_q}", download=False)
                entries = [e for e in (search_info.get("entries") or []) if isinstance(e, dict) and e.get("id")]
            if not entries:
                return {"seed_title": "", "tracks": []}

            # Выбираем лучший сид-трек (предпочитаем обычный трек 1-7 мин, но подойдёт и видео альбома)
            seed_entry = None
            for e in entries:
                vid = str(e.get("id") or "")
                dur = int(e.get("duration") or 0)
                if vid and not vid.startswith("UC") and 45 <= dur <= 480:
                    title_l = str(e.get("title") or "").lower()
                    if not any(bad in title_l for bad in _NON_MUSIC_KEYWORDS):
                        seed_entry = e
                        break
            if not seed_entry:
                for e in entries:
                    vid = str(e.get("id") or "")
                    if vid and not vid.startswith("UC"):
                        seed_entry = e
                        break
            if not seed_entry:
                return {"seed_title": "", "tracks": []}

            seed_vid = str(seed_entry["id"])
            seed_title = str(seed_entry.get("title") or clean_q)
            seed_artist = str(seed_entry.get("uploader") or seed_entry.get("channel") or "").lower()
            seed_artist_core = re.sub(r"\s*-\s*topic$", "", seed_artist).strip()

            rd_opts = _base_ydl_opts(proxy)
            rd_opts.update(
                {
                    "extract_flat": "in_playlist",
                    "skip_download": True,
                    "ignoreerrors": True,
                    "playlistend": max(25, limit * 2 + 6),
                }
            )
            rd_url = f"https://www.youtube.com/watch?v={seed_vid}&list=RD{seed_vid}"
            with yt_dlp.YoutubeDL(rd_opts) as ydl_rd:
                rd_info = ydl_rd.extract_info(rd_url, download=False)
    except Exception as exc:
        raise TrackUnavailableError(f"Ошибка подбора похожих треков: {exc}") from exc

    same_artist: list[dict[str, Any]] = []
    other_artists: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for entry in (rd_info or {}).get("entries") or []:
        norm = _normalize_entry(entry, "youtube", raw_query=clean_q)
        if not norm or norm["id"] in seen_ids:
            continue
        # В радио-подборке отсекаем слишком длинные сборники (> 8 минут)
        if norm["duration"] > 480:
            continue
        seen_ids.add(norm["id"])

        haystack = f"{norm['artist']} {norm['title']}".lower()
        is_same = bool(seed_artist_core and len(seed_artist_core) >= 3 and seed_artist_core in haystack)
        if is_same:
            same_artist.append(norm)
        else:
            other_artists.append(norm)

    # Балансируем микс: берём до 3 треков самого исполнителя + максимум похожих артистов
    mixed: list[dict[str, Any]] = []
    mixed.extend(same_artist[:2])
    mixed.extend(other_artists[: max(0, limit - len(mixed))])
    if len(mixed) < limit:
        mixed.extend(same_artist[2 : 2 + (limit - len(mixed))])

    return {"seed_title": seed_title, "tracks": mixed[:limit]}


async def search_similar_tracks(query: str, limit: int = 12, proxy: str = "") -> dict[str, Any]:
    return await asyncio.to_thread(_search_similar_sync, query, limit, proxy)


def _has_strong_overlap(text: str, haystack: str) -> bool:
    stop = {"the", "and", "feat", "ft", "of", "in", "on", "to", "не", "на", "по", "за", "из", "от", "до", "что", "как", "без", "под", "для", "про", "это"}
    words = [w for w in re.split(r"[\s\-_,.;:!?/\\()\[\]\"']+", text.lower()) if len(w) >= 2 and w not in stop]
    if not words:
        return True
    h = haystack.lower()
    hits = sum(1 for w in words if (w in h or (len(w) >= 5 and w[:5] in h)))
    return hits >= max(1, (len(words) + 1) // 2)


def _search_mood_playlist_sync(query: str, limit: int = 12, proxy: str = "") -> dict[str, Any]:
    """Ищет на YouTube реальный разнообразный плейлист под настроение/жанр (отсекая спам-каналы одного автора)."""
    clean_q = query.strip()
    if not clean_q:
        return {"playlist_title": "", "tracks": []}

    search_url = f"https://www.youtube.com/results?search_query={quote_plus(clean_q)}&sp=EgIQAw%253D%253D"
    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            "extract_flat": True,
            "skip_download": True,
            "ignoreerrors": True,
            "playlistend": 5,
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(search_url, download=False)
            candidates = [e for e in (info.get("entries") or []) if isinstance(e, dict) and e.get("url")]
            if not candidates:
                return {"playlist_title": "", "tracks": []}

            best_tracks: list[dict[str, Any]] = []
            best_title = ""
            best_diversity = -1

            pl_opts = _base_ydl_opts(proxy)
            pl_opts.update(
                {
                    "extract_flat": "in_playlist",
                    "skip_download": True,
                    "ignoreerrors": True,
                    "playlistend": max(20, limit + 8),
                }
            )
            with yt_dlp.YoutubeDL(pl_opts) as ydl_pl:
                for pl in candidates[:3]:
                    try:
                        pl_info = ydl_pl.extract_info(pl["url"], download=False)
                    except Exception:
                        continue
                    tracks: list[dict[str, Any]] = []
                    seen_ids: set[str] = set()
                    uploaders: set[str] = set()
                    for entry in (pl_info or {}).get("entries") or []:
                        norm = _normalize_entry(entry, "youtube", raw_query=clean_q)
                        if not norm or norm["id"] in seen_ids or norm["duration"] > 480:
                            continue
                        seen_ids.add(norm["id"])
                        uploaders.add(norm["artist"].lower())
                        tracks.append(norm)
                        if len(tracks) >= limit:
                            break
                    if not tracks:
                        continue
                    diversity = len(uploaders)
                    if diversity > best_diversity:
                        best_diversity = diversity
                        best_tracks = tracks
                        best_title = str((pl_info or {}).get("title") or pl.get("title") or clean_q)
                        # Если уже нашли плейлист с >= 5 разными исполнителями — отлично, берём сразу
                        if diversity >= 5 and len(tracks) >= min(8, limit):
                            break
    except Exception:
        return {"playlist_title": "", "tracks": []}

    return {"playlist_title": best_title, "tracks": best_tracks[:limit]}


async def search_mood_playlist_tracks(query: str, limit: int = 12, proxy: str = "") -> dict[str, Any]:
    return await asyncio.to_thread(_search_mood_playlist_sync, query, limit, proxy)


def _import_playlist_by_url_sync(url: str, proxy: str = "") -> dict[str, Any]:
    """Импортирует все треки из публичного плейлиста YouTube или SoundCloud по прямой ссылке."""
    clean_url = url.strip()
    if not clean_url.startswith(("http://", "https://")):
        raise TrackUnavailableError("Укажите корректную ссылку http:// или https:// на плейлист.")

    source = "soundcloud" if "soundcloud.com" in clean_url.lower() else "youtube"
    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            "extract_flat": "in_playlist",
            "skip_download": True,
            "ignoreerrors": True,
            "playlistend": 60,
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(clean_url, download=False)
    except Exception as exc:
        raise TrackUnavailableError(f"Не удалось загрузить плейлист: {exc}") from exc

    if not isinstance(info, dict):
        raise TrackUnavailableError("Ссылка не содержит треков.")

    title = str(info.get("title") or "Импортированный плейлист").strip()
    raw_entries = info.get("entries")
    if not raw_entries:
        # Если вставили ссылку на один трек вместо плейлиста — всё равно аккуратно импортируем
        raw_entries = [info]

    tracks: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for entry in raw_entries:
        norm = _normalize_entry(entry, source, raw_query=title)
        if norm and norm["id"] not in seen_ids:
            seen_ids.add(norm["id"])
            tracks.append(norm)

    if not tracks:
        raise TrackUnavailableError("В плейлисте не найдено доступных аудио-треков.")

    return {"title": title, "tracks": tracks}


async def import_playlist_by_url(url: str, proxy: str = "") -> dict[str, Any]:
    return await asyncio.to_thread(_import_playlist_by_url_sync, url, proxy)


async def find_best_match(
    query: str,
    source: str = "youtube",
    proxy: str = "",
    artist: str = "",
    title: str = "",
) -> dict[str, Any] | None:
    target_source = "youtube" if source == "all" else source
    if not artist and not title and " - " in query:
        parts = query.split(" - ", 1)
        artist, title = parts[0].strip(), parts[1].strip()

    def is_strict_match(item: dict[str, Any]) -> bool:
        if int(item.get("duration") or 0) > 480:
            return False
        haystack = f"{item.get('title', '')} {item.get('artist', '')}"
        if artist and title:
            return _has_strong_overlap(artist, haystack) and _has_strong_overlap(title, haystack)
        return _relevance_score(item, query) >= 3

    try:
        items = await search_tracks(query=query, source=target_source, limit=4, proxy=proxy)
        for item in items:
            if is_strict_match(item):
                return item
        if source == "all":
            fallback = await search_tracks(query=query, source="soundcloud", limit=4, proxy=proxy)
            for item in fallback:
                if is_strict_match(item):
                    return item
    except Exception:
        return None
    return None


def _extract_stream_sync(webpage_url: str, proxy: str) -> dict[str, Any]:
    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            # WebM/Opus декодируется WebView2 нативно и без проблем с кодеками Windows; m4a — резерв
            "format": (
                "bestaudio[protocol^=http][ext=webm]/"
                "bestaudio[protocol^=http][ext=m4a]/"
                "bestaudio[protocol^=http]/"
                "bestaudio/best"
            ),
            "skip_download": True,
            "noplaylist": True,
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(webpage_url, download=False)
    except Exception as exc:
        raise TrackUnavailableError(f"Не удалось получить аудиопоток: {exc}") from exc

    if not isinstance(info, dict):
        raise TrackUnavailableError("Трек недоступен или удалён.")

    stream_url = info.get("url")
    if not stream_url:
        raise TrackUnavailableError("Прямая ссылка на аудиопоток не найдена.")

    ext = str(info.get("ext") or "webm").lower()
    protocol = str(info.get("protocol") or "").lower()
    is_hls = "m3u8" in protocol or ".m3u8" in str(stream_url).lower()
    mime_type = "audio/mpeg" if is_hls else MIME_BY_EXT.get(ext, "audio/webm")
    headers = dict(info.get("http_headers") or {})

    return {
        "stream_url": str(stream_url),
        "headers": headers,
        "mime_type": mime_type,
        "expires_at": time.time() + _CACHE_TTL_SECONDS,
        "via_piped": False,
        "is_hls": is_hls,
    }


async def _extract_via_piped(webpage_url: str, proxy: str = "") -> dict[str, Any] | None:
    """Встроенный резервный прокси-поток через публичные Piped API для YouTube."""
    video_id = _extract_youtube_id(webpage_url)
    if not video_id:
        return None

    async with httpx.AsyncClient(
        proxy=proxy.strip() or None,
        follow_redirects=True,
        timeout=httpx.Timeout(connect=6.0, read=10.0, write=6.0, pool=6.0),
    ) as client:
        for base in PIPED_INSTANCES:
            try:
                resp = await client.get(f"{base}/streams/{video_id}")
                if resp.status_code != 200:
                    continue
                data = resp.json()
                streams = data.get("audioStreams") or []
                if not streams:
                    continue
                # Сортируем по битрейту, предпочитая audio/webm или audio/mp4
                streams.sort(
                    key=lambda s: (
                        1 if "webm" in str(s.get("mimeType", "")) else 0,
                        int(s.get("bitrate") or 0),
                    ),
                    reverse=True,
                )
                chosen = streams[0]
                stream_url = chosen.get("url")
                if not stream_url:
                    continue
                mime_raw = str(chosen.get("mimeType") or "audio/webm").split(";")[0].strip()
                return {
                    "stream_url": str(stream_url),
                    "headers": {"User-Agent": "Mozilla/5.0"},
                    "mime_type": mime_raw or "audio/webm",
                    "expires_at": time.time() + 900,
                    "via_piped": True,
                }
            except Exception:
                continue
    return None


async def get_stream_info(
    webpage_url: str,
    proxy: str = "",
    force_refresh: bool = False,
    prefer_piped: bool = False,
) -> dict[str, Any]:
    cache_key = f"{webpage_url}|{proxy}|{int(prefer_piped)}"
    cached = _STREAM_CACHE.get(cache_key)
    if not force_refresh and cached and cached["expires_at"] > time.time():
        return cached

    if prefer_piped:
        piped = await _extract_via_piped(webpage_url, proxy=proxy)
        if piped:
            _STREAM_CACHE[cache_key] = piped
            return piped

    try:
        info = await asyncio.to_thread(_extract_stream_sync, webpage_url, proxy)
        _STREAM_CACHE[cache_key] = info
        return info
    except TrackUnavailableError:
        piped = await _extract_via_piped(webpage_url, proxy=proxy)
        if piped:
            _STREAM_CACHE[cache_key] = piped
            return piped
        raise


def invalidate_stream_cache(webpage_url: str, proxy: str = "") -> None:
    _STREAM_CACHE.pop(f"{webpage_url}|{proxy}|0", None)
    _STREAM_CACHE.pop(f"{webpage_url}|{proxy}|1", None)


def _sanitize_filename(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return cleaned[:120] or "track"


def _find_ffmpeg_path() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    local_candidate = BASE_DIR / "ffmpeg.exe"
    if local_candidate.exists():
        return str(local_candidate)
    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        winget_dir = Path(local_app) / "Microsoft" / "WinGet" / "Packages"
        if winget_dir.exists():
            for match in winget_dir.glob("Gyan.FFmpeg*/**/bin/ffmpeg.exe"):
                return str(match)
    return None


def _extract_stream_with_format(webpage_url: str, fmt: str, proxy: str = "") -> dict[str, Any]:
    opts = _base_ydl_opts(proxy)
    opts.update({"format": fmt, "skip_download": True, "noplaylist": True})
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(webpage_url, download=False)
    if not isinstance(info, dict) or not info.get("url"):
        raise TrackUnavailableError("Прямая ссылка на аудиопоток не найдена.")
    ext = str(info.get("ext") or "webm").lower()
    protocol = str(info.get("protocol") or "").lower()
    stream_url = str(info["url"])
    is_hls = ("m3u8" in protocol) or (".m3u8" in stream_url.lower()) or ("/hls" in stream_url.lower())
    return {
        "stream_url": stream_url,
        "headers": dict(info.get("http_headers") or {}),
        "mime_type": MIME_BY_EXT.get(ext, "audio/webm"),
        "ext": ext,
        "is_hls": is_hls,
    }


def download_audio_chunked_sync(
    webpage_url: str,
    target_dir: Path,
    proxy: str = "",
    progress_cb: Any = None,
) -> Path:
    """Надёжное скачивание аудио с откатом по форматам (webm -> m4a -> yt-dlp) для обхода 403."""
    import requests as _req

    session = _req.Session()
    if proxy and proxy.strip():
        p = proxy.strip()
        session.proxies.update({"http": p, "https": p})

    formats_to_try = [
        "bestaudio[protocol^=http][ext=webm]/bestaudio[protocol^=http]",
        "bestaudio[protocol^=http][ext=m4a]/bestaudio[ext=m4a]",
    ]

    last_err: Exception | None = None
    chunk_size = 1024 * 1024

    for fmt in formats_to_try:
        try:
            info = _extract_stream_with_format(webpage_url, fmt, proxy=proxy)
            if info.get("is_hls"):
                # HLS-плейлисты (SoundCloud .m3u8) нельзя качать как один файл — передаём в yt-dlp/FFmpeg
                continue
            stream_url = info["stream_url"]
            headers = dict(info.get("headers") or {})
            out_path = target_dir / f"track.{info['ext']}"

            start = 0
            total_bytes = 0
            is_playlist_text = False
            with open(out_path, "wb") as fp:
                while True:
                    req_headers = dict(headers)
                    req_headers["Range"] = f"bytes={start}-{start + chunk_size - 1}"
                    resp = session.get(
                        stream_url,
                        headers=req_headers,
                        timeout=(12, 30),
                        allow_redirects=True,
                    )
                    if resp.status_code == 416:
                        break
                    resp.raise_for_status()
                    data = resp.content
                    if not data:
                        break
                    if start == 0 and data.lstrip().startswith(b"#EXTM3U"):
                        is_playlist_text = True
                        break
                    fp.write(data)
                    start += len(data)

                    cr = resp.headers.get("Content-Range", "")
                    if "/" in cr:
                        try:
                            total_bytes = int(cr.split("/")[-1])
                        except ValueError:
                            pass
                    elif resp.status_code == 200:
                        total_bytes = start

                    if progress_cb:
                        progress_cb(start, total_bytes)

                    if resp.status_code == 200 or (total_bytes > 0 and start >= total_bytes):
                        break

            if is_playlist_text:
                out_path.unlink(missing_ok=True)
                continue
            if out_path.exists() and out_path.stat().st_size > 0:
                return out_path
        except Exception as exc:
            last_err = exc
            continue

    # Резервный вариант (и основной путь для SoundCloud HLS .m3u8): yt-dlp + FFmpeg
    try:
        opts = _base_ydl_opts(proxy)
        ffmpeg_exe = _find_ffmpeg_path()
        if ffmpeg_exe:
            opts["ffmpeg_location"] = ffmpeg_exe
        opts.update(
            {
                "format": "bestaudio/best",
                "outtmpl": str(target_dir / "track_fb.%(ext)s"),
                "noplaylist": True,
                "http_chunk_size": chunk_size,
            }
        )
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([webpage_url])
        files = [p for p in target_dir.iterdir() if p.is_file() and p.name.startswith("track_fb.")]
        if files and files[0].stat().st_size > 0:
            return files[0]
    except Exception as exc:
        last_err = exc

    raise TrackUnavailableError(f"Не удалось скачать аудиодорожку: {last_err}")


def _download_mp3_sync(
    webpage_url: str,
    title: str,
    artist: str,
    proxy: str,
) -> dict[str, str]:
    ffmpeg_path = _find_ffmpeg_path()
    if ffmpeg_path is None:
        raise RuntimeError(
            "FFmpeg не найден в системе (PATH). Установите FFmpeg для конвертации в MP3."
        )

    DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    safe_base = _sanitize_filename(f"{artist} - {title}")
    outtmpl = str(DOWNLOADS_DIR / f"{safe_base}.%(ext)s")

    opts = _base_ydl_opts(proxy)
    opts.update(
        {
            "format": "bestaudio/best",
            "outtmpl": outtmpl,
            "noplaylist": True,
            "ffmpeg_location": str(Path(ffmpeg_path).parent),
            "postprocessors": [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }
            ],
        }
    )

    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            ydl.download([webpage_url])
    except Exception as exc:
        raise TrackUnavailableError(f"Ошибка скачивания MP3: {exc}") from exc

    final_path = DOWNLOADS_DIR / f"{safe_base}.mp3"
    return {
        "filename": final_path.name,
        "path": str(final_path),
    }


async def download_mp3(
    webpage_url: str,
    title: str,
    artist: str,
    proxy: str = "",
) -> dict[str, str]:
    return await asyncio.to_thread(_download_mp3_sync, webpage_url, title, artist, proxy)


def list_downloaded_files() -> list[dict[str, Any]]:
    if not DOWNLOADS_DIR.exists():
        return []
    files: list[dict[str, Any]] = []
    for path in sorted(DOWNLOADS_DIR.glob("*.mp3"), key=lambda p: p.stat().st_mtime, reverse=True):
        stat = path.stat()
        files.append(
            {
                "filename": path.name,
                "size_mb": round(stat.st_size / (1024 * 1024), 2),
                "path": str(path),
            }
        )
    return files
