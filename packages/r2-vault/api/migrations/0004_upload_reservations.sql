CREATE TABLE upload_reservations (
  user_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  reserved_size INTEGER NOT NULL CHECK (reserved_size > 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (user_id, object_key),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX upload_reservations_expires_at_idx
  ON upload_reservations (expires_at);

CREATE INDEX upload_reservations_user_expires_at_idx
  ON upload_reservations (user_id, expires_at);
