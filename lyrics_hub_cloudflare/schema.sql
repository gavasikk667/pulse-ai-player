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

CREATE TABLE IF NOT EXISTS lyrics_votes (
  track_id TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  vote INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (track_id, client_hash)
);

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

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revisions_track ON lyrics_revisions(track_id, id DESC);
