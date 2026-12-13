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
