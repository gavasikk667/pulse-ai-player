from __future__ import annotations

import asyncio
import json
import re
from typing import Any

import httpx

from backend.llm_client import LLMError, chat_json
from backend.ytdlp_service import (
    find_best_match,
    search_album_tracks,
    search_mood_playlist_tracks,
    search_similar_tracks,
    search_tracks,
)

SYSTEM_PROMPT = """Ты — умный музыкальный ИИ-диджей. Твоя задача — точно понять запрос пользователя и вернуть ТОЛЬКО валидный JSON.

ОПРЕДЕЛИ НАМЕРЕНИЕ ПОЛЬЗОВАТЕЛЯ:
1) Если пользователь просит включить КОНКРЕТНОГО исполнителя, группу или трек (например: "вруби онду андар", "включи Miyagi", "поставь Kordhell", "треки Король и Шут") — НИКОГДА не выдумывай и не подменяй его на других певцов!
   Верни JSON-объект вида:
   {"intent": "direct_search", "query": "точное имя исполнителя или название трека из запроса", "limit": 10}

2) Если пользователь просит подборку ПОХОЖУЮ НА конкретного исполнителя или трек (например: "что-то похожее на ONDA ANDAR", "по типу онды", "в стиле Miyagi", "как у Kordhell", "подборку под исполнителя X", "наподобие Daft Punk") — НИКОГДА не выдумывай треки из головы!
   Верни JSON-объект вида:
   {"intent": "similar_to", "query": "имя исполнителя или название трека из запроса", "limit": 12}

3) Если пользователь описывает НАСТРОЕНИЕ, ЖАНР или АКТИВНОСТЬ БЕЗ привязки к конкретному артисту (например: "10 треков агрессивного фонка для игры", "спокойный lo-fi для работы", "энергичный synthwave 80-х") — подбери реальные существующие треки (по умолчанию 10, максимум 20).
   Верни JSON-объект вида:
   {"intent": "playlist", "tracks": [{"artist": "Имя исполнителя", "title": "Название трека"}]}

СТРОГИЕ ПРАВИЛА:
- Верни ТОЛЬКО валидный JSON, без пояснений, без размышлений и без markdown (```json).
- Для режимов "direct_search" и "similar_to" ОБЯЗАТЕЛЬНО сохраняй имя исполнителя/трека из запроса."""

_DIRECT_PREFIX_RE = re.compile(
    r"^(?:вруби|включи|поставь|запусти|найди|сыграй|play|put on)\s+(.+)$",
    flags=re.IGNORECASE,
)
_MOOD_HINTS = (
    "похожее",
    "похож",
    "наподобие",
    "в стиле",
    "для игры",
    "для работы",
    "для сна",
    "для тренировк",
    "подбери",
    "подборк",
    "настроен",
    "жанр",
    "треков",
    "песен",
    "музыку",
    "музык",
    "агрессивн",
    "спокойн",
    "грустн",
    "весел",
    "энергичн",
    "ночн",
    "что-то",
    "что то",
    "chill",
    "lofi",
    "lo-fi",
    "phonk",
    "фонк",
    "техно",
    "synthwave",
    "рок",
    "рэп",
    "джаз",
    "поп",
    "метал",
    "электрон",
    "классик",
)


class OllamaError(Exception):
    """Ошибка взаимодействия с локальным сервером Ollama."""


_ALBUM_TRIGGER_RE = re.compile(
    r"(?:\bвсе\s+треки\s+(?:из|с)\s+альбом[аеу]?\b|\bтреки\s+(?:из|с)\s+альбом[аеу]?\b|"
    r"\bвесь\s+альбом\b|\bполный\s+альбом\b|\bиз\s+альбом[аеу]?\b|\bальбом[аеу]?\b|"
    r"\bfull\s+album\b|\balbum\b|\bмини-альбом[аеу]?\b)",
    flags=re.IGNORECASE,
)


