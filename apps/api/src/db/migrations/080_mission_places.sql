-- A mission's place in the list (API 2.79): pinned, done, seen, put off until later. It is about the list only and never
-- changes the mission, its state, its budget or whether it runs. One database is one workspace, so the row needs no
-- workspace column. No row = the mission is where its state puts it.
CREATE TABLE mission_places (
  task_id     TEXT PRIMARY KEY REFERENCES tasks(id),
  pinned_at   TEXT,
  done_at     TEXT,
  -- The mission's own `updated_at` when it was last opened, never a browser's clock.
  seen_at     TEXT,
  later_until TEXT,
  -- What the mission already needed when it was put off, a JSON array. A need that is not in it brings the mission back.
  later_needs TEXT,
  -- When it came back by itself. Gone once it was opened, marked done or put off again.
  back_at     TEXT,
  updated_at  TEXT NOT NULL,
  CHECK ((later_until IS NULL) = (later_needs IS NULL)),
  CHECK (done_at IS NULL OR later_until IS NULL)
) STRICT;

-- A pull request that waits for a click and was put off until later. The same button, so the same place to keep it.
CREATE TABLE pull_request_later (
  repo        TEXT NOT NULL,
  number      INTEGER NOT NULL,
  later_until TEXT NOT NULL,
  PRIMARY KEY (repo, number)
) STRICT;
