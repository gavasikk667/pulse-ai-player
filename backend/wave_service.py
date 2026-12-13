from __future__ import annotations

import asyncio
import json
import random
import re
import threading
from typing import Any

import httpx

from backend import database as db
from backend.llm_client import chat_json
from backend.lyrics_service import _get_lyrics_sync
from backend.offline_sync_service import start_prepare_playlist
from backend.ytdlp_service import find_best_match, get_stream_info, search_similar_tracks

WAVE_OFFLINE_PLAYLIST_NAME = "My Wave Offline"

MOOD_DESCRIPTIONS: dict[str, str] = {
    "any": "любое подходящее по вкусам пользователя (разнообразный персональный поток)",
    "energetic": "качающее, энергичное, драйвовое, ритмичное, с плотным битом",
    "chill": "спокойное, атмосферное, расслабленное, chill / lo-fi / мягкий инди",
    "night": "ночной вайб, тёмная атмосфера, меланхоличный синт, альтернатива, вечерние поездки",
    "phonk_remix": "фонк, ремиксы, sped up / slowed, агрессивный или атмосферный электронный бит",
}

VALID_MOOD_TAGS = {"energetic", "chill", "night", "phonk_remix", "any"}

WAVE_SYSTEM_PROMPT = """Ты — персональный музыкальный ИИ-движок «Моя волна».
Твоя задача — на основе вкусов пользователя (лайки, часто дослушиваемые треки) и анти-примеров (дизлайки, частые пропуски) подобрать НОВЫЕ реальные существующие треки.

ПРАВИЛА:
1. Верни ТОЛЬКО валидный JSON-массив (или объект {"tracks": [...]}) вида:
   [{"artist": "Исполнитель", "title": "Название трека", "mood_tag": "energetic"}]
2. Допустимые значения поля mood_tag: "energetic", "chill", "night", "phonk_remix".
3. Строго избегай треков из списка дизлайков, частых пропусков и недавно проигранных.
4. Не выдумывай несуществующие песни — только реальные известные или нишевые треки, которые можно найти на YouTube.
5. Никакого текста, пояснений и markdown-разметки — только чистый JSON."""


def _normalize_mood(mood: str | None) -> str:
    m = (mood or "any").strip().lower()
    return m if m in MOOD_DESCRIPTIONS else "any"


def _parse_wave_json(raw: str, default_mood: str) -> list[dict[str, str]]:
    text = raw.strip()
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL).strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text).strip()

    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        match = re.search(r"(\[.*\]|\{.*\})", text, flags=re.DOTALL)
        if not match:
            return []
        try:
            parsed = json.loads(match.group(1))
        except json.JSONDecodeError:
            return []

    items: list[Any] = []
    if isinstance(parsed, list):
        items = parsed
    elif isinstance(parsed, dict):
        for val in parsed.values():
            if isinstance(val, list):
                items = val
                break

    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        artist = str(item.get("artist") or "").strip()
        title = str(item.get("title") or "").strip()
        if not artist or not title:
            continue
        tag = str(item.get("mood_tag") or default_mood).strip().lower()
        if tag not in VALID_MOOD_TAGS or tag == "any":
            tag = default_mood if default_mood != "any" else "energetic"
        key = f"{artist.lower()}::{title.lower()}"
        if key not in seen:
            seen.add(key)
            out.append({"artist": artist, "title": title, "mood_tag": tag})
    return out


def _format_track_list(tracks: list[dict[str, Any]]) -> str:
    if not tracks:
        return "нет данных"
    return "; ".join(f"{t.get('artist', '')} — {t.get('title', '')}" for t in tracks)


