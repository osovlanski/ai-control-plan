-- Following a mission until its pull request is merged (API 2.82). Off for every mission until a person turns it on, so
-- no row = not followed. One mission has one branch and one pull request, so the mission itself is the key.
CREATE TABLE mission_follows (
  task_id    TEXT PRIMARY KEY REFERENCES tasks(id),
  state      TEXT NOT NULL CHECK (state IN ('waiting', 'opening', 'checks', 'fixing', 'your-turn', 'merged', 'closed', 'stopped')),
  -- Why it is somebody's turn, one stable word. The detail is for the log and never leaves the plane.
  reason     TEXT,
  detail     TEXT,
  repo       TEXT NOT NULL,
  base       TEXT NOT NULL,
  -- Fixed before the first request to GitHub: a repeat after a crash sends the same commit and the same words.
  base_sha   TEXT,
  head_sha   TEXT,
  title      TEXT,
  body       TEXT,
  pr_number  INTEGER,
  pr_url     TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK ((state = 'your-turn') = (reason IS NOT NULL)),
  CHECK (state NOT IN ('checks', 'fixing', 'merged') OR (head_sha IS NOT NULL AND pr_number IS NOT NULL))
) STRICT;

-- Every push, every pull request it asked for and every word that one is ready, written before it is sent and settled after. A create that has no
-- known outcome is never sent again.
CREATE TABLE mission_follow_sends (
  id         INTEGER PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES mission_follows(task_id),
  kind       TEXT NOT NULL CHECK (kind IN ('push', 'create', 'ready')),
  from_sha   TEXT,
  sha        TEXT NOT NULL,
  sent_at    TEXT NOT NULL,
  outcome    TEXT CHECK (outcome IN ('ok', 'refused', 'unknown')),
  settled_at TEXT,
  CHECK ((outcome IS NULL) = (settled_at IS NULL))
) STRICT;
CREATE INDEX idx_mission_follow_sends_task ON mission_follow_sends(task_id);
