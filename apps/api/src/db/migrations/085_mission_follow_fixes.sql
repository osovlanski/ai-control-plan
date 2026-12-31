-- The tries to fix a followed mission's failed checks (API 2.85). A try is an ordinary mission in the same chat that starts
-- at the commit that was pushed. The count is these rows, so nothing but a new follow of another mission starts it again.
CREATE TABLE mission_follow_fixes (
  fix_task_id  TEXT PRIMARY KEY REFERENCES tasks(id),
  task_id      TEXT NOT NULL REFERENCES tasks(id),
  n            INTEGER NOT NULL CHECK (n BETWEEN 1 AND 3),
  -- The pushed commit whose checks failed.
  base_sha     TEXT NOT NULL,
  -- What was left of the mission's own caps when the try was made. NULL = the mission had no such cap.
  max_tokens   INTEGER,
  max_cost_usd REAL,
  -- The commit it is pushed as, fixed before the push.
  sha          TEXT,
  created_at   TEXT NOT NULL,
  outcome      TEXT CHECK (outcome IN ('pushed', 'not_pushed', 'stopped')),
  settled_at   TEXT,
  CHECK ((outcome IS NULL) = (settled_at IS NULL)),
  CHECK (outcome <> 'pushed' OR sha IS NOT NULL),
  UNIQUE (task_id, n)
) STRICT;
CREATE UNIQUE INDEX idx_mission_follow_fixes_live ON mission_follow_fixes(task_id) WHERE outcome IS NULL;
