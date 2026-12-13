from __future__ import annotations

import asyncio
import os
import re
from typing import Any

import requests
from bs4 import BeautifulSoup

from backend import database as db

USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_BRACKET_NOISE_RE = re.compile(
    r"[\(\[\{][^)\]\}]*?"
    r"(?:official|video|audio|lyric|lyrics|visualizer|visualiser|hd|4k|hq|mv|m/v|"
    r"clip|клип|премьера|версия|version|remaster|remastered|live|acoustic|sped\s*up|"
    r"slowed|reverb|bass\s*boosted|prod\.?|feat\.?|ft\.?|explicit|clean|edit|remix|"
    r"full\s*song|topic|vevo|\b20\d{2}\b|\b19\d{2}\b)"
    r"[^)\]\}]*?[\)\]\}]",
    flags=re.IGNORECASE,
)

_TAIL_NOISE_RE = re.compile(
    r"(?:\s+(?:feat\.?|ft\.?|featuring|prod\.?\s*by|produced\s*by)\s+.*|"
    r"\s*\|\s*.*|"
    r"\s+(?:official\s+(?:music\s+)?video|official\s+audio|lyric\s+video|visualizer).*)$",
    flags=re.IGNORECASE,
)

_ARTIST_SUFFIX_RE = re.compile(
    r"(?:\s*-\s*topic|\s*vevo|\s+official|\s+music)$",
    flags=re.IGNORECASE,
)

_LRC_TIME_RE = re.compile(r"\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]")


class LyricsNotFoundError(Exception):
    """Текст песни не найден."""


class LyricsNetworkError(Exception):
    """Сетевая ошибка при загрузке текста."""


def _strip_noise(text: str) -> str:
    s = str(text or "").strip()
    s = _BRACKET_NOISE_RE.sub(" ", s)
    s = _TAIL_NOISE_RE.sub("", s)
    s = re.sub(r"[\(\[\{]\s*[\)\]\}]", " ", s)
    s = re.sub(r"\s{2,}", " ", s)
    return s.strip(" -–—|_")


def clean_track_metadata(artist: str, title: str) -> tuple[str, str]:
    raw_artist = _ARTIST_SUFFIX_RE.sub("", str(artist or "").strip()).strip()
    raw_title = str(title or "").strip()

    parts = re.split(r"\s+[-–—]\s+", raw_title, maxsplit=1)
    if len(parts) == 2:
        left, right = parts[0].strip(), parts[1].strip()
        if left and right:
            return _strip_noise(left), _strip_noise(right)

    clean_artist = _strip_noise(raw_artist)
    clean_title = _strip_noise(raw_title)

    if clean_artist and clean_title.lower().startswith(clean_artist.lower() + " "):
        clean_title = clean_title[len(clean_artist) :].strip(" -–—:")

    return clean_artist, clean_title


_LRC_CREDIT_RE = re.compile(
    r"^(?:作词|作曲|编曲|制作人|混音|母带|录音|监制|出品|策划|统筹|文案|和声|吉他|贝斯|鼓|弦乐|词|曲|"
    r"lyrics?\s*by|composed\s*by|produced\s*by|arranged\s*by|written\s*by)\s*[:：]",
    flags=re.IGNORECASE,
)


def parse_lrc(lrc_text: str) -> list[dict[str, Any]]:
    """Парсит LRC-текст вида [мм:сс.мс] Строка в отсортированный список {time, text}, вырезая кредиты NetEase."""
    parsed: list[dict[str, Any]] = []
    for raw_line in (lrc_text or "").splitlines():
        matches = list(_LRC_TIME_RE.finditer(raw_line))
        if not matches:
            continue
        text = _LRC_TIME_RE.sub("", raw_line).strip()
        if not text or _LRC_CREDIT_RE.match(text):
            continue
        for m in matches:
            minutes = int(m.group(1))
            seconds = int(m.group(2))
            frac = m.group(3) or "0"
            if len(frac) == 1:
                ms = int(frac) * 100
            elif len(frac) == 2:
                ms = int(frac) * 10
            else:
                ms = int(frac[:3])
            total_sec = round(minutes * 60 + seconds + ms / 1000.0, 2)
            parsed.append({"time": total_sec, "text": text})

    parsed.sort(key=lambda item: item["time"])
    return parsed


