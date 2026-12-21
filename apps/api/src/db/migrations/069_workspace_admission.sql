-- Empty until an explicit offline bootstrap. Migration alone grants no authority.
CREATE TABLE admission_audit (
  generation INTEGER PRIMARY KEY CHECK (generation > 0),
  operation TEXT NOT NULL UNIQUE,
  event TEXT NOT NULL CHECK (json_valid(event))
) STRICT;

CREATE TABLE workspace_admission (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  generation INTEGER NOT NULL REFERENCES admission_audit(generation),
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot))
) STRICT;