def _prefetch_tracks_background(tracks: list[dict[str, Any]], proxy: str = "", genius_token: str = "") -> None:
    """В фоне прогревает кэш аудиопотока (pre-fetching) и подтягивает текст караоке для ближайших треков."""
    targets = tracks[:2]
    if not targets:
        return

    def worker() -> None:
        loop = asyncio.new_event_loop()
        try:
            for tr in targets:
                try:
                    loop.run_until_complete(get_stream_info(tr["webpage_url"], proxy=proxy))
                except Exception:
                    pass
                try:
                    _get_lyrics_sync(
                        artist=str(tr.get("artist") or ""),
                        title=str(tr.get("title") or ""),
                        duration=int(tr.get("duration") or 0),
                        genius_token=genius_token,
                        proxy=proxy,
                        refresh=False,
                    )
                except Exception:
                    pass
        finally:
            loop.close()

    threading.Thread(target=worker, daemon=True).start()


async def _ask_ollama_for_wave(
    profile: dict[str, Any],
    mood: str,
    count: int,
    ollama_url: str,
    model: str,
) -> list[dict[str, str]]:
    mood_desc = MOOD_DESCRIPTIONS.get(mood, MOOD_DESCRIPTIONS["any"])
    user_prompt = (
        f"Подбери ровно {count} новых треков для режима «Моя волна».\n"
        f"Запрошенное настроение: {mood} ({mood_desc}).\n"
        f"Последние лайкнутые треки (10): {_format_track_list(profile['liked'])}.\n"
        f"Часто дослушиваемые треки (5): {_format_track_list(profile['top_played'])}.\n"
        f"Анти-примеры (дизлайки и частые пропуски — избегать): {_format_track_list(profile['disliked'])}.\n"
        f"Недавно проигранные (не повторять): {_format_track_list(profile['recent_played'])}.\n"
    )
    if not profile["liked"] and not profile["top_played"]:
        user_prompt += (
            "У пользователя пока мало истории прослушиваний — подбери качественную современную подборку "
            "под выбранное настроение."
        )

    try:
        content, _ = await chat_json(
            system_prompt=WAVE_SYSTEM_PROMPT,
            user_prompt=user_prompt,
            temperature=0.65,
            model_override=None,
            timeout=90.0,
        )
        return _parse_wave_json(content, mood)
    except Exception:
        return []


async def generate_wave_batch(
    mood: str = "any",
    count: int = 6,
    exclude_ids: list[str] | None = None,
    model: str | None = None,
    proxy: str = "",
    prefetch: bool = True,
) -> dict[str, Any]:
    """Генерирует пачку треков для «Моей волны» (Ollama + гибридный резерв YouTube Radio Mix по лайкам)."""
    settings = db.get_settings()
    ollama_url = settings.get("ollama_url", "http://localhost:11434")
    active_model = (model or settings.get("ollama_model", "qwen3-vl:8b-instruct")).strip()
    active_proxy = proxy or settings.get("proxy", "")
    genius_token = settings.get("genius_token", "")

    norm_mood = _normalize_mood(mood)
    target_count = max(3, min(25, int(count)))

    profile = db.get_taste_profile()
    blocked_ids: set[str] = set(profile["disliked_ids"]) | set(profile["recent_ids"]) | set(exclude_ids or [])

    found_tracks: list[dict[str, Any]] = []
    seen_ids: set[str] = set(blocked_ids)

    # 1. Спрашиваем локальную Ollama
    suggestions = await _ask_ollama_for_wave(
        profile=profile,
        mood=norm_mood,
        count=target_count + 2,
        ollama_url=ollama_url,
        model=active_model,
    )

    if suggestions:
        sem = asyncio.Semaphore(4)

        async def resolve_one(item: dict[str, str]) -> dict[str, Any] | None:
            q = f"{item['artist']} - {item['title']}"
            async with sem:
                tr = await find_best_match(
                    query=q,
                    source="youtube",
                    proxy=active_proxy,
                    artist=item["artist"],
                    title=item["title"],
                )
                if tr:
                    tr["mood_tag"] = item.get("mood_tag") or (norm_mood if norm_mood != "any" else "energetic")
                return tr

        resolved = await asyncio.gather(*(resolve_one(s) for s in suggestions))
        for tr in resolved:
            if not tr or tr["id"] in seen_ids:
                continue
            seen_ids.add(tr["id"])
            found_tracks.append(tr)
            if len(found_tracks) >= target_count:
                break

    # 2. Гибридное дополнение через YouTube Radio Mix по лайкам/топу (спасает для андеграунд-артистов и если Ollama офлайн)
    if len(found_tracks) < target_count:
        seeds = list(profile["liked"]) + list(profile["top_played"])
        random.shuffle(seeds)
        fallback_queries = [f"{s.get('artist', '')} {s.get('title', '')}".strip() for s in seeds[:3]]
        if not fallback_queries:
            mood_seed_map = {
                "energetic": "phonk workout mix",
                "chill": "lofi chill beats",
                "night": "night drive synthwave",
                "phonk_remix": "brazilian phonk remix",
                "any": "indie electronic mix",
            }
            fallback_queries = [mood_seed_map.get(norm_mood, "indie electronic mix")]

        for fq in fallback_queries:
            if len(found_tracks) >= target_count:
                break
            try:
                sim = await search_similar_tracks(
                    query=fq,
                    limit=target_count - len(found_tracks) + 6,
                    proxy=active_proxy,
                )
                for tr in sim.get("tracks") or []:
                    if tr["id"] in seen_ids:
                        continue
                    seen_ids.add(tr["id"])
                    tr["mood_tag"] = norm_mood if norm_mood != "any" else random.choice(["energetic", "chill", "night"])
                    found_tracks.append(tr)
                    if len(found_tracks) >= target_count:
                        break
            except Exception:
                continue

    if prefetch and found_tracks:
        _prefetch_tracks_background(found_tracks, proxy=active_proxy, genius_token=genius_token)

    return {
        "mood": norm_mood,
        "model_used": active_model,
        "tracks": found_tracks[:target_count],
        "taste_summary": {
            "liked_count": len(profile["liked"]),
            "top_played_count": len(profile["top_played"]),
            "disliked_count": len(profile["disliked_ids"]),
        },
    }


