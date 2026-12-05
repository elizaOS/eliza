ALTER TABLE usage_records
  DROP CONSTRAINT usage_records_sponsored_cost_check,
  ADD CONSTRAINT usage_records_sponsored_cost_check CHECK (
    sponsored_cost IS NULL OR (
      service IN ('inference', 'speech', 'maps') AND sponsored_cost >= 0
      AND charged = 0 AND from_allowance = 0 AND from_credits = 0 AND uncollected = 0
    )
  );
