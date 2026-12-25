-- What a person's answer to an approval carries besides yes or no.
-- answers: the reply to an agent's question, a JSON array with one string per question. NULL for any other approval.
-- grant_key: what "always" would cover here (`edits`, or `command:<sha256 of the exact call>`). The runner sets it when
-- it asks. NULL = this request can only be answered once.
-- remembered_at / revoked_at: "always" was chosen, and later taken back. It holds for this session only.
ALTER TABLE approvals ADD COLUMN answers TEXT;
ALTER TABLE approvals ADD COLUMN grant_key TEXT;
ALTER TABLE approvals ADD COLUMN remembered_at TEXT;
ALTER TABLE approvals ADD COLUMN revoked_at TEXT;
