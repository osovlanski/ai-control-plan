-- C2b-1: a permit also names the start of a task (`start`, by task id) and the attempt that entered a
-- provider or was granted without a dispatch (`attempt`). SQLite cannot alter a CHECK, so the table is rebuilt.
CREATE TABLE admission_permits_next (
  kind TEXT NOT NULL CHECK (kind IN ('dispatch', 'autopilot_attempt', 'start', 'attempt')),
  subject TEXT NOT NULL,
  epoch TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  PRIMARY KEY (kind, subject)
) STRICT;
INSERT INTO admission_permits_next SELECT kind, subject, epoch, generation FROM admission_permits;
DROP TABLE admission_permits;
ALTER TABLE admission_permits_next RENAME TO admission_permits;
