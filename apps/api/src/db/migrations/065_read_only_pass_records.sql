-- Read-only pass, stage S1 (docs/security/read-only-pass-proposal.md, section 6.8).
--
-- One row per pre-exec tool call the plane saw while `decisions.readOnlyPass.mode` was `shadow`.
-- The row is a verdict, never an answer: in S1 nothing reads this table to decide an approval.
-- No command text is stored. The tool event already carries it, after redaction; the review route
-- joins to it by (session_id, provider_request_id). `reason` is a fixed code, never matched text.

CREATE TABLE read_only_pass_records (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id          TEXT NOT NULL,
  task_id             TEXT,
  provider_request_id TEXT,
  mode                TEXT NOT NULL,
  verdict             TEXT NOT NULL,
  reason              TEXT NOT NULL,
  spec_version        TEXT NOT NULL,
  spec_ids            TEXT NOT NULL DEFAULT '[]',   -- JSON array of matched spec ids
  tool_name           TEXT NOT NULL,
  command_sha256      TEXT,                         -- of the agent's command line
  canonical_sha256    TEXT,                         -- of the line the pass would re-emit
  decided_at          TEXT NOT NULL,
  CHECK (mode IN ('shadow', 'applied')),
  CHECK (verdict IN ('read-only', 'not-read-only', 'precondition'))
);
CREATE INDEX idx_read_only_pass_session ON read_only_pass_records(session_id, decided_at);
CREATE INDEX idx_read_only_pass_decided ON read_only_pass_records(decided_at);
