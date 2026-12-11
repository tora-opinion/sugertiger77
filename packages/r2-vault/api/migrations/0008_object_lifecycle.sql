ALTER TABLE users
  ADD COLUMN deletion_started_at TEXT;

ALTER TABLE manifest_state
  ADD COLUMN object_size INTEGER CHECK (object_size IS NULL OR object_size >= 0);

CREATE TABLE lifecycle_sweep_state (
  singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
  user_cursor TEXT,
  active_user_id TEXT,
  active_user_object_cursor TEXT,
  deleted_prefix_cursor TEXT,
  active_deleted_prefix TEXT,
  active_deleted_object_cursor TEXT
);

INSERT INTO lifecycle_sweep_state (singleton) VALUES (1);
