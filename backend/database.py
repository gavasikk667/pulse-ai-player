from __future__ import annotations

import json
import sqlite3
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

if getattr(sys, "frozen", False):
    BASE_DIR = Path(sys.executable).resolve().parent
else:
    BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "pulse_player.db"

DEFAULT_SETTINGS: dict[str, str] = {
    "ollama_url": "http://localhost:11434",
    "ollama_model": "qwen3-vl:8b-instruct",
    "proxy": "",
    "genius_token": "",
    "audio_ducking": "0",
    "ducking_apps": "Discord.exe,TeamSpeak3.exe,ts3client_win64.exe,Telegram.exe",
    "discord_rpc": "1",
    "discord_client_id": "",
    "community_hub_url": "https://pulse-lyrics-hub.lyrics-hub-cloudflare.workers.dev",
    "community_share": "0",
    "ai_provider": "ollama",
    "api_base_url": "https://api.groq.com/openai/v1",
    "api_key": "",
    "api_model": "llama-3.3-70b-versatile",
    "lan_sync_enabled": "0",
    "sync_token": "",
    "whisper_model": "auto",
}

LYRICS_PRIORITY = {
    "none": 0,
    "genius_plain": 1,
    "lrc_synced": 2,
    "ai_synced": 3,
}


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db() -> None:
    with get_conn() as conn:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS playlists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS playlist_tracks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                playlist_id INTEGER NOT NULL,
                track_id TEXT NOT NULL,
                source TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                duration INTEGER NOT NULL DEFAULT 0,
                thumbnail TEXT NOT NULL DEFAULT '',
                webpage_url TEXT NOT NULL,
                added_at TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT '',
                audio_file TEXT NOT NULL DEFAULT '',
                cover_file TEXT NOT NULL DEFAULT '',
                lyrics_type TEXT NOT NULL DEFAULT 'none',
                lyrics_data TEXT NOT NULL DEFAULT '',
                mood_tag TEXT NOT NULL DEFAULT 'any',
                UNIQUE(playlist_id, track_id),
                FOREIGN KEY(playlist_id) REFERENCES playlists(id) ON DELETE CASCADE
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS track_feedback (
                track_id TEXT PRIMARY KEY,
                source TEXT NOT NULL DEFAULT 'youtube',
                title TEXT NOT NULL,
                artist TEXT NOT NULL,
                duration INTEGER NOT NULL DEFAULT 0,
                thumbnail TEXT NOT NULL DEFAULT '',
                webpage_url TEXT NOT NULL DEFAULT '',
                reaction INTEGER NOT NULL DEFAULT 0,
                play_count INTEGER NOT NULL DEFAULT 0,
                skip_count INTEGER NOT NULL DEFAULT 0,
                mood_tag TEXT NOT NULL DEFAULT 'any',
                last_played_at TEXT NOT NULL DEFAULT '',
                updated_at TEXT NOT NULL DEFAULT ''
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS lyrics_cache (
                cache_key TEXT PRIMARY KEY,
                artist TEXT NOT NULL,
                title TEXT NOT NULL,
                lyrics TEXT NOT NULL,
                synced INTEGER NOT NULL DEFAULT 0,
                lines_json TEXT NOT NULL DEFAULT '[]',
                lyrics_type TEXT NOT NULL DEFAULT 'genius_plain',
                genius_url TEXT NOT NULL DEFAULT '',
                source TEXT NOT NULL DEFAULT 'genius',
                updated_at TEXT NOT NULL
            );
            """
        )

        # Мягкие миграции для существующей БД
        for alter_sql in (
            "ALTER TABLE lyrics_cache ADD COLUMN synced INTEGER NOT NULL DEFAULT 0;",
            "ALTER TABLE lyrics_cache ADD COLUMN lines_json TEXT NOT NULL DEFAULT '[]';",
            "ALTER TABLE lyrics_cache ADD COLUMN lyrics_type TEXT NOT NULL DEFAULT 'genius_plain';",
            "ALTER TABLE playlist_tracks ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';",
            "ALTER TABLE playlist_tracks ADD COLUMN audio_file TEXT NOT NULL DEFAULT '';",
            "ALTER TABLE playlist_tracks ADD COLUMN cover_file TEXT NOT NULL DEFAULT '';",
            "ALTER TABLE playlist_tracks ADD COLUMN lyrics_type TEXT NOT NULL DEFAULT 'none';",
            "ALTER TABLE playlist_tracks ADD COLUMN lyrics_data TEXT NOT NULL DEFAULT '';",
            "ALTER TABLE playlist_tracks ADD COLUMN mood_tag TEXT NOT NULL DEFAULT 'any';",
        ):
            try:
                conn.execute(alter_sql)
            except sqlite3.OperationalError:
                pass

        for key, value in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?);",
                (key, value),
            )

        now = datetime.now(timezone.utc).isoformat()
        conn.execute(
            "INSERT OR IGNORE INTO playlists (name, created_at) VALUES (?, ?);",
            ("Любимое", now),
        )


def get_settings() -> dict[str, str]:
    with get_conn() as conn:
        rows = conn.execute("SELECT key, value FROM settings;").fetchall()
    result = dict(DEFAULT_SETTINGS)
    for row in rows:
        result[row["key"]] = row["value"]
    return result


def update_settings(updates: dict[str, str]) -> dict[str, str]:
    allowed = set(DEFAULT_SETTINGS.keys())
    with get_conn() as conn:
        for key, value in updates.items():
            if key in allowed:
                conn.execute(
                    """
                    INSERT INTO settings (key, value) VALUES (?, ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value;
                    """,
                    (key, value.strip()),
                )
    return get_settings()


def get_cached_lyrics(cache_key: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT cache_key, artist, title, lyrics, synced, lines_json, lyrics_type, genius_url, source, updated_at
            FROM lyrics_cache
            WHERE cache_key = ?;
            """,
            (cache_key,),
        ).fetchone()
    if not row:
        return None
    data = dict(row)
    data["synced"] = bool(data.get("synced"))
    try:
        data["lines"] = json.loads(data.get("lines_json") or "[]")
    except Exception:
        data["lines"] = []
    if not data.get("lyrics_type"):
        if str(data.get("cache_key", "")).startswith("ai_sync::"):
            data["lyrics_type"] = "ai_synced"
        elif data["synced"]:
            data["lyrics_type"] = "lrc_synced"
        else:
            data["lyrics_type"] = "genius_plain"
    return data


def save_cached_lyrics(
    cache_key: str,
    artist: str,
    title: str,
    lyrics: str,
    synced: bool = False,
    lines: list[dict[str, Any]] | None = None,
    lyrics_type: str | None = None,
    genius_url: str = "",
    source: str = "genius",
) -> None:
    now = datetime.now(timezone.utc).isoformat()
    resolved_type = lyrics_type or (
        "ai_synced" if cache_key.startswith("ai_sync::") else ("lrc_synced" if synced else "genius_plain")
    )
    lines_json = json.dumps(lines or [], ensure_ascii=False)
    with get_conn() as conn:
        # Никогда не перезаписываем приоритетный ai_synced автоматическим поиском
        existing = conn.execute(
            "SELECT lyrics_type FROM lyrics_cache WHERE cache_key = ?;",
            (cache_key,),
        ).fetchone()
        if existing and existing["lyrics_type"] == "ai_synced" and resolved_type != "ai_synced":
            return

        conn.execute(
            """
            INSERT INTO lyrics_cache
                (cache_key, artist, title, lyrics, synced, lines_json, lyrics_type, genius_url, source, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(cache_key) DO UPDATE SET
                artist = excluded.artist,
                title = excluded.title,
                lyrics = excluded.lyrics,
                synced = excluded.synced,
                lines_json = excluded.lines_json,
                lyrics_type = excluded.lyrics_type,
                genius_url = excluded.genius_url,
                source = excluded.source,
                updated_at = excluded.updated_at;
            """,
            (cache_key, artist, title, lyrics, int(synced), lines_json, resolved_type, genius_url, source, now),
        )


def update_track_offline_metadata(
    track_id: str,
    *,
    audio_file: str | None = None,
    cover_file: str | None = None,
    lyrics_type: str | None = None,
    lyrics_data: Any = None,
) -> None:
    """Обновляет офлайн-файлы и текст трека во всех плейлистах (с защитой ai_synced от перезаписи)."""
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT id, lyrics_type FROM playlist_tracks WHERE track_id = ?;",
            (track_id,),
        ).fetchall()
        for row in rows:
            sets = ["updated_at = ?"]
            params: list[Any] = [now]
            if audio_file is not None:
                sets.append("audio_file = ?")
                params.append(audio_file)
            if cover_file is not None:
                sets.append("cover_file = ?")
                params.append(cover_file)
            if lyrics_type is not None:
                cur_prio = LYRICS_PRIORITY.get(row["lyrics_type"] or "none", 0)
                new_prio = LYRICS_PRIORITY.get(lyrics_type, 0)
                # ai_synced перезаписывается только новым ai_synced, никогда не понижается
                if new_prio >= cur_prio:
                    sets.append("lyrics_type = ?")
                    params.append(lyrics_type)
                    serialized = (
                        json.dumps(lyrics_data, ensure_ascii=False)
                        if isinstance(lyrics_data, (list, dict))
                        else str(lyrics_data or "")
                    )
                    sets.append("lyrics_data = ?")
                    params.append(serialized)
            params.append(row["id"])
            conn.execute(f"UPDATE playlist_tracks SET {', '.join(sets)} WHERE id = ?;", params)


