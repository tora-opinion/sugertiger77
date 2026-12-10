CREATE TABLE multipart_uploads (
  upload_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  part_size INTEGER NOT NULL CHECK (part_size > 0),
  part_count INTEGER NOT NULL CHECK (part_count > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'aborted')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX multipart_uploads_user_status_created_idx
  ON multipart_uploads (user_id, status, created_at);
