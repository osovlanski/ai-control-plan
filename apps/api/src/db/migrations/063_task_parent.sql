-- qcq-06 S1 — a task can be a subtask of another (docs/agentic-os-qcq-06-plan.md, section 3.1).
--
-- The link is written once, at creation, by POST /api/tasks/:id/subtasks, and never changes: no
-- re-parent, no detach, no attaching an existing task. Depth is one: a subtask cannot have
-- subtasks until the vNext increment 10 verdict algebra exists. Nothing in dispatch, scheduling,
-- budget, approval or Autopilot reads this column; it is a record the advisory estimate and the
-- task reads use. The rules that depend on live state (a terminal parent, the per-parent cap,
-- sibling dependencies) live in the route; the rules about the link itself are enforced here, so
-- no writer can break them.
--
-- `execution_requests.parent_task_id` (migration 007) stays Harness correlation metadata, unrelated.

ALTER TABLE tasks ADD COLUMN parent_task_id TEXT REFERENCES tasks(id);
CREATE INDEX idx_tasks_parent ON tasks(parent_task_id) WHERE parent_task_id IS NOT NULL;

CREATE TRIGGER tasks_parent_insert BEFORE INSERT ON tasks WHEN NEW.parent_task_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a task cannot be its own parent') WHERE NEW.parent_task_id = NEW.id;
  SELECT RAISE(ABORT, 'parent task does not exist') WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW.parent_task_id);
  SELECT RAISE(ABORT, 'a subtask cannot have subtasks') WHERE EXISTS (SELECT 1 FROM tasks WHERE id = NEW.parent_task_id AND parent_task_id IS NOT NULL);
END;

CREATE TRIGGER tasks_parent_immutable BEFORE UPDATE OF parent_task_id ON tasks WHEN OLD.parent_task_id IS NOT NEW.parent_task_id
BEGIN SELECT RAISE(ABORT, 'parent_task_id is set at creation and never changes'); END;
