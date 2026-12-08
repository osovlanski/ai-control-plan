-- Existing rows belong to the private Tailscale listener. The public listener
-- uses an audience derived from its canonical origin and workspace directory.
ALTER TABLE remote_sessions ADD COLUMN audience TEXT NOT NULL DEFAULT 'private';
ALTER TABLE remote_login_transactions ADD COLUMN audience TEXT NOT NULL DEFAULT 'private';
