-- Jev task-classifier site (shadow): the money ledger behind its hard daily cap.
--
-- One row per task ever sent, written BEFORE the request leaves with the most it can cost, so a
-- crash, a timeout or a lost answer still counts in full. `cost_nano` replaces the reservation only
-- when the vendor reported the cost or the billed tokens. UNIQUE(task_id) is what makes a second
-- request for the same task impossible. Amounts are integer nano-dollars (1e-9 USD).
--
-- Never goal text, never an error body: `outcome` is a fixed word.
CREATE TABLE task_judge_spend (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT NOT NULL UNIQUE REFERENCES tasks(id),
  sent_at       TEXT NOT NULL,
  reserved_nano INTEGER NOT NULL CHECK (reserved_nano > 0),
  cost_nano     INTEGER CHECK (cost_nano >= 0),
  outcome       TEXT CHECK (outcome IN ('answered', 'failed'))
) STRICT;
CREATE INDEX idx_task_judge_spend_sent ON task_judge_spend(sent_at);
