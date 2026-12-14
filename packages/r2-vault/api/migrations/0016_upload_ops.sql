CREATE TABLE upload_ops_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  month_key TEXT NOT NULL,
  used INTEGER NOT NULL CHECK (used >= 0),
  PRIMARY KEY (user_id, month_key)
);

ALTER TABLE multipart_uploads ADD COLUMN upload_ops_reserved INTEGER NOT NULL DEFAULT 0
  CHECK (upload_ops_reserved IN (0, 1));

CREATE TABLE multipart_upload_ops (
  upload_id TEXT NOT NULL REFERENCES multipart_uploads(upload_id) ON DELETE CASCADE,
  operation INTEGER NOT NULL CHECK (operation >= 0),
  attempted_at TEXT NOT NULL,
  PRIMARY KEY (upload_id, operation)
);

CREATE TRIGGER multipart_upload_ops_clear_finished
AFTER UPDATE OF status ON multipart_uploads
WHEN NEW.status <> 'pending'
BEGIN
  DELETE FROM multipart_upload_ops WHERE upload_id = NEW.upload_id;
END;
