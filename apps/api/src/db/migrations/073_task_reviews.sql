-- A review of one task's work at one commit (review-report/1, API 2.48). The review itself is an
-- ordinary task; this row binds it to the target and the exact commit it read.
--
-- `implementers_json` is frozen at creation: who ran on the target up to the reviewed commit.
-- `prompt` is what the reviewer was sent (goal, criteria and a bounded redacted diff), kept so a
-- restart or a wake sends the same text. No route serves it.
CREATE TABLE task_reviews (
  id                     TEXT PRIMARY KEY,
  target_task_id         TEXT NOT NULL REFERENCES tasks(id),
  review_task_id         TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  base_sha               TEXT NOT NULL,
  reviewed_sha           TEXT NOT NULL,
  round                  INTEGER NOT NULL CHECK (round > 0),
  requested_assistant_id TEXT NOT NULL,
  -- 1: no assistant of an implementer's model vendor may run this review, on any later route either.
  require_independent    INTEGER NOT NULL CHECK (require_independent IN (0, 1)),
  implementers_json      TEXT NOT NULL CHECK (json_valid(implementers_json)),
  criteria_json          TEXT NOT NULL CHECK (json_valid(criteria_json)),
  prompt                 TEXT NOT NULL,
  diff_truncated         INTEGER NOT NULL CHECK (diff_truncated IN (0, 1)),
  state                  TEXT NOT NULL DEFAULT 'running' CHECK (state IN ('running', 'completed', 'invalid', 'failed', 'cancelled')),
  reason                 TEXT,
  report_json            TEXT CHECK (report_json IS NULL OR json_valid(report_json)),
  created_at             TEXT NOT NULL,
  completed_at           TEXT,
  UNIQUE (target_task_id, round),
  CHECK (target_task_id <> review_task_id),
  CHECK ((state = 'completed') = (report_json IS NOT NULL)),
  CHECK ((state = 'running') = (completed_at IS NULL))
) STRICT;
-- At most one live review per target, whatever two requests race.
CREATE UNIQUE INDEX idx_task_reviews_live ON task_reviews(target_task_id) WHERE state = 'running';

-- What was reviewed, and what was concluded, are written once.
CREATE TRIGGER task_reviews_settled_once BEFORE UPDATE ON task_reviews WHEN OLD.state <> 'running'
BEGIN SELECT RAISE(ABORT, 'a finished review never changes'); END;
CREATE TRIGGER task_reviews_binding BEFORE UPDATE OF target_task_id, review_task_id, base_sha, reviewed_sha, round, implementers_json, criteria_json, require_independent ON task_reviews
BEGIN SELECT RAISE(ABORT, 'a review stays bound to what it reviewed'); END;
