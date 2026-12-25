-- What a person's answer to an approval carries besides yes or no. A table of its own: the held upgrade (`aos-hold`)
-- refuses a build whose migration changes a table that holds work.
CREATE TABLE approval_replies (
  approval_id   TEXT PRIMARY KEY REFERENCES approvals(id),
  -- The reply to an agent's question, a JSON array with one string per question. NULL for any other approval.
  answers       TEXT,
  -- What "always" would cover (`edits`, or `command:<sha256 of the exact call>`), set when the run asks.
  -- NULL or no row = this request can only be answered once.
  grant_key     TEXT,
  -- "Always" was chosen, and later taken back. It holds for this session only.
  remembered_at TEXT,
  revoked_at    TEXT,
  CHECK (remembered_at IS NULL OR grant_key IS NOT NULL),
  CHECK (revoked_at IS NULL OR remembered_at IS NOT NULL)
) STRICT;
