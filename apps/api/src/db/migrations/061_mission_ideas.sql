CREATE TABLE mission_ideas (
  id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision > 0),
  draft_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
