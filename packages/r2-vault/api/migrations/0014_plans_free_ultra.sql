-- Rebuild the parent and all current user-owned tables so their foreign keys
-- survive the rename without firing ON DELETE CASCADE against live rows.
PRAGMA defer_foreign_keys = ON;

ALTER TABLE users RENAME TO users_before_plans;

CREATE TABLE users_new (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  plan TEXT DEFAULT 'free' CHECK (plan IS NULL OR plan IN ('free', 'plus', 'pro', 'ultra')),
  ai_addon INTEGER NOT NULL DEFAULT 0 CHECK (ai_addon IN (0,1)),
  subscription_status TEXT NOT NULL DEFAULT 'active'
    CHECK (subscription_status IN ('none', 'trialing', 'active', 'past_due', 'canceled')),
  stripe_customer_id TEXT UNIQUE,
  current_period_end TEXT,
  ai_budget_period_end TEXT,
  ai_budget_granted_microusd INTEGER NOT NULL DEFAULT 0 CHECK (ai_budget_granted_microusd >= 0),
  bytes_used INTEGER NOT NULL DEFAULT 0 CHECK (bytes_used >= 0),
  stripe_subscription_id TEXT,
  deletion_started_at TEXT,
  tokens_valid_after INTEGER,
  storage_commit_id TEXT,
  manifest_deletion_epoch INTEGER NOT NULL DEFAULT 0
);

INSERT INTO users_new (
  id, email, password_hash, password_salt, created_at, plan, ai_addon, subscription_status,
  stripe_customer_id, current_period_end, bytes_used, stripe_subscription_id,
  deletion_started_at, tokens_valid_after, storage_commit_id
)
SELECT
  id, email, password_hash, password_salt, created_at,
  CASE
    WHEN subscription_status = 'canceled' AND deletion_started_at IS NULL THEN 'free'
    WHEN plan IS NULL AND subscription_status = 'none' THEN 'free'
    WHEN plan = 'basic' THEN 'plus'
    WHEN plan = 'plus' THEN 'pro'
    WHEN plan = 'pro' THEN 'ultra'
    ELSE plan
  END,
  0, -- The 0013 schema has no separate AI subscription.
  CASE
    WHEN subscription_status = 'canceled' AND deletion_started_at IS NULL THEN 'active'
    WHEN plan IS NULL AND subscription_status = 'none' THEN 'active'
    ELSE subscription_status
  END,
  stripe_customer_id,
  CASE WHEN subscription_status = 'canceled' AND deletion_started_at IS NULL THEN NULL ELSE current_period_end END,
  bytes_used,
  CASE WHEN subscription_status = 'canceled' AND deletion_started_at IS NULL THEN NULL ELSE stripe_subscription_id END,
  deletion_started_at, tokens_valid_after, storage_commit_id
FROM users_before_plans;

CREATE TABLE object_usage_new (
  user_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, object_key),
  FOREIGN KEY (user_id) REFERENCES users_new(id) ON DELETE CASCADE
);
INSERT INTO object_usage_new SELECT user_id, object_key, size, updated_at FROM object_usage;

CREATE TABLE multipart_uploads_new (
  upload_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size > 0),
  part_size INTEGER NOT NULL CHECK (part_size > 0),
  part_count INTEGER NOT NULL CHECK (part_count > 0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'aborted')),
  created_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users_new(id) ON DELETE CASCADE
);
INSERT INTO multipart_uploads_new
  SELECT upload_id, user_id, object_key, size, part_size, part_count, status, created_at
  FROM multipart_uploads;

CREATE TABLE upload_reservations_new (
  user_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  reserved_size INTEGER NOT NULL CHECK (reserved_size > 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  id TEXT,
  put_started_at TEXT,
  put_at TEXT,
  PRIMARY KEY (user_id, object_key),
  FOREIGN KEY (user_id) REFERENCES users_new(id) ON DELETE CASCADE
);
INSERT INTO upload_reservations_new
  SELECT user_id, object_key, reserved_size, created_at, expires_at, id, put_started_at, put_at
  FROM upload_reservations;

CREATE TABLE manifest_state_new (
  user_id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
  object_key TEXT,
  object_size INTEGER CHECK (object_size IS NULL OR object_size >= 0),
  FOREIGN KEY (user_id) REFERENCES users_new(id) ON DELETE CASCADE
);
INSERT INTO manifest_state_new SELECT user_id, version, object_key, object_size FROM manifest_state;

CREATE TABLE checkout_in_progress_new (
  user_id TEXT NOT NULL REFERENCES users_new(id) ON DELETE CASCADE,
  lease_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, lease_id)
);
INSERT INTO checkout_in_progress_new SELECT user_id, lease_id, expires_at FROM checkout_in_progress;