def list_playlists() -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT p.id, p.name, p.created_at, COUNT(pt.id) AS track_count
            FROM playlists p
            LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
            GROUP BY p.id
            ORDER BY p.id ASC;
            """
        ).fetchall()
    return [dict(row) for row in rows]


def create_playlist(name: str) -> dict[str, Any]:
    clean_name = name.strip()
    if not clean_name:
        raise ValueError("Название плейлиста не может быть пустым.")
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO playlists (name, created_at) VALUES (?, ?);",
                (clean_name, now),
            )
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"Плейлист «{clean_name}» уже существует.") from exc
        playlist_id = cur.lastrowid
    return {"id": playlist_id, "name": clean_name, "created_at": now, "track_count": 0}


def delete_playlist(playlist_id: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM playlists WHERE id = ?;", (playlist_id,))
        return cur.rowcount > 0


def get_playlist_tracks(playlist_id: int) -> list[dict[str, Any]]:
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT track_id AS id, source, title, artist, duration, thumbnail, webpage_url,
                   added_at, updated_at, audio_file, cover_file, lyrics_type, lyrics_data, mood_tag
            FROM playlist_tracks
            WHERE playlist_id = ?
            ORDER BY id DESC;
            """,
            (playlist_id,),
        ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        d = dict(row)
        d["updated_at"] = d.get("updated_at") or d.get("added_at") or ""
        d["mood_tag"] = d.get("mood_tag") or "any"
        result.append(d)
    return result


