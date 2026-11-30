CREATE TABLE mission_idea_task_links (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  idea_id TEXT NOT NULL REFERENCES mission_ideas(id),
  idea_revision INTEGER NOT NULL CHECK (idea_revision > 0)
);

CREATE INDEX mission_idea_task_links_idea ON mission_idea_task_links(idea_id);
