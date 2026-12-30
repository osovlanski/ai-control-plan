-- Which version of an installed app missions may use (API 2.71). One row per approval, never changed: the newest row of
-- an app is its approval, and the older ones say who approved what before. The digests are the two registry assets that
-- `package_digest` was serving at that moment. `composer.assets.allowlist` in the settings file still counts beside it.
CREATE TABLE app_approvals (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id         TEXT NOT NULL,
  version        TEXT NOT NULL,
  package_digest TEXT NOT NULL,
  skill_id       TEXT NOT NULL,
  skill_digest   TEXT NOT NULL,
  server_id      TEXT NOT NULL,
  server_digest  TEXT NOT NULL,
  approved_at    TEXT NOT NULL,
  approved_by    TEXT NOT NULL
) STRICT;
CREATE INDEX idx_app_approvals_app ON app_approvals(app_id, id);