def get_or_create_playlist(name: str) -> dict[str, Any]:
    clean_name = name.strip()
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        row = conn.execute("SELECT id, name, created_at FROM playlists WHERE name = ?;", (clean_name,)).fetchone()
        if row:
            return dict(row)
        cur = conn.execute("INSERT INTO playlists (name, created_at) VALUES (?, ?);", (clean_name, now))
        return {"id": cur.lastrowid, "name": clean_name, "created_at": now}


def add_track_to_playlist(playlist_id: int, track: dict[str, Any]) -> bool:
    now = datetime.now(timezone.utc).isoformat()
    mood_tag = str(track.get("mood_tag") or "any").strip() or "any"
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT OR IGNORE INTO playlist_tracks
                (playlist_id, track_id, source, title, artist, duration, thumbnail, webpage_url, added_at, updated_at, mood_tag)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                playlist_id,
                str(track["id"]),
                str(track.get("source", "youtube")),
                str(track.get("title", "Без названия")),
                str(track.get("artist", "Неизвестный исполнитель")),
                int(track.get("duration") or 0),
                str(track.get("thumbnail") or ""),
                str(track["webpage_url"]),
                now,
                now,
                mood_tag,
            ),
        )
        return cur.rowcount > 0


def remove_track_from_playlist(playlist_id: int, track_id: str) -> bool:
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?;",
            (playlist_id, track_id),
        )
        return cur.rowcount > 0


