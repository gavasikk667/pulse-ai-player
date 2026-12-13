from __future__ import annotations

import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

DB_PATH = Path(os.environ.get("HUB_DB_PATH", str(Path(__file__).resolve().parent / "hub_lyrics.db")))

app = FastAPI(title="Pulse Community Lyrics Hub", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15.0)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_hub_db() -> None:
    with get_conn() as conn:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS community_lyrics (
                track_id TEXT PRIMARY KEY,
                artist TEXT NOT NULL,
                title TEXT NOT NULL,
                duration INTEGER NOT NULL DEFAULT 0,
                lyrics_type TEXT NOT NULL DEFAULT 'ai_synced',
                source TEXT NOT NULL DEFAULT 'community_ai',
                lines_json TEXT NOT NULL,
                votes_up INTEGER NOT NULL DEFAULT 0,
                votes_down INTEGER NOT NULL DEFAULT 0,
                offset_sum REAL NOT NULL DEFAULT 0.0,
                offset_count INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );
            """
        )


@app.on_event("startup")
def on_startup() -> None:
    init_hub_db()


class LyricLine(BaseModel):
    time: float = Field(..., ge=0.0, le=7200.0)
    text: str = Field(..., min_length=1, max_length=300)
    singer: str | None = Field(default=None, max_length=120)


class SubmitLyricsRequest(BaseModel):
    track_id: str = Field(..., min_length=3, max_length=120)
    artist: str = Field(default="", max_length=200)
    title: str = Field(..., min_length=1, max_length=250)
    duration: int = Field(default=0, ge=0, le=7200)
    lyrics_type: str = Field(default="ai_synced", pattern="^(ai_synced|lrc_synced)$")
    source: str = Field(default="community_ai", max_length=80)
    lines: list[LyricLine] = Field(..., min_length=3, max_length=400)


class VoteRequest(BaseModel):
    vote: int = Field(..., ge=-1, le=1)
    offset_sec: float = Field(default=0.0, ge=-10.0, le=10.0)


@app.get("/api/hub/health")
async def hub_health() -> dict[str, Any]:
    with get_conn() as conn:
        cnt = conn.execute("SELECT COUNT(*) AS c FROM community_lyrics;").fetchone()["c"]
    return {"status": "ok", "tracks_count": int(cnt)}


@app.get("/api/hub/lyrics/{track_id:path}")
async def hub_get_lyrics(track_id: str) -> dict[str, Any]:
    with get_conn() as conn:
        row = conn.execute(
            """
            SELECT track_id, artist, title, duration, lyrics_type, source, lines_json,
                   votes_up, votes_down, offset_sum, offset_count, updated_at
            FROM community_lyrics
            WHERE track_id = ?;
            """,
            (track_id.strip(),),
        ).fetchone()

    if not row:
        raise HTTPException(status_code=404, detail="Караоке для этого трека ещё нет в Pulse Hub.")

    # Скрываем сильно заминусованные записи (если дизлайков >= 3 и больше лайков)
    if row["votes_down"] >= 3 and row["votes_down"] > row["votes_up"]:
        raise HTTPException(status_code=404, detail="Запись скрыта по оценкам сообщества.")

    lines = json.loads(row["lines_json"] or "[]")
    avg_offset = round(row["offset_sum"] / row["offset_count"], 2) if row["offset_count"] > 0 else 0.0
    if abs(avg_offset) >= 0.2:
        for ln in lines:
            ln["time"] = round(max(0.0, float(ln["time"]) - avg_offset), 2)

    return {
        "track_id": row["track_id"],
        "artist": row["artist"],
        "title": row["title"],
        "duration": row["duration"],
        "synced": True,
        "lyrics_type": row["lyrics_type"],
        "source": f"pulse_hub ({row['source']})",
        "lines": lines,
        "lyrics": "\n".join(str(x.get("text", "")) for x in lines),
        "votes_up": int(row["votes_up"]),
        "votes_down": int(row["votes_down"]),
        "verified": int(row["votes_up"]) >= 3 and int(row["votes_up"]) > int(row["votes_down"]),
        "updated_at": row["updated_at"],
    }


@app.post("/api/hub/lyrics")
async def hub_submit_lyrics(payload: SubmitLyricsRequest) -> dict[str, Any]:
    lines_clean: list[dict[str, Any]] = []
    for ln in payload.lines:
        item: dict[str, Any] = {"time": round(float(ln.time), 2), "text": ln.text.strip()}
        if ln.singer and ln.singer.strip():
            item["singer"] = ln.singer.strip()
        lines_clean.append(item)

    lines_json = json.dumps(lines_clean, ensure_ascii=False)
    if len(lines_json.encode("utf-8")) > 100_000:
        raise HTTPException(status_code=413, detail="Слишком большой объём текста.")

    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        existing = conn.execute(
            "SELECT votes_up, votes_down FROM community_lyrics WHERE track_id = ?;",
            (payload.track_id.strip(),),
        ).fetchone()
        # Защищаем уже проверенные сообществом эталонные таймкоды (votes_up >= 3) от случайной перезаписи
        if existing and existing["votes_up"] >= 3 and existing["votes_up"] > existing["votes_down"]:
            return {"ok": True, "status": "kept_verified", "track_id": payload.track_id}

        conn.execute(
            """
            INSERT INTO community_lyrics
                (track_id, artist, title, duration, lyrics_type, source, lines_json, votes_up, votes_down, offset_sum, offset_count, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0.0, 0, ?)
            ON CONFLICT(track_id) DO UPDATE SET
                artist = excluded.artist,
                title = excluded.title,
                duration = excluded.duration,
                lyrics_type = excluded.lyrics_type,
                source = excluded.source,
                lines_json = excluded.lines_json,
                votes_up = 1,
                votes_down = 0,
                offset_sum = 0.0,
                offset_count = 0,
                updated_at = excluded.updated_at;
            """,
            (
                payload.track_id.strip(),
                payload.artist.strip(),
                payload.title.strip(),
                payload.duration,
                payload.lyrics_type,
                payload.source.strip(),
                lines_json,
                now,
            ),
        )
    return {"ok": True, "status": "saved", "track_id": payload.track_id, "lines_count": len(lines_clean)}


@app.post("/api/hub/lyrics/{track_id:path}/vote")
async def hub_vote_lyrics(track_id: str, payload: VoteRequest) -> dict[str, Any]:
    if payload.vote == 0:
        raise HTTPException(status_code=400, detail="Укажите vote: 1 или -1.")
    with get_conn() as conn:
        row = conn.execute(
            "SELECT votes_up, votes_down, offset_sum, offset_count FROM community_lyrics WHERE track_id = ?;",
            (track_id.strip(),),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Запись не найдена в Hub.")

        up = int(row["votes_up"]) + (1 if payload.vote > 0 else 0)
        down = int(row["votes_down"]) + (1 if payload.vote < 0 else 0)
        off_sum = float(row["offset_sum"])
        off_cnt = int(row["offset_count"])
        if payload.vote > 0 and abs(payload.offset_sec) >= 0.1:
            off_sum += float(payload.offset_sec)
            off_cnt += 1

        conn.execute(
            """
            UPDATE community_lyrics
            SET votes_up = ?, votes_down = ?, offset_sum = ?, offset_count = ?
            WHERE track_id = ?;
            """,
            (up, down, off_sum, off_cnt, track_id.strip()),
        )
    return {"ok": True, "votes_up": up, "votes_down": down}


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8790"))
    uvicorn.run(app, host="0.0.0.0", port=port)