def _clean_lyrics_text(raw: str) -> str:
    text = raw.strip()
    text = re.sub(r"^.*?Lyrics\s*", "", text, count=1, flags=re.DOTALL) if "Contributors" in text[:180] else text
    text = re.sub(r"\bYou might also like\b", "\n", text)
    text = re.sub(r"\d*Embed\s*$", "", text).strip()
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _make_proxies(proxy: str) -> dict[str, str] | None:
    p = (proxy or "").strip()
    if not p:
        return None
    return {"http": p, "https": p}


def _fetch_synced_via_lrclib(
    artist: str,
    title: str,
    duration: int = 0,
    proxy: str = "",
) -> dict[str, Any] | None:
    """Быстрый прямой запрос к открытому API lrclib.net с поддержкой прокси."""
    session = requests.Session()
    session.headers.update({"User-Agent": "PulseAIPlayer/1.2 (https://lrclib.net)"})
    proxies = _make_proxies(proxy)
    if proxies:
        session.proxies.update(proxies)

    query = f"{artist} {title}".strip()
    if not query:
        return None

    try:
        resp = session.get("https://lrclib.net/api/search", params={"q": query}, timeout=10)
        if resp.status_code != 200:
            return None
        items = resp.json()
        if not isinstance(items, list) or not items:
            return None
    except requests.RequestException:
        return None

    # Выбираем запись с syncedLyrics и ближайшей длительностью (если известна)
    synced_candidates = [it for it in items if isinstance(it, dict) and it.get("syncedLyrics")]
    if not synced_candidates:
        return None

    if duration > 0:
        synced_candidates.sort(key=lambda it: abs(float(it.get("duration") or 0) - duration))

    best = synced_candidates[0]
    lines = parse_lrc(str(best.get("syncedLyrics") or ""))
    if not lines:
        return None

    plain_text = "\n".join(item["text"] for item in lines)
    return {
        "artist": str(best.get("artistName") or artist),
        "title": str(best.get("trackName") or title),
        "lyrics": plain_text,
        "synced": True,
        "lines": lines,
        "genius_url": "",
        "source": "lrclib",
    }


def _fetch_synced_via_syncedlyrics(
    artist: str,
    title: str,
    proxy: str = "",
) -> dict[str, Any] | None:
    """Резервный поиск LRC через библиотеку syncedlyrics (Musixmatch, NetEase, Lrclib и др.)."""
    try:
        import syncedlyrics
    except ImportError:
        return None

    query = f"{artist} {title}".strip()
    if not query:
        return None

    prev_http = os.environ.get("HTTP_PROXY")
    prev_https = os.environ.get("HTTPS_PROXY")
    try:
        if proxy and proxy.strip():
            os.environ["HTTP_PROXY"] = proxy.strip()
            os.environ["HTTPS_PROXY"] = proxy.strip()
        lrc = syncedlyrics.search(query, synced_only=True)
    except Exception:
        lrc = None
    finally:
        if proxy and proxy.strip():
            if prev_http is None:
                os.environ.pop("HTTP_PROXY", None)
            else:
                os.environ["HTTP_PROXY"] = prev_http
            if prev_https is None:
                os.environ.pop("HTTPS_PROXY", None)
            else:
                os.environ["HTTPS_PROXY"] = prev_https

    if not lrc:
        return None

    lines = parse_lrc(lrc)
    if not lines:
        return None

    return {
        "artist": artist,
        "title": title,
        "lyrics": "\n".join(item["text"] for item in lines),
        "synced": True,
        "lines": lines,
        "genius_url": "",
        "source": "syncedlyrics",
    }


_TRANSLATION_MARKERS = (
    "genius english translations",
    "genius romanizations",
    "genius traducciones",
    "genius traductions",
    "genius deutsche",
    "genius türkçe",
    "genius brasil",
    "genius русский перевод",
    "english translation",
    "english-translation",
    "(romanized)",
    "romanization",
)


def _is_genius_translation(artist_name: str, title: str, url: str = "") -> bool:
    blob = f"{artist_name} {title} {url}".lower()
    return any(m in blob for m in _TRANSLATION_MARKERS)