def _detect_album_query(prompt: str) -> str | None:
    """Если пользователь просит треки из альбома — извлекает чистое название альбома/артиста."""
    if not _ALBUM_TRIGGER_RE.search(prompt):
        return None
    cleaned = _ALBUM_TRIGGER_RE.sub(" ", prompt)
    cleaned = _DIRECT_PREFIX_RE.sub(r"\1", cleaned.strip())
    cleaned = re.sub(r"\b(?:все|песни|треки|из|с|дай|покажи|найди|подбери)\b", " ", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip(" .!?\"'—-")
    return cleaned if len(cleaned) >= 2 else None


_SIMILAR_TRIGGER_RE = re.compile(
    r"(?:по\s+тип[уыае]\s+|похож(?:ее|ие|их|его|ую)?\s+на\s+|наподоби[еи]\s+|"
    r"как\s+у\s+|подборк[уаи]?\s+(?:под|по|для)\s+(?:исполнителя\s+|артиста\s+)?|"
    r"в\s+(?:стиле|духе|вайбе)\s+|similar\s+to\s+|like\s+)(.+)$",
    flags=re.IGNORECASE,
)
_PURE_GENRE_WORDS = (
    "фонк",
    "phonk",
    "техно",
    "techno",
    "synthwave",
    "синтвейв",
    "lo-fi",
    "lofi",
    "рок",
    "rock",
    "рэп",
    "rap",
    "джаз",
    "jazz",
    "поп",
    "pop",
    "метал",
    "metal",
    "электрон",
    "классик",
    "80-х",
    "90-х",
    "2000-х",
    "киберпанк",
    "cyberpunk",
)


def _detect_similar_query(prompt: str) -> str | None:
    """Если пользователь просит подборку 'по типу / похожее на <исполнитель>' — извлекает имя артиста/трека."""
    match = _SIMILAR_TRIGGER_RE.search(prompt.strip())
    if not match:
        return None
    target = match.group(1).strip(" .!?\"'—-")
    target = re.sub(r"^(?:исполнителя|артиста|группы|певца|трека|песни)\s+", "", target, flags=re.IGNORECASE).strip()
    if len(target) < 2:
        return None
    # Если после "в стиле ..." идёт просто название жанра ("в стиле 80-х", "в стиле фонк") — отдаём Ollama
    t_lower = target.lower()
    if any(g == t_lower or t_lower.startswith(g + " ") for g in _PURE_GENRE_WORDS):
        return None
    return target


def _detect_obvious_direct_query(prompt: str) -> str | None:
    """Если пользователь ввёл конкретного исполнителя/трек (с командой или просто 'артист песня') — ищем напрямую без искажения."""
    clean = prompt.strip(" .!?\"'")
    if not clean:
        return None
    match = _DIRECT_PREFIX_RE.match(clean)
    candidate = match.group(1).strip(" .!?\"'") if match else clean
    if not candidate:
        return None
    lower = candidate.lower()
    if any(hint in lower for hint in _MOOD_HINTS):
        return None
    # Если запрос короткий (1–5 слов) и без цифр количества ("10 ...") — это прямой запрос артиста/трека
    words = candidate.split()
    if 1 <= len(words) <= 5 and not re.search(r"\b\d+\s+(?:трек|пес|композиц)", lower):
        return candidate
    return None


def _parse_ai_response(raw_content: str) -> dict[str, Any]:
    text = raw_content.strip()
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text).strip()

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"(\{.*\}|\[.*\])", text, flags=re.DOTALL)
        if not match:
            raise OllamaError("Модель вернула невалидный JSON. Попробуйте уточнить запрос.")
        try:
            parsed = json.loads(match.group(1))
        except json.JSONDecodeError as exc:
            raise OllamaError("Не удалось разобрать JSON-ответ от модели Ollama.") from exc

    if isinstance(parsed, dict) and parsed.get("intent") in ("direct_search", "similar_to"):
        query = str(parsed.get("query") or "").strip()
        limit = max(1, min(20, int(parsed.get("limit") or 12)))
        if query:
            return {"intent": parsed["intent"], "query": query, "limit": limit}

    items: list[Any] = []
    if isinstance(parsed, list):
        items = parsed
    elif isinstance(parsed, dict):
        if "artist" in parsed and "title" in parsed:
            items = [parsed]
        else:
            for value in parsed.values():
                if isinstance(value, list):
                    items = value
                    break

    cleaned: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        artist = str(item.get("artist") or "").strip()
        title = str(item.get("title") or "").strip()
        if not artist or not title:
            continue
        key = f"{artist.lower()}::{title.lower()}"
        if key not in seen:
            seen.add(key)
            cleaned.append({"artist": artist, "title": title})

    if not cleaned:
        raise OllamaError("ИИ не смог подобрать треки по вашему запросу. Попробуйте переформулировать.")
    return {"intent": "playlist", "tracks": cleaned[:20]}


async def check_ollama_status(ollama_url: str) -> dict[str, Any]:
    url = ollama_url.rstrip("/")
    try:
        async with httpx.AsyncClient(timeout=3.0, trust_env=False) as client:
            resp = await client.get(f"{url}/api/tags")
            resp.raise_for_status()
            data = resp.json()
            models = [m.get("name", "") for m in data.get("models", []) if m.get("name")]
            return {"online": True, "models": models}
    except Exception:
        return {"online": False, "models": []}


