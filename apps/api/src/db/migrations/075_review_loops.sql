-- A review loop (API 2.51): a person's one approval to review a task, have its findings fixed and review the
-- fix, up to a limit. What it does next is read from the reviews and fixes themselves, never from here.
CREATE TABLE review_loops (
  id           TEXT PRIMARY KEY,
  task_id      TEXT NOT NULL REFERENCES tasks(id),
  max_rounds   INTEGER NOT NULL CHECK (max_rounds > 0),
  -- NULL: derived from what the work itself used.
  max_tokens   INTEGER CHECK (max_tokens > 0),
  state        TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'passed', 'stopped')),
  reason       TEXT,
  -- Why it stopped, or what a running loop is waiting for.
  detail       TEXT,
  created_at   TEXT NOT NULL,
  completed_at TEXT,
  CHECK ((state = 'running') = (completed_at IS NULL)),
  CHECK ((state = 'stopped') = (reason IS NOT NULL))
) STRICT;
CREATE UNIQUE INDEX idx_review_loops_live ON review_loops(task_id) WHERE state = 'running';
CREATE TRIGGER review_loops_settled_once BEFORE UPDATE ON review_loops WHEN OLD.state <> 'running'
BEGIN SELECT RAISE(ABORT, 'a finished review loop never changes'); END;

-- The reviews and fixes the loop itself started: what its limits count.
CREATE TABLE review_loop_tasks (
  loop_id TEXT NOT NULL REFERENCES review_loops(id),
  task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  kind    TEXT NOT NULL CHECK (kind IN ('review', 'fix')),
  PRIMARY KEY (loop_id, task_id)
) STRICT;
