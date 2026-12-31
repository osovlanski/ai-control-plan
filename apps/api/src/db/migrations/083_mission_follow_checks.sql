-- The checks on GitHub that failed at a followed mission's pushed commit (API 2.83). No row = none is known to have failed.
CREATE TABLE mission_follow_checks (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  -- A JSON array of names and addresses.
  failed  TEXT NOT NULL CHECK (json_valid(failed))
) STRICT;
