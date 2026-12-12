ALTER TABLE llm_usage
  ADD COLUMN monthly_cost_microusd INTEGER NOT NULL DEFAULT 0
  CHECK (monthly_cost_microusd >= 0);
