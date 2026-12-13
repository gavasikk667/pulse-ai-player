const MAX_BODY_BYTES = 200 * 1024; // 200 KB
const MAX_LINES_JSON_BYTES = 100 * 1024; // 100 KB
const TRACK_ID_RE = /^[A-Za-z0-9:_\-./]{3,120}$/;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'",
};

function getCorsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedRaw = String(env.ALLOWED_ORIGINS || "").trim();
  let allowOrigin = "";
  if (allowedRaw) {
    const allowed = allowedRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (origin && allowed.includes(origin)) {
      allowOrigin = origin;
    }
  } else if (
    !origin ||
    /^(https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?|capacitor:\/\/localhost|https:\/\/localhost)$/.test(origin)
  ) {
    allowOrigin = origin || "*";
  } else {
    // Разрешаем запросы от публичных клиентов Pulse, но без credentials
    allowOrigin = origin;
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin || "null",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Admin-Secret",
    "Vary": "Origin",
  };
}

function jsonResponse(request, env, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
      ...getCorsHeaders(request, env),
      ...extraHeaders,
    },
  });
}

function sanitizeText(val, maxLen) {
  return String(val || "")
    .replace(/<[^>]*>/g, "")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    .trim()
    .slice(0, maxLen);
}

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const bufA = enc.encode(String(a || ""));
  const bufB = enc.encode(String(b || ""));
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const hashBuf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getClientHash(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "unknown";
  const salt = String(env.RATE_LIMIT_SALT || "pulse-hub-v1");
  return (await sha256Hex(`${salt}:${ip}`)).slice(0, 32);
}

async function checkRateLimit(env, bucketKey, maxRequests, windowSec) {
  const nowSec = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    "SELECT count, window_start FROM rate_limits WHERE bucket_key = ?;"
  )
    .bind(bucketKey)
    .first();

  if (!row || nowSec - Number(row.window_start) >= windowSec) {
    await env.DB.prepare(
      `INSERT INTO rate_limits (bucket_key, count, window_start)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET count = 1, window_start = excluded.window_start;`
    )
      .bind(bucketKey, nowSec)
      .run();
    return true;
  }

  if (Number(row.count) >= maxRequests) {
    return false;
  }

  await env.DB.prepare("UPDATE rate_limits SET count = count + 1 WHERE bucket_key = ?;")
    .bind(bucketKey)
    .run();
  return true;
}

async function readJsonLimited(request) {
  const contentLen = Number(request.headers.get("Content-Length") || 0);
  if (contentLen > MAX_BODY_BYTES) {
    return { error: "Payload too large", status: 413 };
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return { error: "Payload too large", status: 413 };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Invalid JSON object", status: 400 };
    }
    return { body: parsed };
  } catch {
    return { error: "Invalid JSON", status: 400 };
  }
}

function checkAdminAuth(request, env) {
  const expected = String(env.ADMIN_SECRET || "").trim();
  if (!expected) return { ok: false, status: 503, detail: "Admin endpoints disabled." };
  const provided = request.headers.get("X-Admin-Secret") || "";
  if (!constantTimeEqual(provided, expected)) {
    return { ok: false, status: 403, detail: "Forbidden." };
  }
  return { ok: true };
}

