-- season_assignment obtains the shared transition lock before this trigger runs.
-- Use the database clock afterwards, rather than a timestamp captured before waiting.
CREATE FUNCTION timestamp_bill_after_season_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.billed_at IS NULL AND NEW.billed_at IS NOT NULL THEN
    NEW.billed_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER season_bill_timestamp
  BEFORE UPDATE ON fabric_inwards FOR EACH ROW
  EXECUTE FUNCTION timestamp_bill_after_season_lock();