DROP TABLE object_usage;
DROP TABLE multipart_uploads;
DROP TABLE upload_reservations;
DROP TABLE manifest_state;
DROP TABLE checkout_in_progress;

ALTER TABLE object_usage_new RENAME TO object_usage;
ALTER TABLE multipart_uploads_new RENAME TO multipart_uploads;
ALTER TABLE upload_reservations_new RENAME TO upload_reservations;
ALTER TABLE manifest_state_new RENAME TO manifest_state;
ALTER TABLE checkout_in_progress_new RENAME TO checkout_in_progress;

DROP TABLE users_before_plans;
ALTER TABLE users_new RENAME TO users;

CREATE TABLE ai_budget_ledger (
  line_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invoice_id TEXT NOT NULL,
  period_end TEXT NOT NULL,
  paid_jpy INTEGER NOT NULL CHECK (paid_jpy >= 0),
  granted_microusd INTEGER NOT NULL CHECK (granted_microusd >= 0),
  created_at TEXT NOT NULL
);

CREATE INDEX ai_budget_ledger_user_period_idx
  ON ai_budget_ledger (user_id, period_end);

CREATE INDEX multipart_uploads_user_status_created_idx
  ON multipart_uploads (user_id, status, created_at);
CREATE INDEX upload_reservations_expires_at_idx ON upload_reservations (expires_at);
CREATE INDEX upload_reservations_user_expires_at_idx ON upload_reservations (user_id, expires_at);
CREATE UNIQUE INDEX upload_reservations_id_idx
  ON upload_reservations (id) WHERE id IS NOT NULL;
CREATE INDEX checkout_in_progress_expiry ON checkout_in_progress (user_id, expires_at);

CREATE TABLE sync_usage (
  user_id TEXT NOT NULL,
  month_key TEXT NOT NULL CHECK (
    length(month_key) = 7 AND month_key GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
  ),
  sync_count INTEGER NOT NULL DEFAULT 0 CHECK (sync_count >= 0),
  PRIMARY KEY (user_id, month_key),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX sync_usage_month_key_idx ON sync_usage (month_key);

CREATE TABLE manifest_adoptions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version > 0),
  object_key TEXT NOT NULL,
  PRIMARY KEY (user_id, version)
);

INSERT INTO manifest_adoptions (user_id, version, object_key)
SELECT user_id, version, object_key FROM manifest_state WHERE version > 0 AND object_key IS NOT NULL;

CREATE TRIGGER manifest_state_sync_usage_insert
AFTER INSERT ON manifest_state
BEGIN
  INSERT INTO manifest_adoptions (user_id, version, object_key)
  SELECT NEW.user_id, NEW.version, NEW.object_key WHERE NEW.version > 0 AND NEW.object_key IS NOT NULL;
  INSERT INTO sync_usage (user_id, month_key, sync_count)
  VALUES (NEW.user_id, strftime('%Y-%m', 'now'), 1)
  ON CONFLICT (user_id, month_key) DO UPDATE SET sync_count = sync_count + 1;
END;

CREATE TRIGGER manifest_state_sync_usage_update
AFTER UPDATE OF version ON manifest_state
WHEN NEW.version <> OLD.version
BEGIN
  INSERT INTO manifest_adoptions (user_id, version, object_key)
  SELECT NEW.user_id, NEW.version, NEW.object_key WHERE NEW.version > 0 AND NEW.object_key IS NOT NULL;
  INSERT INTO sync_usage (user_id, month_key, sync_count)
  VALUES (NEW.user_id, strftime('%Y-%m', 'now'), 1)
  ON CONFLICT (user_id, month_key) DO UPDATE SET sync_count = sync_count + 1;
END;
