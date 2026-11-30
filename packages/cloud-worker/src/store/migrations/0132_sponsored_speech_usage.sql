ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_check;
ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_sponsored_cost_check;
ALTER TABLE usage_records ADD CONSTRAINT usage_records_sponsored_cost_check CHECK (
  sponsored_cost IS NULL OR (
    service IN ('inference', 'speech') AND sponsored_cost >= 0
    AND charged = 0 AND from_allowance = 0 AND from_credits = 0 AND uncollected = 0
  )
);
