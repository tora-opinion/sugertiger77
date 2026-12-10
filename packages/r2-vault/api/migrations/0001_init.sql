CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL CHECK (length(id) = 36),
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL,
  plan TEXT CHECK (plan IS NULL OR plan IN ('basic', 'plus', 'pro')),
  subscription_status TEXT NOT NULL DEFAULT 'none'
    CHECK (subscription_status IN ('none', 'trialing', 'active', 'past_due', 'canceled')),
  stripe_customer_id TEXT UNIQUE,
  current_period_end TEXT,
  bytes_used INTEGER NOT NULL DEFAULT 0 CHECK (bytes_used >= 0)
);

CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0),
  window_started_at INTEGER NOT NULL
);

CREATE INDEX login_attempts_window_started_at_idx ON login_attempts (window_started_at);

CREATE TABLE object_usage (
  user_id TEXT NOT NULL,
  object_key TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, object_key),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
