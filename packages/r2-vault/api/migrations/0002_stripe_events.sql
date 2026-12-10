CREATE TABLE IF NOT EXISTS stripe_events (
  id TEXT PRIMARY KEY,
  processed_at INTEGER NOT NULL,
  event_created INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  customer_id TEXT,
  processing_state TEXT NOT NULL DEFAULT 'processing',
  processing_started_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_stripe_events_customer_created
  ON stripe_events(customer_id, event_created);

CREATE INDEX IF NOT EXISTS idx_stripe_events_customer_processed
  ON stripe_events(customer_id, processed_at);

CREATE TABLE IF NOT EXISTS stripe_customer_locks (
  customer_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  locked_at INTEGER NOT NULL
);