def _fetch_via_lyricsgenius(artist: str, title: str, token: str, proxy: str = "") -> dict[str, Any] | None:
    try:
        import lyricsgenius
    except ImportError:
        return None

    proxies = _make_proxies(proxy)
    genius = lyricsgenius.Genius(
        token,
        verbose=False,
        remove_section_headers=False,
        skip_non_songs=True,
        excluded_terms=["(Remix)", "(Live)"],
        timeout=15,
        retries=1,
    )
    genius._session.headers.update({"User-Agent": USER_AGENT})
    if proxies:
        genius._session.proxies.update(proxies)

    song = None
    if artist and title:
        song = genius.search_song(title=title, artist=artist)
    if song is None:
        query = f"{artist} {title}".strip()
        if query:
            song = genius.search_song(title=query)

    if song is None or not getattr(song, "lyrics", None):
        return None
    if _is_genius_translation(
        str(getattr(song, "artist", "") or ""),
        str(getattr(song, "title", "") or ""),
        str(getattr(song, "url", "") or ""),
    ):
        return None

    lyrics = _clean_lyrics_text(song.lyrics)
    if not lyrics:
        return None

    return {
        "artist": str(getattr(song, "artist", "") or artist),
        "title": str(getattr(song, "title", "") or title),
        "lyrics": lyrics,
        "synced": False,
        "lines": [],
        "genius_url": str(getattr(song, "url", "") or ""),
        "source": "lyricsgenius",
    }


def _scrape_genius_page(url: str, session: requests.Session) -> str:
    resp = session.get(url, timeout=15)
    resp.raise_for_status()
    soup = BeautifulSoup(resp.text, "html.parser")

    containers = soup.select('div[data-lyrics-container="true"]')
    if not containers:
        legacy = soup.find("div", class_="lyrics")
        if legacy:
            return _clean_lyrics_text(legacy.get_text("\n"))
        return ""

    blocks: list[str] = []
    for box in containers:
        for excluded in box.select('[data-exclude-from-selection="true"]'):
            excluded.decompose()
        for br in box.find_all("br"):
            br.replace_with("\n")
        blocks.append(box.get_text())

    return _clean_lyrics_text("\n".join(blocks))


def _fetch_via_public_scrape(artist: str, title: str, proxy: str = "") -> dict[str, Any] | None:
    session = requests.Session()
    session.headers.update(
        {
            "User-Agent": USER_AGENT,
            "Accept": "application/json, text/html;q=0.9,*/*;q=0.8",
            "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
        }
    )
    proxies = _make_proxies(proxy)
    if proxies:
        session.proxies.update(proxies)

    query = f"{artist} {title}".strip()
    if not query:
        return None

    try:
        search_resp = session.get(
            "https://genius.com/api/search/multi",
            params={"per_page": 5, "q": query},
            timeout=15,
        )
        search_resp.raise_for_status()
        payload = search_resp.json()
    except requests.RequestException as exc:
        raise LyricsNetworkError(f"Не удалось подключиться к Genius: {exc}") from exc

    sections = payload.get("response", {}).get("sections", [])
    hit_song: dict[str, Any] | None = None
    fallback_song: dict[str, Any] | None = None
    for sec in sections:
        if sec.get("type") in ("song", "top_hit"):
            for hit in sec.get("hits", []):
                res = hit.get("result") or {}
                if hit.get("type") == "song" and res.get("url"):
                    res_artist = str((res.get("primary_artist") or {}).get("name") or "")
                    res_title = str(res.get("title") or "")
                    res_url = str(res.get("url") or "")
                    if _is_genius_translation(res_artist, res_title, res_url):
                        if fallback_song is None:
                            fallback_song = res
                        continue
                    hit_song = res
                    break
        if hit_song:
            break
    if hit_song is None:
        hit_song = fallback_song

    if not hit_song:
        return None

    song_url = str(hit_song["url"])
    try:
        lyrics = _scrape_genius_page(song_url, session)
    except requests.RequestException as exc:
        raise LyricsNetworkError(f"Ошибка загрузки страницы Genius: {exc}") from exc

    if not lyrics:
        return None

    return {
        "artist": str(hit_song.get("primary_artist", {}).get("name") or artist),
        "title": str(hit_song.get("title") or title),
        "lyrics": lyrics,
        "synced": False,
        "lines": [],
        "genius_url": song_url,
        "source": "genius_public",
    }


