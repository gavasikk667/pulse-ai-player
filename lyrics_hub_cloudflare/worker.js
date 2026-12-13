const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Health check
    if (request.method === "GET" && path === "/api/hub/health") {
      const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM community_lyrics;").first();
      return jsonResponse({ status: "ok", tracks_count: Number(row?.c || 0) });
    }

    // 2. Submit community AI karaoke
    if (request.method === "POST" && path === "/api/hub/lyrics") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ detail: "Некорректный JSON" }, 400);
      }

      const trackId = String(body.track_id || "").trim();
      const title = String(body.title || "").trim();
      const artist = String(body.artist || "").trim();
      const duration = Math.max(0, Math.min(7200, parseInt(body.duration || 0, 10) || 0));
      const lyricsType = body.lyrics_type === "lrc_synced" ? "lrc_synced" : "ai_synced";
      const source = String(body.source || "community_ai").slice(0, 80);
      const rawLines = Array.isArray(body.lines) ? body.lines : [];

      if (trackId.length < 3 || !title || rawLines.length < 3 || rawLines.length > 400) {
        return jsonResponse({ detail: "Неверные данные трека или текста." }, 400);
      }

      const linesClean = [];
      for (const ln of rawLines) {
        if (!ln || typeof ln !== "object") continue;
        const text = String(ln.text || "").trim().slice(0, 300);
        const time = Math.max(0, Math.min(7200, Number(ln.time) || 0));
        if (!text) continue;
        const item = { time: Math.round(time * 100) / 100, text };
        if (ln.singer && String(ln.singer).trim()) {
          item.singer = String(ln.singer).trim().slice(0, 120);
        }
        linesClean.push(item);
      }

      if (linesClean.length < 3) {
        return jsonResponse({ detail: "Слишком мало строк." }, 400);
      }

      const linesJson = JSON.stringify(linesClean);
      if (new TextEncoder().encode(linesJson).length > 100000) {
        return jsonResponse({ detail: "Слишком большой объём текста." }, 413);
      }

      const existing = await env.DB.prepare(
        "SELECT votes_up, votes_down FROM community_lyrics WHERE track_id = ?;"
      )
        .bind(trackId)
        .first();

      if (existing && existing.votes_up >= 3 && existing.votes_up > existing.votes_down) {
        return jsonResponse({ ok: true, status: "kept_verified", track_id: trackId });
      }

      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT INTO community_lyrics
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
          updated_at = excluded.updated_at;`
      )
        .bind(trackId, artist, title, duration, lyricsType, source, linesJson, now)
        .run();

      return jsonResponse({ ok: true, status: "saved", track_id: trackId, lines_count: linesClean.length });
    }

    // 3. Vote on community lyrics
    if (request.method === "POST" && path.startsWith("/api/hub/lyrics/") && path.endsWith("/vote")) {
      const encodedId = path.slice("/api/hub/lyrics/".length, -"/vote".length);
      const trackId = decodeURIComponent(encodedId).trim();
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ detail: "Некорректный JSON" }, 400);
      }
      const vote = Number(body.vote) > 0 ? 1 : Number(body.vote) < 0 ? -1 : 0;
      const offsetSec = Math.max(-10, Math.min(10, Number(body.offset_sec) || 0));
      if (!vote) {
        return jsonResponse({ detail: "Укажите vote: 1 или -1." }, 400);
      }

      const row = await env.DB.prepare(
        "SELECT votes_up, votes_down, offset_sum, offset_count FROM community_lyrics WHERE track_id = ?;"
      )
        .bind(trackId)
        .first();

      if (!row) {
        return jsonResponse({ detail: "Запись не найдена в Hub." }, 404);
      }

      const up = Number(row.votes_up) + (vote > 0 ? 1 : 0);
      const down = Number(row.votes_down) + (vote < 0 ? 1 : 0);
      let offSum = Number(row.offset_sum) || 0;
      let offCnt = Number(row.offset_count) || 0;
      if (vote > 0 && Math.abs(offsetSec) >= 0.1) {
        offSum += offsetSec;
        offCnt += 1;
      }

      await env.DB.prepare(
        "UPDATE community_lyrics SET votes_up = ?, votes_down = ?, offset_sum = ?, offset_count = ? WHERE track_id = ?;"
      )
        .bind(up, down, offSum, offCnt, trackId)
        .run();

      return jsonResponse({ ok: true, votes_up: up, votes_down: down });
    }

    // 4. Get community lyrics by track_id
    if (request.method === "GET" && path.startsWith("/api/hub/lyrics/")) {
      const trackId = decodeURIComponent(path.slice("/api/hub/lyrics/".length)).trim();
      const row = await env.DB.prepare(
        `SELECT track_id, artist, title, duration, lyrics_type, source, lines_json,
                votes_up, votes_down, offset_sum, offset_count, updated_at
         FROM community_lyrics
         WHERE track_id = ?;`
      )
        .bind(trackId)
        .first();

      if (!row) {
        return jsonResponse({ detail: "Караоке для этого трека ещё нет в Pulse Hub." }, 404);
      }
      if (row.votes_down >= 3 && row.votes_down > row.votes_up) {
        return jsonResponse({ detail: "Запись скрыта по оценкам сообщества." }, 404);
      }

      const lines = JSON.parse(row.lines_json || "[]");
      const avgOffset = row.offset_count > 0 ? Math.round((row.offset_sum / row.offset_count) * 100) / 100 : 0;
      if (Math.abs(avgOffset) >= 0.2) {
        for (const ln of lines) {
          ln.time = Math.round(Math.max(0, Number(ln.time) - avgOffset) * 100) / 100;
        }
      }

      return jsonResponse(
        {
          track_id: row.track_id,
          artist: row.artist,
          title: row.title,
          duration: row.duration,
          synced: true,
          lyrics_type: row.lyrics_type,
          source: `pulse_hub (${row.source})`,
          lines,
          lyrics: lines.map((x) => x.text).join("\n"),
          votes_up: Number(row.votes_up),
          votes_down: Number(row.votes_down),
          verified: Number(row.votes_up) >= 3 && Number(row.votes_up) > Number(row.votes_down),
          updated_at: row.updated_at,
        },
        200,
        { "Cache-Control": "public, max-age=300" }
      );
    }

    return jsonResponse({ detail: "Not found" }, 404);
  },
};