export default {
  async fetch(request, env) {
    try {
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { ...SECURITY_HEADERS, ...getCorsHeaders(request, env) },
        });
      }

      const url = new URL(request.url);
      const path = url.pathname;
      const clientHash = await getClientHash(request, env);

      // 1. Health check
      if (request.method === "GET" && path === "/api/hub/health") {
        const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM community_lyrics;").first();
        return jsonResponse(request, env, { status: "ok", tracks_count: Number(row?.c || 0) });
      }

      // 1b. Public catalog of tracks with ready community AI karaoke (rate limit 60/min)
      if (request.method === "GET" && path === "/api/hub/list") {
        const allowed = await checkRateLimit(env, `list:${clientHash}`, 60, 60);
        if (!allowed) {
          return jsonResponse(request, env, { detail: "Rate limit exceeded." }, 429);
        }
        const q = sanitizeText(url.searchParams.get("q") || "", 100);
        const rawLimit = parseInt(url.searchParams.get("limit") || "50", 10) || 50;
        const limit = Math.max(1, Math.min(100, rawLimit));

        let rowsRes;
        if (q) {
          const like = `%${q}%`;
          rowsRes = await env.DB.prepare(
            `SELECT track_id, artist, title, duration, lyrics_type, source, votes_up, votes_down, updated_at
             FROM community_lyrics
             WHERE NOT (votes_down >= 3 AND votes_down > votes_up)
               AND (artist LIKE ? OR title LIKE ?)
             ORDER BY votes_up DESC, updated_at DESC
             LIMIT ?;`
          )
            .bind(like, like, limit)
            .all();
        } else {
          rowsRes = await env.DB.prepare(
            `SELECT track_id, artist, title, duration, lyrics_type, source, votes_up, votes_down, updated_at
             FROM community_lyrics
             WHERE NOT (votes_down >= 3 AND votes_down > votes_up)
             ORDER BY updated_at DESC
             LIMIT ?;`
          )
            .bind(limit)
            .all();
        }
        const items = (rowsRes?.results || []).map((r) => ({
          track_id: r.track_id,
          artist: r.artist,
          title: r.title,
          duration: Number(r.duration || 0),
          lyrics_type: r.lyrics_type,
          source: r.source,
          votes_up: Number(r.votes_up || 0),
          votes_down: Number(r.votes_down || 0),
          verified: Number(r.votes_up || 0) >= 3 && Number(r.votes_up || 0) > Number(r.votes_down || 0),
          updated_at: r.updated_at,
        }));
        return jsonResponse(request, env, { tracks: items, total: items.length }, 200, {
          "Cache-Control": "public, max-age=30",
        });
      }

      // 2. Admin: DELETE /api/hub/admin/lyrics/{track_id}
      if (request.method === "DELETE" && path.startsWith("/api/hub/admin/lyrics/")) {
        const auth = checkAdminAuth(request, env);
        if (!auth.ok) return jsonResponse(request, env, { detail: auth.detail }, auth.status);
        const trackId = decodeURIComponent(path.slice("/api/hub/admin/lyrics/".length)).trim();
        if (!TRACK_ID_RE.test(trackId)) {
          return jsonResponse(request, env, { detail: "Invalid track_id." }, 400);
        }
        await env.DB.prepare("DELETE FROM community_lyrics WHERE track_id = ?;").bind(trackId).run();
        await env.DB.prepare("DELETE FROM lyrics_votes WHERE track_id = ?;").bind(trackId).run();
        return jsonResponse(request, env, { ok: true, deleted: trackId });
      }

      // 3. Admin: POST /api/hub/admin/lyrics/{track_id}/rollback
      if (
        request.method === "POST" &&
        path.startsWith("/api/hub/admin/lyrics/") &&
        path.endsWith("/rollback")
      ) {
        const auth = checkAdminAuth(request, env);
        if (!auth.ok) return jsonResponse(request, env, { detail: auth.detail }, auth.status);
        const encodedId = path.slice("/api/hub/admin/lyrics/".length, -"/rollback".length);
        const trackId = decodeURIComponent(encodedId).trim();
        if (!TRACK_ID_RE.test(trackId)) {
          return jsonResponse(request, env, { detail: "Invalid track_id." }, 400);
        }
        const rev = await env.DB.prepare(
          `SELECT id, artist, title, duration, lyrics_type, source, lines_json
           FROM lyrics_revisions
           WHERE track_id = ?
           ORDER BY id DESC
           LIMIT 1;`
        )
          .bind(trackId)
          .first();
        if (!rev) {
          return jsonResponse(request, env, { detail: "No previous revision found." }, 404);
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
          .bind(trackId, rev.artist, rev.title, rev.duration, rev.lyrics_type, rev.source, rev.lines_json, now)
          .run();
        await env.DB.prepare("DELETE FROM lyrics_revisions WHERE id = ?;").bind(rev.id).run();
        return jsonResponse(request, env, { ok: true, rolled_back: trackId, revision_id: rev.id });
      }

      // 4. Submit community AI karaoke (strict schema + rate limit 15/hour)
      if (request.method === "POST" && path === "/api/hub/lyrics") {
        const allowed = await checkRateLimit(env, `submit:${clientHash}`, 15, 3600);
        if (!allowed) {
          return jsonResponse(request, env, { detail: "Too many submissions. Try again later." }, 429);
        }

        const parsed = await readJsonLimited(request);
        if (parsed.error) {
          return jsonResponse(request, env, { detail: parsed.error }, parsed.status);
        }
        const body = parsed.body;

        const trackId = sanitizeText(body.track_id, 120);
        const title = sanitizeText(body.title, 250);
        const artist = sanitizeText(body.artist, 200);
        const duration = Math.max(0, Math.min(7200, parseInt(body.duration || 0, 10) || 0));
        const lyricsType = body.lyrics_type === "lrc_synced" ? "lrc_synced" : "ai_synced";
        const source = sanitizeText(body.source || "community_ai", 80) || "community_ai";
        const rawLines = Array.isArray(body.lines) ? body.lines : [];

        if (!TRACK_ID_RE.test(trackId) || !title || rawLines.length < 3 || rawLines.length > 400) {
          return jsonResponse(request, env, { detail: "Invalid track or lyrics payload." }, 400);
        }

        const linesClean = [];
        for (const ln of rawLines) {
          if (!ln || typeof ln !== "object") continue;
          const text = sanitizeText(ln.text, 300);
          const rawTime = Number(ln.time);
          if (!text || !Number.isFinite(rawTime) || rawTime < 0 || rawTime > 7200) continue;
          const item = { time: Math.round(rawTime * 100) / 100, text };
          if (ln.singer) {
            const singer = sanitizeText(ln.singer, 120);
            if (singer) item.singer = singer;
          }
          linesClean.push(item);
        }

        if (linesClean.length < 3) {
          return jsonResponse(request, env, { detail: "Too few valid lyric lines." }, 400);
        }

        const linesJson = JSON.stringify(linesClean);
        if (new TextEncoder().encode(linesJson).length > MAX_LINES_JSON_BYTES) {
          return jsonResponse(request, env, { detail: "Lyrics payload too large." }, 413);
        }

        const existing = await env.DB.prepare(
          "SELECT artist, title, duration, lyrics_type, source, lines_json, votes_up, votes_down FROM community_lyrics WHERE track_id = ?;"
        )
          .bind(trackId)
          .first();

        if (existing && Number(existing.votes_up) >= 3 && Number(existing.votes_up) > Number(existing.votes_down)) {
          return jsonResponse(request, env, { ok: true, status: "kept_verified", track_id: trackId });
        }

        const now = new Date().toISOString();
        if (existing) {
          await env.DB.prepare(
            `INSERT INTO lyrics_revisions (track_id, artist, title, duration, lyrics_type, source, lines_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?);`
          )
            .bind(
              trackId,
              existing.artist,
              existing.title,
              existing.duration,
              existing.lyrics_type,
              existing.source,
              existing.lines_json,
              now
            )
            .run();
        }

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

        return jsonResponse(request, env, {
          ok: true,
          status: "saved",
          track_id: trackId,
          lines_count: linesClean.length,
        });
      }

      // 5. Vote on community lyrics (1 vote per client_hash per track + rate limit 30/hour)
      if (request.method === "POST" && path.startsWith("/api/hub/lyrics/") && path.endsWith("/vote")) {
        const allowed = await checkRateLimit(env, `vote:${clientHash}`, 30, 3600);
        if (!allowed) {
          return jsonResponse(request, env, { detail: "Too many votes. Try again later." }, 429);
        }

        const encodedId = path.slice("/api/hub/lyrics/".length, -"/vote".length);
        const trackId = decodeURIComponent(encodedId).trim();
        if (!TRACK_ID_RE.test(trackId)) {
          return jsonResponse(request, env, { detail: "Invalid track_id." }, 400);
        }

        const parsed = await readJsonLimited(request);
        if (parsed.error) {
          return jsonResponse(request, env, { detail: parsed.error }, parsed.status);
        }
        const body = parsed.body;
        const vote = Number(body.vote) > 0 ? 1 : Number(body.vote) < 0 ? -1 : 0;
        const rawOff = Number(body.offset_sec) || 0;
        const offsetSec = Number.isFinite(rawOff) ? Math.max(-10, Math.min(10, rawOff)) : 0;
        if (!vote) {
          return jsonResponse(request, env, { detail: "Specify vote: 1 or -1." }, 400);
        }

        const row = await env.DB.prepare(
          "SELECT votes_up, votes_down, offset_sum, offset_count FROM community_lyrics WHERE track_id = ?;"
        )
          .bind(trackId)
          .first();

        if (!row) {
          return jsonResponse(request, env, { detail: "Track not found in Hub." }, 404);
        }

        const existingVote = await env.DB.prepare(
          "SELECT vote FROM lyrics_votes WHERE track_id = ? AND client_hash = ?;"
        )
          .bind(trackId, clientHash)
          .first();

        if (existingVote) {
          return jsonResponse(request, env, {
            ok: true,
            already_voted: true,
            votes_up: Number(row.votes_up),
            votes_down: Number(row.votes_down),
          });
        }

        const now = new Date().toISOString();
        await env.DB.prepare(
          "INSERT INTO lyrics_votes (track_id, client_hash, vote, created_at) VALUES (?, ?, ?, ?);"
        )
          .bind(trackId, clientHash, vote, now)
          .run();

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

        return jsonResponse(request, env, { ok: true, votes_up: up, votes_down: down });
      }

      // 6. Get community lyrics by track_id (rate limit 120/min)
      if (request.method === "GET" && path.startsWith("/api/hub/lyrics/")) {
        const allowed = await checkRateLimit(env, `get:${clientHash}`, 120, 60);
        if (!allowed) {
          return jsonResponse(request, env, { detail: "Rate limit exceeded." }, 429);
        }

        const trackId = decodeURIComponent(path.slice("/api/hub/lyrics/".length)).trim();
        if (!TRACK_ID_RE.test(trackId)) {
          return jsonResponse(request, env, { detail: "Invalid track_id." }, 400);
        }

        const row = await env.DB.prepare(
          `SELECT track_id, artist, title, duration, lyrics_type, source, lines_json,
                  votes_up, votes_down, offset_sum, offset_count, updated_at
           FROM community_lyrics
           WHERE track_id = ?;`
        )
          .bind(trackId)
          .first();

        if (!row) {
          return jsonResponse(request, env, { detail: "Lyrics not found in Pulse Hub." }, 404);
        }
        if (Number(row.votes_down) >= 3 && Number(row.votes_down) > Number(row.votes_up)) {
          return jsonResponse(request, env, { detail: "Entry hidden by community votes." }, 404);
        }

        const lines = JSON.parse(row.lines_json || "[]");
        const avgOffset = row.offset_count > 0 ? Math.round((row.offset_sum / row.offset_count) * 100) / 100 : 0;
        if (Math.abs(avgOffset) >= 0.2) {
          for (const ln of lines) {
            ln.time = Math.round(Math.max(0, Number(ln.time) - avgOffset) * 100) / 100;
          }
        }

        return jsonResponse(
          request,
          env,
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

      return jsonResponse(request, env, { detail: "Not found" }, 404);
    } catch {
      return jsonResponse(request, env, { detail: "Internal server error" }, 500);
    }
  },
};