def _fetch_from_community_hub(track_id: str, hub_url: str, proxy: str = "") -> dict[str, Any] | None:
    """Мгновенно проверяет готовое ИИ-караоке сообщества в Pulse Lyrics Hub."""
    base = (hub_url or "").strip().rstrip("/")
    tid = (track_id or "").strip()
    if not base or not tid:
        return None
    try:
        resp = requests.get(
            f"{base}/api/hub/lyrics/{tid}",
            headers={"User-Agent": USER_AGENT},
            proxies=_make_proxies(proxy),
            timeout=3.5,
        )
        if resp.status_code != 200:
            return None
        data = resp.json()
        lines = data.get("lines") or []
        if not isinstance(lines, list) or not lines:
            return None
        return {
            "artist": str(data.get("artist") or ""),
            "title": str(data.get("title") or ""),
            "lyrics": str(data.get("lyrics") or "\n".join(str(x.get("text", "")) for x in lines)),
            "synced": True,
            "lines": lines,
            "genius_url": "",
            "source": str(data.get("source") or "pulse_hub"),
        }
    except Exception:
        return None


def upload_to_community_hub_background(
    *,
    hub_url: str,
    track_id: str,
    artist: str,
    title: str,
    lines: list[dict[str, Any]],
    lyrics_type: str = "ai_synced",
    source: str = "stable_align",
    duration: int = 0,
    proxy: str = "",
) -> None:
    """В фоне публикует готовый JSON таймкодов (~3 КБ) в общий Pulse Community Lyrics Hub."""
    base = (hub_url or "").strip().rstrip("/")
    if not base or not track_id or not lines:
        return

    import threading

    def worker() -> None:
        try:
            requests.post(
                f"{base}/api/hub/lyrics",
                json={
                    "track_id": track_id,
                    "artist": artist,
                    "title": title,
                    "duration": int(duration or 0),
                    "lyrics_type": lyrics_type if lyrics_type in ("ai_synced", "lrc_synced") else "ai_synced",
                    "source": source,
                    "lines": lines,
                },
                headers={"User-Agent": USER_AGENT},
                proxies=_make_proxies(proxy),
                timeout=6.0,
            )
        except Exception:
            pass

    threading.Thread(target=worker, daemon=True).start()


def vote_on_community_hub(
    *,
    hub_url: str,
    track_id: str,
    vote: int,
    offset_sec: float = 0.0,
    proxy: str = "",
) -> dict[str, Any]:
    base = (hub_url or "").strip().rstrip("/")
    if not base:
        raise LyricsNetworkError("URL Pulse Community Hub не указан в настройках.")
    try:
        resp = requests.post(
            f"{base}/api/hub/lyrics/{track_id.strip()}/vote",
            json={"vote": int(vote), "offset_sec": float(offset_sec)},
            headers={"User-Agent": USER_AGENT},
            proxies=_make_proxies(proxy),
            timeout=5.0,
        )
        if resp.status_code == 404:
            raise LyricsNotFoundError("Этого трека ещё нет в Pulse Community Hub.")
        resp.raise_for_status()
        return resp.json()
    except LyricsNotFoundError:
        raise
    except Exception as exc:
        raise LyricsNetworkError(f"Ошибка отправки оценки в Hub: {exc}") from exc


