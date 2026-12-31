-- What the judge said about the size of a request (`decisions.sites.task-classifier.mode: applied`), and what asking cost.
--
-- By the request and not by the task, because a preview asks before there is a task and the mission it becomes must get the
-- same answer. One row per request sent, written BEFORE it leaves with the most it can cost, so a crash or a lost answer
-- still counts in full against the daily cap that it shares with `task_judge_spend`. Amounts are nano-dollars (1e-9 USD).
--
-- Never goal text: `question_sha256` covers the text together with the judge's version and its questions.
CREATE TABLE task_size_answers (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  question_sha256 TEXT NOT NULL,
  sent_at         TEXT NOT NULL,
  reserved_nano   INTEGER NOT NULL CHECK (reserved_nano > 0),
  cost_nano       INTEGER CHECK (cost_nano >= 0),
  outcome         TEXT CHECK (outcome IN ('answered', 'failed')),
  level           TEXT CHECK (level IN ('trivial', 'small', 'moderate', 'large', 'architectural')),
  high_stakes     REAL CHECK (high_stakes BETWEEN 0 AND 1)
) STRICT;
CREATE INDEX idx_task_size_answers_question ON task_size_answers(question_sha256, id);
CREATE INDEX idx_task_size_answers_sent ON task_size_answers(sent_at);
