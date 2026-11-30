BEGIN;

-- A rate change may be requested while a season is closing. Serialize it with the
-- transition and timestamp it only after the lock has been acquired.
CREATE FUNCTION timestamp_rate_change_after_season_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext('seasons'));
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TRIGGER season_rate_change_timestamp
  BEFORE INSERT ON rate_changes FOR EACH ROW
  EXECUTE FUNCTION timestamp_rate_change_after_season_lock();

COMMIT;