async def generate_ai_playlist(
    prompt: str,
    ollama_url: str,
    model: str,
    source: str = "youtube",
    proxy: str = "",
    exclude_ids: list[str] | None = None,
) -> dict[str, Any]:
    clean_prompt = prompt.strip()
    if not clean_prompt:
        raise OllamaError("Введите описание настроения, жанра или имя исполнителя.")

    excluded: set[str] = set(exclude_ids or [])
    fetch_limit = min(45, len(excluded) + 12)

    def _filter_new(items: list[dict[str, Any]], max_count: int = 12) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        seen = set(excluded)
        for tr in items:
            if tr and tr.get("id") and tr["id"] not in seen:
                seen.add(tr["id"])
                out.append(tr)
                if len(out) >= max_count:
                    break
        return out

    # 1. Если пользователь просит треки из альбома — ищем официальный YouTube-плейлист альбома
    album_query = _detect_album_query(clean_prompt)
    if album_query and not excluded:
        album_res = await search_album_tracks(query=album_query, proxy=proxy)
        if album_res.get("tracks"):
            return {
                "model_used": f"альбом «{album_res['album_title']}»",
                "requested_count": len(album_res["tracks"]),
                "tracks": album_res["tracks"],
                "not_found": [],
            }

    # 2. Если пользователь просит "по типу / похожее на <исполнитель>" — строим радио-микс YouTube (без галлюцинаций ИИ)
    similar_query = _detect_similar_query(clean_prompt)
    if similar_query:
        sim_res = await search_similar_tracks(query=similar_query, limit=fetch_limit, proxy=proxy)
        fresh = _filter_new(sim_res.get("tracks") or [], 12)
        if fresh:
            return {
                "model_used": f"радио-микс по «{sim_res['seed_title']}»",
                "requested_count": len(fresh),
                "tracks": fresh,
                "not_found": [],
            }

    # 3. Быстрый точный поиск, если пользователь явно указал конкретного исполнителя/трек
    obvious_query = _detect_obvious_direct_query(clean_prompt)
    if obvious_query:
        tracks = await search_tracks(query=obvious_query, source=source, limit=fetch_limit, proxy=proxy)
        fresh = _filter_new(tracks, 10)
        # Если в прямом поиске новые треки кончились — подтягиваем похожие из YouTube Radio Mix
        if len(fresh) < 4 and excluded:
            sim_res = await search_similar_tracks(query=obvious_query, limit=fetch_limit, proxy=proxy)
            for tr in _filter_new(sim_res.get("tracks") or [], 10):
                if tr["id"] not in {x["id"] for x in fresh}:
                    fresh.append(tr)
        return {
            "model_used": f"{model} → прямой поиск «{obvious_query}»",
            "requested_count": len(fresh),
            "tracks": fresh,
            "not_found": [],
        }

    try:
        content, used_model_label = await chat_json(
            system_prompt=SYSTEM_PROMPT,
            user_prompt=clean_prompt,
            temperature=0.35,
            model_override=None,
            timeout=120.0,
        )
    except LLMError as exc:
        raise OllamaError(str(exc)) from exc

    parsed = _parse_ai_response(content)

    if parsed["intent"] == "direct_search":
        q = parsed["query"]
        tracks = await search_tracks(query=q, source=source, limit=parsed["limit"], proxy=proxy)
        return {
            "model_used": f"{model} → поиск «{q}»",
            "requested_count": len(tracks),
            "tracks": tracks,
            "not_found": [],
        }

    if parsed["intent"] == "similar_to":
        q = parsed["query"]
        sim_res = await search_similar_tracks(query=q, limit=parsed["limit"], proxy=proxy)
        if sim_res.get("tracks"):
            return {
                "model_used": f"радио-микс по «{sim_res['seed_title']}»",
                "requested_count": len(sim_res["tracks"]),
                "tracks": sim_res["tracks"],
                "not_found": [],
            }

    suggestions = parsed["tracks"]
    semaphore = asyncio.Semaphore(4)

    async def resolve_one(item: dict[str, str]) -> tuple[dict[str, str], dict[str, Any] | None]:
        query = f"{item['artist']} - {item['title']}"
        async with semaphore:
            track = await find_best_match(
                query=query,
                source=source,
                proxy=proxy,
                artist=item["artist"],
                title=item["title"],
            )
            return item, track

    resolved_pairs = await asyncio.gather(*(resolve_one(s) for s in suggestions))

    found_tracks: list[dict[str, Any]] = []
    not_found: list[str] = []
    seen_ids: set[str] = set(excluded)
    for item, track in resolved_pairs:
        if track and track["id"] not in seen_ids:
            seen_ids.add(track["id"])
            found_tracks.append(track)
        else:
            not_found.append(f"{item['artist']} — {item['title']}")

    # Если локальная LLM сгаллюцинировала больше половины треков (нашлось < 6 реальных) — берём чистый плейлист YouTube
    if len(found_tracks) < 6:
        mood_pl = await search_mood_playlist_tracks(query=clean_prompt, limit=fetch_limit, proxy=proxy)
        fresh = _filter_new(mood_pl.get("tracks") or [], 12)
        if fresh:
            return {
                "model_used": f"плейлист «{mood_pl['playlist_title']}»",
                "requested_count": len(fresh),
                "tracks": fresh,
                "not_found": [],
            }

    return {
        "model_used": used_model_label,
        "requested_count": len(suggestions),
        "tracks": found_tracks,
        "not_found": not_found,
    }
