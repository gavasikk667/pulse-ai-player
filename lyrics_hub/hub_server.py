from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import re
import sqlite3
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

DB_PATH = Path(os.environ.get("HUB_DB_PATH", str(Path(__file__).resolve().parent / "hub_lyrics.db")))
MAX_BODY_BYTES = 200 * 1024  # 200 KB
MAX_LINES_JSON_BYTES = 100 * 1024  # 100 KB
_TAG_RE = re.compile(r"<[^>]*>")
_CTRL_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]")
_TRACK_ID_RE = re.compile(r"^[A-Za-z0-9:_\-./]{3,120}$")


def _sanitize_text(val: str, max_len: int) -> str:
    cleaned = _CTRL_RE.sub("", _TAG_RE.sub("", str(val or ""))).strip()
    return cleaned[:max_len]


def _client_hash(request: Request) -> str:
    fwd = request.headers.get("x-forwarded-for", "")
    ip = fwd.split(",")[0].strip() if fwd else (request.client.host if request.client else "unknown")
    salt = os.environ.get("PULSE_HUB_RATE_SALT", "pulse-hub-v1")
    return hashlib.sha256(f"{salt}:{ip}".encode("utf-8")).hexdigest()[:32]


def _require_admin(secret_header: str | None) -> None:
    expected = os.environ.get("PULSE_HUB_ADMIN_SECRET", "").strip()
    if not expected:
        raise HTTPException(status_code=503, detail="Admin endpoints disabled.")
    if not secret_header or not hmac.compare_digest(secret_header, expected):
        raise HTTPException(status_code=403, detail="Forbidden.")


app = FastAPI(title="Pulse Community Lyrics Hub", version="1.1.0", docs_url=None, redoc_url=None)

_allowed_origins_env = os.environ.get("PULSE_HUB_ALLOWED_ORIGINS", "").strip()
_allowed_origins = (
    [o.strip() for o in _allowed_origins_env.split(",") if o.strip()]
    if _allowed_origins_env
    else [
        "http://127.0.0.1:8765",
        "http://localhost:8765",
        "capacitor://localhost",
        "https://localhost",
    ]
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "X-Admin-Secret"],
)


