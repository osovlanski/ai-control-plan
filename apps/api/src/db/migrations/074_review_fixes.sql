-- A fix round (API 2.49): the ordinary task that was asked to fix what one review found. It starts at the
-- reviewed commit, so the chain fix -> review -> reviewed task says whose work a commit contains.
CREATE TABLE task_review_fixes (
  fix_task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  review_id   TEXT NOT NULL REFERENCES task_reviews(id),
  created_at  TEXT NOT NULL
) STRICT;
CREATE INDEX idx_task_review_fixes_review ON task_review_fixes(review_id);
CREATE TRIGGER task_review_fixes_binding BEFORE UPDATE ON task_review_fixes
BEGIN SELECT RAISE(ABORT, 'a fix stays bound to the review it answers'); END;
