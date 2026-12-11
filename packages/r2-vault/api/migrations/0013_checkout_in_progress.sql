CREATE TABLE checkout_in_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, lease_id)
);

CREATE INDEX checkout_in_progress_expiry ON checkout_in_progress (user_id, expires_at);
