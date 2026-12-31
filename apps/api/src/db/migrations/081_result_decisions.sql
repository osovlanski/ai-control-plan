-- What the owner decided about a result that came back to them (API 2.81): taken as it is, or sent back with what to fix.
-- One row a decision, never changed. The checks of that run stay as they were recorded: taking a result never makes a
-- failed check a passed one, and `checks` says how they stood when the owner decided.
CREATE TABLE result_decisions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id    TEXT NOT NULL REFERENCES tasks(id),
  -- The run whose result it was.
  run_id     TEXT NOT NULL REFERENCES runs(id),
  kind       TEXT NOT NULL CHECK (kind IN ('accepted', 'fix')),
  -- What to fix, in the owner's words. An accepted result has none.
  note       TEXT,
  checks     TEXT NOT NULL CHECK (checks IN ('failed', 'blocked')),
  decided_at TEXT NOT NULL,
  CHECK ((kind = 'fix') = (note IS NOT NULL))
) STRICT;
CREATE INDEX idx_result_decisions_task ON result_decisions(task_id, id);
