-- Small-task shadow trial (task titles): one row per candidate per task, and the money ledger behind
-- its daily cap.
--
-- A request's row is written BEFORE it leaves, with the most it can cost, so a crash, a timeout or a
-- lost answer still counts in full; `outcome` stays NULL until something is known. A `skipped` row is
-- a request that was never sent and reserved nothing. UNIQUE(task_id, model) is what makes a second
-- request for the same task and candidate impossible. Amounts are integer nano-dollars (1e-9 USD).
--
-- Never goal text, never an error body: `reason` is a fixed word or a status. `title` is the model's
-- answer, redacted and length-bounded; it is shown nowhere and used for nothing.
CREATE TABLE small_task_shadow (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id        TEXT NOT NULL REFERENCES tasks(id),
  model          TEXT NOT NULL,
  sent_at        TEXT NOT NULL,
  reserved_nano  INTEGER NOT NULL CHECK (reserved_nano >= 0),
  cost_nano      INTEGER CHECK (cost_nano >= 0),
  outcome        TEXT CHECK (outcome IN ('answered', 'throttled', 'failed', 'skipped')),
  reason         TEXT,
  model_resolved TEXT,
  host           TEXT,
  latency_ms     INTEGER CHECK (latency_ms >= 0),
  input_tokens   INTEGER CHECK (input_tokens >= 0),
  output_tokens  INTEGER CHECK (output_tokens >= 0),
  title          TEXT,
  UNIQUE (task_id, model)
) STRICT;
CREATE INDEX idx_small_task_shadow_sent ON small_task_shadow(sent_at);