@app.middleware("http")
async def security_and_size_middleware(request: Request, call_next):
    content_length = request.headers.get("content-length")
    if content_length and content_length.isdigit() and int(content_length) > MAX_BODY_BYTES:
        return JSONResponse({"detail": "Payload too large."}, status_code=413)
    try:
        response = await call_next(request)
    except Exception:
        return JSONResponse({"detail": "Internal server error."}, status_code=500)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Content-Security-Policy", "default-src 'none'")
    return response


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
                votes_up INTEGER NOT NULL DEFAULT 1,
                votes_down INTEGER NOT NULL DEFAULT 0,
                offset_sum REAL NOT NULL DEFAULT 0.0,
                offset_count INTEGER NOT NULL DEFAULT 0,
                updated_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS lyrics_votes (
                track_id TEXT NOT NULL,
                client_hash TEXT NOT NULL,
                vote INTEGER NOT NULL,
                created_at TEXT NOT NULL,
                PRIMARY KEY (track_id, client_hash)
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS lyrics_revisions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                track_id TEXT NOT NULL,
                artist TEXT NOT NULL,
                title TEXT NOT NULL,
                duration INTEGER NOT NULL DEFAULT 0,
                lyrics_type TEXT NOT NULL DEFAULT 'ai_synced',
                source TEXT NOT NULL DEFAULT 'community_ai',
                lines_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS rate_limits (
                bucket_key TEXT PRIMARY KEY,
                count INTEGER NOT NULL DEFAULT 0,
                window_start INTEGER NOT NULL
            );
            """
        )


def _check_rate_limit(conn: sqlite3.Connection, bucket_key: str, max_requests: int, window_sec: int) -> None:
    now = int(time.time())
    row = conn.execute(
        "SELECT count, window_start FROM rate_limits WHERE bucket_key = ?;",
        (bucket_key,),
    ).fetchone()
    if not row or now - int(row["window_start"]) >= window_sec:
        conn.execute(
            """
            INSERT INTO rate_limits (bucket_key, count, window_start)
            VALUES (?, 1, ?)
            ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start = excluded.window_start;
            """,
            (bucket_key, now),
        )
        return
    if int(row["count"]) >= max_requests:
        raise HTTPException(status_code=429, detail="Rate limit exceeded.")
    conn.execute("UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?;", (bucket_key,))


@app.on_event("startup")
def on_startup() -> None:
    init_hub_db()


class LyricLine(BaseModel):
    model_config = ConfigDict(extra="ignore")
    time: float = Field(..., ge=0.0, le=7200.0)
    text: str = Field(..., min_length=1, max_length=300)
    singer: str | None = Field(default=None, max_length=120)

    @field_validator("time")
    @classmethod
    def finite_time(cls, v: float) -> float:
        if not math.isfinite(v):
            raise ValueError("time must be finite")
        return v


class SubmitLyricsRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    track_id: str = Field(..., min_length=3, max_length=120)
    artist: str = Field(default="", max_length=200)
    title: str = Field(..., min_length=1, max_length=250)
    duration: int = Field(default=0, ge=0, le=7200)
    lyrics_type: str = Field(default="ai_synced", pattern="^(ai_synced|lrc_synced)$")
    source: str = Field(default="community_ai", max_length=80)
    lines: list[LyricLine] = Field(..., min_length=3, max_length=400)


class VoteRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")
    vote: int = Field(..., ge=-1, le=1)
    offset_sec: float = Field(default=0.0, ge=-10.0, le=10.0)


@app.get("/api/hub/health")
async def hub_health() -> dict[str, Any]:
    with get_conn() as conn:
        cnt = conn.execute("SELECT COUNT(*) AS c FROM community_lyrics;").fetchone()["c"]
    return {"status": "ok", "tracks_count": int(cnt)}


@app.get("/api/hub/list")
async def hub_list_lyrics(request: Request, q: str = "", limit: int = 50) -> dict[str, Any]:
    ch = _client_hash(request)
    clean_q = _sanitize_text(q, 100)
    lim = max(1, min(100, int(limit or 50)))
    with get_conn() as conn:
        _check_rate_limit(conn, f"list:{ch}", 60, 60)
        if clean_q:
            like = f"%{clean_q}%"
            rows = conn.execute(
                """
                SELECT track_id, artist, title, duration, lyrics_type, source, votes_up, votes_down, updated_at
                FROM community_lyrics
                WHERE NOT (votes_down >= 3 AND votes_down > votes_up)
                  AND (artist LIKE ? OR title LIKE ?)
                ORDER BY votes_up DESC, updated_at DESC
                LIMIT ?;
                """,
                (like, like, lim),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT track_id, artist, title, duration, lyrics_type, source, votes_up, votes_down, updated_at
                FROM community_lyrics
                WHERE NOT (votes_down >= 3 AND votes_down > votes_up)
                ORDER BY updated_at DESC
                LIMIT ?;
                """,
                (lim,),
            ).fetchall()
    items = [
        {
            "track_id": r["track_id"],
            "artist": r["artist"],
            "title": r["title"],
            "duration": int(r["duration"] or 0),
            "lyrics_type": r["lyrics_type"],
            "source": r["source"],
            "votes_up": int(r["votes_up"] or 0),
            "votes_down": int(r["votes_down"] or 0),
            "verified": int(r["votes_up"] or 0) >= 3 and int(r["votes_up"] or 0) > int(r["votes_down"] or 0),
            "updated_at": r["updated_at"],
        }
        for r in rows
    ]
    return {"tracks": items, "total": len(items)}