async def prepare_offline_wave_pool(
    mood: str = "any",
    target_count: int = 20,
    played_ids: list[str] | None = None,
    replace_all: bool = False,
) -> dict[str, Any]:
    """Формирует и ставит на скачивание системный офлайн-плейлист 'My Wave Offline' (20 треков)."""
    pl = db.get_or_create_playlist(WAVE_OFFLINE_PLAYLIST_NAME)
    playlist_id = int(pl["id"])

    existing_tracks = db.get_playlist_tracks(playlist_id)
    if replace_all:
        for t in existing_tracks:
            db.remove_track_from_playlist(playlist_id, t["id"])
        existing_tracks = []
    elif played_ids:
        played_set = set(played_ids)
        for t in existing_tracks:
            if t["id"] in played_set:
                db.remove_track_from_playlist(playlist_id, t["id"])
        existing_tracks = db.get_playlist_tracks(playlist_id)

    # Убираем дизлайкнутые, если они вдруг остались
    profile = db.get_taste_profile()
    disliked_ids = profile["disliked_ids"]
    for t in list(existing_tracks):
        if t["id"] in disliked_ids:
            db.remove_track_from_playlist(playlist_id, t["id"])
    existing_tracks = db.get_playlist_tracks(playlist_id)

    needed = max(0, target_count - len(existing_tracks))
    exclude = [t["id"] for t in existing_tracks] + list(played_ids or [])

    added_tracks: list[dict[str, Any]] = []
    if needed > 0:
        batch = await generate_wave_batch(
            mood=mood,
            count=needed,
            exclude_ids=exclude,
            prefetch=False,
        )
        for tr in batch.get("tracks") or []:
            if db.add_track_to_playlist(playlist_id, tr):
                added_tracks.append(tr)

    # Запускаем фоновую подготовку MP3 + обложек + текстов (с отслеживанием прогресса в UI)
    prep = start_prepare_playlist(playlist_id, with_ai_karaoke=False)
    total_now = len(db.get_playlist_tracks(playlist_id))

    return {
        "playlist_id": playlist_id,
        "playlist_name": WAVE_OFFLINE_PLAYLIST_NAME,
        "added_count": len(added_tracks),
        "total_count": total_now,
        "prepare_status": prep,
    }
