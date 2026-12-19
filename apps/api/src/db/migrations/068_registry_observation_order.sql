-- A digest can recur. Its row id orders first sightings only, and observed_at
-- can tie or move backwards. Preserve the old ordering for existing rows until
-- the next successful observation of each source.
ALTER TABLE registry_snapshots ADD COLUMN observation_seq INTEGER NOT NULL DEFAULT 0;
