-- Chat phase 1: conversation-v1 (docs/contracts/conversation-v1.md, docs/agentic-os-chat-send-plan.md, Phase 1).
--
-- A conversation is a sequence of peer missions. It is named by its first mission: the root's own
-- `conversation_id` stays NULL, and every later mission in the thread points at the root. So every
-- existing task is already a one-mission conversation and nothing needs back-filling.
--
-- This is not the subtask link (migration 063). A subtask is decomposition under a parent that caps
-- and budgets its children; a conversation member is a follow-up that the parent link must not
-- count. The two columns never mix: a subtask cannot join a conversation and cannot root one.
--
-- `conversation_digest` is the short, redacted summary of the earlier missions in the thread that the
-- plane built when this mission was created. It is what the agent is told about the thread; the
-- browser never assembles it. NULL on a root and on every pre-066 row.

ALTER TABLE tasks ADD COLUMN conversation_id TEXT REFERENCES tasks(id);
ALTER TABLE tasks ADD COLUMN conversation_digest TEXT;
CREATE INDEX idx_tasks_conversation ON tasks(conversation_id, created_at) WHERE conversation_id IS NOT NULL;

CREATE TRIGGER tasks_conversation_insert BEFORE INSERT ON tasks WHEN NEW.conversation_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a task cannot be its own conversation') WHERE NEW.conversation_id = NEW.id;
  SELECT RAISE(ABORT, 'conversation root does not exist') WHERE NOT EXISTS (SELECT 1 FROM tasks WHERE id = NEW.conversation_id);
  SELECT RAISE(ABORT, 'a conversation is named by its root mission') WHERE EXISTS (SELECT 1 FROM tasks WHERE id = NEW.conversation_id AND conversation_id IS NOT NULL);
  SELECT RAISE(ABORT, 'a subtask cannot join a conversation') WHERE NEW.parent_task_id IS NOT NULL;
  SELECT RAISE(ABORT, 'a subtask cannot root a conversation') WHERE EXISTS (SELECT 1 FROM tasks WHERE id = NEW.conversation_id AND parent_task_id IS NOT NULL);
END;

CREATE TRIGGER tasks_conversation_immutable BEFORE UPDATE OF conversation_id, conversation_digest ON tasks
  WHEN OLD.conversation_id IS NOT NEW.conversation_id OR OLD.conversation_digest IS NOT NEW.conversation_digest
BEGIN SELECT RAISE(ABORT, 'conversation_id and conversation_digest are set at creation and never change'); END;
