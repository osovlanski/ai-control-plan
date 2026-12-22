-- C2a: the admission generation a reservation was made under, for the guarded composition only.
-- A reservation is resumed under this row, never under the generation current at the time.
CREATE TABLE admission_permits (
  kind TEXT NOT NULL CHECK (kind IN ('dispatch', 'autopilot_attempt')),
  subject TEXT NOT NULL,
  epoch TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  PRIMARY KEY (kind, subject)
) STRICT;
