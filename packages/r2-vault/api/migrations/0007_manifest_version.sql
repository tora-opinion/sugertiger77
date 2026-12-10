CREATE TABLE IF NOT EXISTS manifest_state (
  user_id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
  object_key TEXT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