def set_track_reaction(track: dict[str, Any], reaction: int) -> dict[str, Any]:
    """Сохраняет реакцию пользователя: 1 = лайк, -1 = дизлайк, 0 = нейтрально."""
    val = 1 if reaction > 0 else (-1 if reaction < 0 else 0)
    now = datetime.now(timezone.utc).isoformat()
    track_id = str(track["id"])
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO track_feedback
                (track_id, source, title, artist, duration, thumbnail, webpage_url, reaction, mood_tag, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(track_id) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE track_feedback.duration END,
                thumbnail = CASE WHEN excluded.thumbnail != '' THEN excluded.thumbnail ELSE track_feedback.thumbnail END,
                webpage_url = CASE WHEN excluded.webpage_url != '' THEN excluded.webpage_url ELSE track_feedback.webpage_url END,
                reaction = excluded.reaction,
                updated_at = excluded.updated_at;
            """,
            (
                track_id,
                str(track.get("source", "youtube")),
                str(track.get("title", "Без названия")),
                str(track.get("artist", "Неизвестный исполнитель")),
                int(track.get("duration") or 0),
                str(track.get("thumbnail") or ""),
                str(track.get("webpage_url") or ""),
                val,
                str(track.get("mood_tag") or "any"),
                now,
            ),
        )
        # Синхронизируем лайк с плейлистом «Любимое», а дизлайк убираем из «Любимое» и «My Wave Offline»
        fav_row = conn.execute("SELECT id FROM playlists WHERE name = 'Любимое';").fetchone()
        if fav_row:
            if val == 1 and track.get("webpage_url"):
                conn.execute(
                    """
                    INSERT OR IGNORE INTO playlist_tracks
                        (playlist_id, track_id, source, title, artist, duration, thumbnail, webpage_url, added_at, updated_at, mood_tag)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                    """,
                    (
                        fav_row["id"],
                        track_id,
                        str(track.get("source", "youtube")),
                        str(track.get("title", "Без названия")),
                        str(track.get("artist", "Неизвестный исполнитель")),
                        int(track.get("duration") or 0),
                        str(track.get("thumbnail") or ""),
                        str(track.get("webpage_url") or ""),
                        now,
                        now,
                        str(track.get("mood_tag") or "any"),
                    ),
                )
            elif val <= 0:
                conn.execute(
                    "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?;",
                    (fav_row["id"], track_id),
                )
        if val == -1:
            wave_row = conn.execute("SELECT id FROM playlists WHERE name = 'My Wave Offline';").fetchone()
            if wave_row:
                conn.execute(
                    "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?;",
                    (wave_row["id"], track_id),
                )
    return {"track_id": track_id, "reaction": val}


def record_track_event(track: dict[str, Any], event_type: str) -> dict[str, Any]:
    """Фиксирует событие прослушивания ('play' — дослушан/проигран >15с, 'skip' — пропущен в первые 15с)."""
    now = datetime.now(timezone.utc).isoformat()
    track_id = str(track["id"])
    inc_play = 1 if event_type == "play" else 0
    inc_skip = 1 if event_type == "skip" else 0
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO track_feedback
                (track_id, source, title, artist, duration, thumbnail, webpage_url, play_count, skip_count, mood_tag, last_played_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(track_id) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                play_count = track_feedback.play_count + ?,
                skip_count = track_feedback.skip_count + ?,
                last_played_at = excluded.last_played_at,
                updated_at = excluded.updated_at;
            """,
            (
                track_id,
                str(track.get("source", "youtube")),
                str(track.get("title", "Без названия")),
                str(track.get("artist", "Неизвестный исполнитель")),
                int(track.get("duration") or 0),
                str(track.get("thumbnail") or ""),
                str(track.get("webpage_url") or ""),
                inc_play,
                inc_skip,
                str(track.get("mood_tag") or "any"),
                now,
                now,
                inc_play,
                inc_skip,
            ),
        )
        row = conn.execute(
            "SELECT track_id, reaction, play_count, skip_count FROM track_feedback WHERE track_id = ?;",
            (track_id,),
        ).fetchone()
    return dict(row) if row else {"track_id": track_id, "reaction": 0, "play_count": inc_play, "skip_count": inc_skip}


