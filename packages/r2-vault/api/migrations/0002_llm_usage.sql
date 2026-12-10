CREATE TABLE IF NOT EXISTS llm_usage (
  user_id TEXT NOT NULL,
  month_key TEXT NOT NULL,
  month_count INTEGER NOT NULL DEFAULT 0 CHECK (month_count >= 0),
  minute_key TEXT NOT NULL,
  minute_count INTEGER NOT NULL DEFAULT 0 CHECK (minute_count >= 0),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, month_key)
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_month
  ON llm_usage (month_key);

CREATE TABLE IF NOT EXISTS llm_cache (
  cache_key TEXT PRIMARY KEY,
  verdict TEXT NOT NULL CHECK (verdict IN ('keep', 'skip')),
  confidence REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_llm_cache_expires_at
  ON llm_cache (expires_at);
