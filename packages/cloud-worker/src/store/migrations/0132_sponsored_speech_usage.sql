ALTER TABLE usage_records DROP CONSTRAINT IF EXISTS usage_records_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'usage_records'::regclass AND conname = 'usage_records_sponsored_cost_check'
  ) THEN
    ALTER TABLE usage_records ADD CONSTRAINT usage_records_sponsored_cost_check CHECK (
      sponsored_cost IS NULL OR (
        service IN ('inference', 'speech') AND sponsored_cost >= 0
        AND charged = 0 AND from_allowance = 0 AND from_credits = 0 AND uncollected = 0
      )
    );
  END IF;
END $$;
