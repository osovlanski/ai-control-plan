-- C6: daily cap on scheduled runs (`schedules.maxFiresPerDay`, API 2.43).
--
-- Adds the occurrence outcome 'skipped-cap': the occurrence came due (or its queued turn came) while
-- the day's cap across all `user` schedules was already used, so no task was created.
--
-- SQLite cannot widen a CHECK in place, so the occurrence table is rebuilt. Only the child table is
-- rebuilt: nothing references schedule_occurrences, and `schedules` is untouched, so its ON DELETE
-- CASCADE can never fire during this migration. Every column and every existing row is copied as is.
PRAGMA defer_foreign_keys = ON;

ALTER TABLE schedule_occurrences RENAME TO schedule_occurrences_old;

CREATE TABLE schedule_occurrences (
  schedule_id   TEXT NOT NULL REFERENCES schedules(schedule_id) ON DELETE CASCADE,
  occurrence_at TEXT NOT NULL,           -- the cron instant, in UTC
  fired_at      TEXT NOT NULL,
  outcome       TEXT NOT NULL CHECK(outcome IN ('created','queued','skipped-overlap','skipped-catch-up','skipped-disabled','skipped-cap')),
  task_id       TEXT REFERENCES tasks(id),
  queued_at     TEXT,
  promoted_at   TEXT,
  intent_json   TEXT,
  PRIMARY KEY(schedule_id, occurrence_at),
  CHECK(
    (outcome = 'queued' AND queued_at IS NOT NULL AND intent_json IS NOT NULL AND task_id IS NULL AND promoted_at IS NULL)
    OR (outcome = 'created' AND queued_at IS NULL AND promoted_at IS NULL AND task_id IS NOT NULL)
    OR (outcome = 'created' AND queued_at IS NOT NULL AND promoted_at IS NOT NULL AND task_id IS NOT NULL)
    OR (outcome IN ('skipped-overlap','skipped-catch-up','skipped-disabled') AND queued_at IS NULL AND promoted_at IS NULL AND task_id IS NULL)
    -- A cap skip never has a task. It keeps its queue provenance when it was skipped at promotion
    -- (queued_at and intent_json stay set, so the audit still says it waited in the queue first),
    -- and has neither when it was skipped at its cron instant.
    OR (outcome = 'skipped-cap' AND promoted_at IS NULL AND task_id IS NULL
        AND ((queued_at IS NULL AND intent_json IS NULL) OR (queued_at IS NOT NULL AND intent_json IS NOT NULL)))
  )
);
INSERT INTO schedule_occurrences(schedule_id, occurrence_at, fired_at, outcome, task_id, queued_at, promoted_at, intent_json)
  SELECT schedule_id, occurrence_at, fired_at, outcome, task_id, queued_at, promoted_at, intent_json FROM schedule_occurrences_old;

DROP TABLE schedule_occurrences_old;

CREATE INDEX idx_schedule_queue ON schedule_occurrences(schedule_id, occurrence_at) WHERE outcome = 'queued';
CREATE INDEX idx_schedule_occurrences_task ON schedule_occurrences(task_id) WHERE task_id IS NOT NULL;
-- The daily-cap count reads tasks created by occurrences since a recent instant.
CREATE INDEX idx_schedule_occurrences_started ON schedule_occurrences(COALESCE(promoted_at, fired_at)) WHERE outcome = 'created';
