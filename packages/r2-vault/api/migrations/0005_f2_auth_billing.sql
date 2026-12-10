ALTER TABLE llm_usage
  ADD COLUMN monthly_input_chars INTEGER NOT NULL DEFAULT 0 CHECK (monthly_input_chars >= 0);

ALTER TABLE users
  ADD COLUMN stripe_subscription_id TEXT;