def get_track_playlist_ids(track_id: str) -> list[int]:
    with get_conn() as conn:
        rows = conn.execute(
            "SELECT playlist_id FROM playlist_tracks WHERE track_id = ?;",
            (track_id,),
        ).fetchall()
    return [int(r["playlist_id"]) for r in rows]


def get_all_reactions() -> dict[str, int]:
    """Возвращает карту {track_id: reaction} для быстрого отображения лайков/дизлайков в UI."""
    with get_conn() as conn:
        rows = conn.execute("SELECT track_id, reaction FROM track_feedback WHERE reaction != 0;").fetchall()
        fav_rows = conn.execute(
            """
            SELECT pt.track_id
            FROM playlist_tracks pt
            JOIN playlists p ON p.id = pt.playlist_id
            WHERE p.name = 'Любимое';
            """
        ).fetchall()
    result: dict[str, int] = {r["track_id"]: 1 for r in fav_rows}
    for row in rows:
        result[row["track_id"]] = int(row["reaction"])
    return result


def get_taste_profile() -> dict[str, Any]:
    """Собирает профиль вкусов пользователя для ИИ-движка «Моей волны»."""
    with get_conn() as conn:
        liked_rows = conn.execute(
            """
            SELECT track_id AS id, title, artist, webpage_url, reaction, play_count, skip_count
            FROM track_feedback
            WHERE reaction = 1
            ORDER BY updated_at DESC
            LIMIT 10;
            """
        ).fetchall()
        liked = [dict(r) for r in liked_rows]
        liked_ids = {t["id"] for t in liked}

        # Дополняем вкусы треками из ВСЕХ пользовательских плейлистов (кроме системного My Wave Offline)
        if len(liked) < 12:
            pl_rows = conn.execute(
                """
                SELECT pt.track_id AS id, pt.title, pt.artist, pt.webpage_url
                FROM playlist_tracks pt
                JOIN playlists p ON p.id = pt.playlist_id
                WHERE p.name != 'My Wave Offline'
                ORDER BY CASE WHEN p.name = 'Любимое' THEN 0 ELSE 1 END, pt.id DESC
                LIMIT 20;
                """
            ).fetchall()
            for r in pl_rows:
                d = dict(r)
                if d["id"] not in liked_ids:
                    liked.append(d)
                    liked_ids.add(d["id"])
                    if len(liked) >= 12:
                        break

        top_played_rows = conn.execute(
            """
            SELECT track_id AS id, title, artist, webpage_url, play_count
            FROM track_feedback
            WHERE play_count > 0 AND reaction >= 0
            ORDER BY play_count DESC, last_played_at DESC
            LIMIT 5;
            """
        ).fetchall()

        disliked_rows = conn.execute(
            """
            SELECT track_id AS id, title, artist, reaction, skip_count
            FROM track_feedback
            WHERE reaction = -1 OR (skip_count >= 2 AND reaction <= 0)
            ORDER BY updated_at DESC
            LIMIT 30;
            """
        ).fetchall()

        all_disliked_ids_rows = conn.execute(
            "SELECT track_id FROM track_feedback WHERE reaction = -1;"
        ).fetchall()

        recent_rows = conn.execute(
            """
            SELECT track_id AS id, title, artist, last_played_at
            FROM track_feedback
            WHERE last_played_at != ''
            ORDER BY last_played_at DESC
            LIMIT 15;
            """
        ).fetchall()

    return {
        "liked": liked,
        "top_played": [dict(r) for r in top_played_rows],
        "disliked": [dict(r) for r in disliked_rows],
        "disliked_ids": {r["track_id"] for r in all_disliked_ids_rows},
        "recent_played": [dict(r) for r in recent_rows],
        "recent_ids": {r["id"] for r in recent_rows},
    }