@app.get("/api/hub/lyrics/{track_id:path}")
async def hub_get_lyrics(track_id: str, request: Request) -> dict[str, Any]:
    tid = track_id.strip()
    if not _TRACK_ID_RE.match(tid):
        raise HTTPException(status_code=400, detail="Invalid track_id.")

    ch = _client_hash(request)
    with get_conn() as conn:
        _check_rate_limit(conn, f"get:{ch}", 120, 60)
        row = conn.execute(
            """
            SELECT track_id, artist, title, duration, lyrics_type, source, lines_json,
                   votes_up, votes_down, offset_sum, offset_count, updated_at
            FROM community_lyrics
            WHERE track_id = ?;
            """,
            (tid,),
        ).fetchone()

    if not row:
        raise HTTPException(status_code=404, detail="Lyrics not found in Pulse Hub.")

    if row["votes_down"] >= 3 and row["votes_down"] > row["votes_up"]:
        raise HTTPException(status_code=404, detail="Entry hidden by community votes.")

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
async def hub_submit_lyrics(payload: SubmitLyricsRequest, request: Request) -> dict[str, Any]:
    tid = _sanitize_text(payload.track_id, 120)
    title = _sanitize_text(payload.title, 250)
    artist = _sanitize_text(payload.artist, 200)
    source = _sanitize_text(payload.source, 80) or "community_ai"
    if not _TRACK_ID_RE.match(tid) or not title:
        raise HTTPException(status_code=400, detail="Invalid track_id or title.")

    lines_clean: list[dict[str, Any]] = []
    for ln in payload.lines:
        txt = _sanitize_text(ln.text, 300)
        if not txt:
            continue
        item: dict[str, Any] = {"time": round(float(ln.time), 2), "text": txt}
        if ln.singer:
            s = _sanitize_text(ln.singer, 120)
            if s:
                item["singer"] = s
        lines_clean.append(item)

    if len(lines_clean) < 3:
        raise HTTPException(status_code=400, detail="Too few valid lyric lines.")

    lines_json = json.dumps(lines_clean, ensure_ascii=False)
    if len(lines_json.encode("utf-8")) > MAX_LINES_JSON_BYTES:
        raise HTTPException(status_code=413, detail="Lyrics payload too large.")

    ch = _client_hash(request)
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        _check_rate_limit(conn, f"submit:{ch}", 15, 3600)
        existing = conn.execute(
            "SELECT artist, title, duration, lyrics_type, source, lines_json, votes_up, votes_down FROM community_lyrics WHERE track_id = ?;",
            (tid,),
        ).fetchone()
        if existing and existing["votes_up"] >= 3 and existing["votes_up"] > existing["votes_down"]:
            return {"ok": True, "status": "kept_verified", "track_id": tid}

        if existing:
            conn.execute(
                """
                INSERT INTO lyrics_revisions (track_id, artist, title, duration, lyrics_type, source, lines_json, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    tid,
                    existing["artist"],
                    existing["title"],
                    existing["duration"],
                    existing["lyrics_type"],
                    existing["source"],
                    existing["lines_json"],
                    now,
                ),
            )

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
            (tid, artist, title, payload.duration, payload.lyrics_type, source, lines_json, now),
        )
    return {"ok": True, "status": "saved", "track_id": tid, "lines_count": len(lines_clean)}


@app.post("/api/hub/lyrics/{track_id:path}/vote")
async def hub_vote_lyrics(track_id: str, payload: VoteRequest, request: Request) -> dict[str, Any]:
    tid = track_id.strip()
    if not _TRACK_ID_RE.match(tid):
        raise HTTPException(status_code=400, detail="Invalid track_id.")
    if payload.vote == 0:
        raise HTTPException(status_code=400, detail="Specify vote: 1 or -1.")

    ch = _client_hash(request)
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        _check_rate_limit(conn, f"vote:{ch}", 30, 3600)
        row = conn.execute(
            "SELECT votes_up, votes_down, offset_sum, offset_count FROM community_lyrics WHERE track_id = ?;",
            (tid,),
        ).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Track not found in Hub.")

        prev = conn.execute(
            "SELECT vote FROM lyrics_votes WHERE track_id = ? AND client_hash = ?;",
            (tid, ch),
        ).fetchone()
        if prev:
            return {
                "ok": True,
                "already_voted": True,
                "votes_up": int(row["votes_up"]),
                "votes_down": int(row["votes_down"]),
            }

        conn.execute(
            "INSERT INTO lyrics_votes (track_id, client_hash, vote, created_at) VALUES (?, ?, ?, ?);",
            (tid, ch, payload.vote, now),
        )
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
            (up, down, off_sum, off_cnt, tid),
        )
    return {"ok": True, "votes_up": up, "votes_down": down}


@app.delete("/api/hub/admin/lyrics/{track_id:path}")
async def hub_admin_delete(
    track_id: str,
    x_admin_secret: str | None = Header(default=None),
) -> dict[str, Any]:
    _require_admin(x_admin_secret)
    tid = track_id.strip()
    if not _TRACK_ID_RE.match(tid):
        raise HTTPException(status_code=400, detail="Invalid track_id.")
    with get_conn() as conn:
        conn.execute("DELETE FROM community_lyrics WHERE track_id = ?;", (tid,))
        conn.execute("DELETE FROM lyrics_votes WHERE track_id = ?;", (tid,))
    return {"ok": True, "deleted": tid}


@app.post("/api/hub/admin/lyrics/{track_id:path}/rollback")
async def hub_admin_rollback(
    track_id: str,
    x_admin_secret: str | None = Header(default=None),
) -> dict[str, Any]:
    _require_admin(x_admin_secret)
    tid = track_id.strip()
    if not _TRACK_ID_RE.match(tid):
        raise HTTPException(status_code=400, detail="Invalid track_id.")
    now = datetime.now(timezone.utc).isoformat()
    with get_conn() as conn:
        rev = conn.execute(
            """
            SELECT id, artist, title, duration, lyrics_type, source, lines_json
            FROM lyrics_revisions
            WHERE track_id = ?
            ORDER BY id DESC
            LIMIT 1;
            """,
            (tid,),
        ).fetchone()
        if not rev:
            raise HTTPException(status_code=404, detail="No previous revision found.")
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
            (tid, rev["artist"], rev["title"], rev["duration"], rev["lyrics_type"], rev["source"], rev["lines_json"], now),
        )
        conn.execute("DELETE FROM lyrics_revisions WHERE id = ?;", (rev["id"],))
    return {"ok": True, "rolled_back": tid, "revision_id": int(rev["id"])}


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8790"))
    uvicorn.run(app, host="0.0.0.0", port=port)