def _get_lyrics_sync(
    artist: str,
    title: str,
    custom_query: str = "",
    duration: int = 0,
    genius_token: str = "",
    proxy: str = "",
    refresh: bool = False,
    track_id: str = "",
    hub_url: str = "",
) -> dict[str, Any]:
    if custom_query and custom_query.strip():
        clean_artist, clean_title = clean_track_metadata("", custom_query.strip())
        if not clean_title:
            clean_title = custom_query.strip()
    else:
        clean_artist, clean_title = clean_track_metadata(artist, title)

    cleaned_query = f"{clean_artist} {clean_title}".strip()
    if not cleaned_query:
        raise LyricsNotFoundError("Не указано название трека для поиска текста.")

    cache_key = f"{clean_artist.lower()}::{clean_title.lower()}"

    if not refresh:
        cached = db.get_cached_lyrics(cache_key)
        if cached:
            return {
                "artist": cached["artist"],
                "title": cached["title"],
                "cleaned_query": cleaned_query,
                "synced": bool(cached["synced"]),
                "lines": cached.get("lines") or [],
                "lyrics": cached["lyrics"],
                "genius_url": cached["genius_url"],
                "source": cached["source"],
                "cached": True,
            }

    # 1. Сначала проверяем общий Pulse Community Lyrics Hub (готовое ИИ-караоке сообщества)
    result = _fetch_from_community_hub(track_id, hub_url, proxy=proxy) if (track_id and hub_url) else None

    # 2. Затем ищем синхронизированный LRC (LRCLIB -> syncedlyrics)
    if result is None:
        result = _fetch_synced_via_lrclib(clean_artist, clean_title, duration=duration, proxy=proxy)
    if result is None:
        result = _fetch_synced_via_syncedlyrics(clean_artist, clean_title, proxy=proxy)

    # 2. Если синхронизированный текст не найден — fallback на обычный текст с Genius
    if result is None:
        token = (genius_token or "").strip()
        if token:
            try:
                result = _fetch_via_lyricsgenius(clean_artist, clean_title, token=token, proxy=proxy)
            except Exception:
                result = None

    if result is None:
        result = _fetch_via_public_scrape(clean_artist, clean_title, proxy=proxy)

    if result is None:
        raise LyricsNotFoundError("Текст песни не найден.")

    db.save_cached_lyrics(
        cache_key=cache_key,
        artist=result["artist"],
        title=result["title"],
        lyrics=result["lyrics"],
        synced=bool(result.get("synced")),
        lines=result.get("lines") or [],
        genius_url=result.get("genius_url", ""),
        source=result.get("source", "genius"),
    )

    return {
        "artist": result["artist"],
        "title": result["title"],
        "cleaned_query": cleaned_query,
        "synced": bool(result.get("synced")),
        "lines": result.get("lines") or [],
        "lyrics": result["lyrics"],
        "genius_url": result.get("genius_url", ""),
        "source": result.get("source", "genius"),
        "cached": False,
    }


async def get_lyrics(
    artist: str,
    title: str,
    custom_query: str = "",
    duration: int = 0,
    genius_token: str = "",
    proxy: str = "",
    refresh: bool = False,
    track_id: str = "",
    hub_url: str = "",
) -> dict[str, Any]:
    return await asyncio.to_thread(
        _get_lyrics_sync,
        artist,
        title,
        custom_query,
        duration,
        genius_token,
        proxy,
        refresh,
        track_id,
        hub_url,
    )


_TRANSLATION_CACHE: dict[str, list[str]] = {}


async def translate_lyrics_lines(
    lines: list[str],
    ollama_url: str,
    model: str,
) -> list[str]:
    """Построчно переводит текст песни на русский через локальную Ollama (с кэшированием)."""
    import hashlib
    import json
    import httpx

    cleaned = [str(x or "").strip() for x in lines]
    if not cleaned:
        return []

    cache_key = hashlib.md5(("\n".join(cleaned)).encode("utf-8")).hexdigest()
    if cache_key in _TRANSLATION_CACHE:
        return _TRANSLATION_CACHE[cache_key]

    translated_all: list[str] = []
    endpoint = f"{ollama_url.rstrip('/')}/api/chat"
    sys_prompt = (
        "Ты — переводчик песен на естественный русский язык. "
        "Тебе дан JSON-массив строк песни. Верни ТОЛЬКО валидный JSON-объект вида "
        '{"translations": ["перевод 1", "перевод 2", ...]} '
        "с ТОЧНО ТАКИМ ЖЕ количеством элементов в том же порядке. "
        'Если строка уже на русском или это междометие (Yeah, Oh, Ла-ла), верни пустую строку "". '
        "Без пояснений и markdown."
    )

    from backend.llm_client import chat_json

    for i in range(0, len(cleaned), 25):
        chunk = cleaned[i : i + 25]
        raw, _ = await chat_json(
            system_prompt=sys_prompt,
            user_prompt=json.dumps(chunk, ensure_ascii=False),
            temperature=0.25,
            timeout=90.0,
        )
        raw = raw.strip()
        raw = re.sub(r"<think>.*?</think>", "", raw, flags=re.DOTALL).strip()
        if raw.startswith("```"):
            raw = re.sub(r"^```(?:json)?\s*", "", raw)
            raw = re.sub(r"\s*```$", "", raw).strip()
        parsed = json.loads(raw)
        arr = parsed.get("translations") if isinstance(parsed, dict) else (parsed if isinstance(parsed, list) else [])
        if not isinstance(arr, list):
            arr = []
        for j in range(len(chunk)):
            val = str(arr[j]).strip() if j < len(arr) else ""
            translated_all.append(val)

    _TRANSLATION_CACHE[cache_key] = translated_all
    return translated_all