def get_taste_stats() -> dict[str, Any]:
    """Возвращает расширенную статистику вкусов пользователя («Твой вайб / Итоги»)."""
    with get_conn() as conn:
        totals = conn.execute(
            """
            SELECT
                COALESCE(SUM(play_count), 0) AS total_plays,
                COALESCE(SUM(play_count * CASE WHEN duration > 0 THEN duration ELSE 180 END), 0) AS total_seconds,
                COALESCE(SUM(CASE WHEN reaction = 1 THEN 1 ELSE 0 END), 0) AS likes,
                COALESCE(SUM(CASE WHEN reaction = -1 THEN 1 ELSE 0 END), 0) AS dislikes
            FROM track_feedback;
            """
        ).fetchone()
        top_artists_rows = conn.execute(
            """
            SELECT artist,
                   SUM(play_count) AS plays,
                   SUM(play_count + CASE WHEN reaction = 1 THEN 2 ELSE 0 END) AS score
            FROM track_feedback
            WHERE reaction >= 0 AND artist != ''
            GROUP BY artist
            ORDER BY score DESC
            LIMIT 8;
            """
        ).fetchall()
        top_tracks_rows = conn.execute(
            """
            SELECT track_id AS id, source, title, artist, duration, thumbnail, webpage_url, play_count, reaction
            FROM track_feedback
            WHERE reaction >= 0 AND webpage_url != '' AND (play_count > 0 OR reaction = 1)
            ORDER BY play_count DESC, reaction DESC, updated_at DESC
            LIMIT 10;
            """
        ).fetchall()
        pl_tracks_count = conn.execute(
            """
            SELECT COUNT(DISTINCT pt.track_id) AS cnt
            FROM playlist_tracks pt
            JOIN playlists p ON p.id = pt.playlist_id
            WHERE p.name != 'My Wave Offline';
            """
        ).fetchone()
    return {
        "total_plays": int(totals["total_plays"] or 0),
        "total_minutes": int((totals["total_seconds"] or 0) // 60),
        "likes": int(totals["likes"] or 0),
        "dislikes": int(totals["dislikes"] or 0),
        "playlist_tracks": int(pl_tracks_count["cnt"] or 0),
        "top_artists": [r["artist"] for r in top_artists_rows if r["artist"]],
        "top_artists_detail": [dict(r) for r in top_artists_rows if r["artist"]],
        "top_tracks": [dict(r) for r in top_tracks_rows],
    }


def get_setting(key: str, default: str = "") -> str:
    return get_settings().get(key, default)


def set_setting(key: str, value: str) -> None:
    update_settings({key: str(value)})


def get_or_create_sync_token() -> str:
    """Возвращает случайный 32+ байтовый токен сопряжения (создаёт при первом вызове)."""
    import secrets

    tok = get_setting("sync_token", "").strip()
    if len(tok) >= 32:
        return tok
    tok = secrets.token_urlsafe(32)
    set_setting("sync_token", tok)
    return tok


def rotate_sync_token() -> str:
    """Генерирует новый 32+ байтовый токен сопряжения."""
    import secrets

    tok = secrets.token_urlsafe(32)
    set_setting("sync_token", tok)
    return tok
