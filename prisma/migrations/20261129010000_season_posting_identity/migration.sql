BEGIN;

-- Adjacent seasons may share their transition date. Their postings are separated by season_id.
ALTER TABLE seasons DROP CONSTRAINT seasons_no_overlap;
ALTER TABLE seasons ADD CONSTRAINT seasons_no_overlap
  EXCLUDE USING gist (daterange(start_date, end_date, '[)') WITH &&);

CREATE OR REPLACE FUNCTION season_lock_message(d date) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN d IS NULL OR NOT EXISTS (SELECT 1 FROM seasons) THEN NULL
    WHEN opened.start_date IS NOT NULL AND d >= opened.start_date THEN NULL
    WHEN closed.name IS NOT NULL THEN format(
      '%s is closed, so nothing can be dated %s. Use a date in the current season; corrections go in today.',
      closed.name, to_char(d, 'FMDD Mon YYYY'))
    WHEN opened.start_date IS NOT NULL THEN format(
      '%s is before %s started (%s). Use a date in the current season.',
      to_char(d, 'FMDD Mon YYYY'), opened.name, to_char(opened.start_date, 'FMDD Mon YYYY'))
    ELSE 'No season is open. Start the next season on the Seasons page first.'
  END
  FROM (SELECT 1) one
  LEFT JOIN LATERAL (
    SELECT name FROM seasons WHERE status = 'CLOSED' AND d BETWEEN start_date AND end_date
    ORDER BY number DESC LIMIT 1
  ) closed ON true
  LEFT JOIN LATERAL (SELECT name, start_date FROM seasons WHERE status = 'OPEN') opened ON true
$$;

-- Record which open season accepted each dated posting. Existing seasons do not overlap,
-- so their historical postings can be assigned from their original business dates.
DO $$
DECLARE
  entry record;
  append_trigger text;
  restore_trigger boolean;
BEGIN
  FOR entry IN SELECT * FROM (VALUES
    ('fabric_inwards', 'inward_date'),
    ('fabric_movements', 'movement_date'),
    ('production_lots', 'production_date'),
    ('cutting_batches', 'cutting_date'),
    ('cutting_movements', 'movement_date'),
    ('lot_costs', 'entry_date'),
    ('stitching_issues', 'issue_date'),
    ('stitching_receipts', 'receipt_date'),
    ('rework_resolutions', 'resolved_on'),
    ('wastage_entries', 'entry_date'),
    ('packing_entries', 'pack_date'),
    ('godown_movements', 'movement_date'),
    ('dispatches', 'dispatch_date'),
    ('vendor_imports', 'import_date'),
    ('karigar_ledger', 'entry_date')
  ) AS items(table_name, date_column)
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN season_id uuid REFERENCES seasons(id)', entry.table_name);
    append_trigger := entry.table_name || '_append_only';
    SELECT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(entry.table_name)
        AND tgname = append_trigger AND tgenabled = 'O' AND NOT tgisinternal
    ) INTO restore_trigger;
    IF restore_trigger THEN
      EXECUTE format('ALTER TABLE %I DISABLE TRIGGER %I', entry.table_name, append_trigger);
    END IF;
    EXECUTE format(
      'UPDATE %1$I p SET season_id = s.id FROM seasons s WHERE p.%2$I BETWEEN s.start_date AND COALESCE(s.end_date, ''infinity''::date)',
      entry.table_name, entry.date_column
    );
    IF restore_trigger THEN
      EXECUTE format('ALTER TABLE %I ENABLE TRIGGER %I', entry.table_name, append_trigger);
    END IF;
    EXECUTE format('CREATE INDEX %I ON %I (season_id)', entry.table_name || '_season_idx', entry.table_name);
  END LOOP;
END $$;

-- Preserve append-only ledgers while allowing the first season to claim an unassigned
-- historical posting. No business value can change during this one-time assignment.
CREATE OR REPLACE FUNCTION reject_ledger_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  date_column text;
  candidate uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) ? 'season_id'
     AND to_jsonb(OLD)->>'season_id' IS NULL AND to_jsonb(NEW)->>'season_id' IS NOT NULL
     AND (to_jsonb(OLD) - 'season_id') = (to_jsonb(NEW) - 'season_id') THEN
    date_column := CASE TG_TABLE_NAME
      WHEN 'fabric_movements' THEN 'movement_date'
      WHEN 'cutting_movements' THEN 'movement_date'
      WHEN 'lot_costs' THEN 'entry_date'
      WHEN 'rework_resolutions' THEN 'resolved_on'
      WHEN 'godown_movements' THEN 'movement_date'
      WHEN 'karigar_ledger' THEN 'entry_date'
      ELSE NULL END;
    candidate := (to_jsonb(NEW)->>'season_id')::uuid;
    IF date_column IS NOT NULL AND (SELECT count(*) FROM seasons) = 1 AND EXISTS (
      SELECT 1 FROM seasons s WHERE s.id = candidate AND s.status = 'OPEN'
        AND (to_jsonb(NEW)->>date_column)::date >= s.start_date
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

-- Godown permits item merges, but a first-season backfill may only add the season identity.
CREATE OR REPLACE FUNCTION guard_godown_movement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END IF;
  -- This guard is also used by vendor_import_lines, which has no season_id.
  IF TG_TABLE_NAME <> 'godown_movements' THEN
    IF (to_jsonb(NEW) - 'article_id') IS DISTINCT FROM (to_jsonb(OLD) - 'article_id') THEN
      RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.season_id IS DISTINCT FROM OLD.season_id THEN
    IF OLD.season_id IS NOT NULL OR NEW.season_id IS NULL
       OR (to_jsonb(NEW) - 'season_id') IS DISTINCT FROM (to_jsonb(OLD) - 'season_id')
       OR (SELECT count(*) FROM seasons) <> 1
       OR NOT EXISTS (SELECT 1 FROM seasons s WHERE s.id = NEW.season_id AND s.status = 'OPEN' AND NEW.movement_date >= s.start_date) THEN
      RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
    END IF;
  ELSIF (to_jsonb(NEW) - 'article_id') IS DISTINCT FROM (to_jsonb(OLD) - 'article_id') THEN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;

-- A posting holds a shared transaction lock until commit. Closing or starting a season takes
-- the corresponding exclusive lock, so a posting cannot cross the transition mid-transaction.
CREATE FUNCTION assign_posting_season() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  active_season uuid;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtext('seasons'));
  IF TG_OP = 'UPDATE' THEN
    -- Use the database clock after the lock: a request can have captured its application
    -- timestamp before waiting for a concurrent season close to commit.
    IF TG_TABLE_NAME IN ('fabric_inwards', 'cutting_batches', 'stitching_issues', 'stitching_receipts',
                         'wastage_entries', 'packing_entries', 'dispatches', 'vendor_imports') THEN
      IF OLD.reversed_at IS NULL AND NEW.reversed_at IS NOT NULL THEN
        NEW.reversed_at := clock_timestamp();
      END IF;
    END IF;
    IF OLD.season_id IS NOT NULL THEN
      SELECT id INTO active_season FROM seasons WHERE status = 'OPEN';
      IF OLD.season_id IS DISTINCT FROM active_season
         AND (to_jsonb(NEW) ->> TG_ARGV[0])::date IS DISTINCT FROM (to_jsonb(OLD) ->> TG_ARGV[0])::date THEN
        RAISE EXCEPTION 'SEASON_LOCKED: A posting from a closed season cannot be moved to another date. ::' USING ERRCODE = 'P0001';
      END IF;
      NEW.season_id := OLD.season_id;
    ELSIF NEW.season_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM seasons s WHERE s.id = NEW.season_id AND s.status = 'OPEN'
        AND (SELECT count(*) FROM seasons) = 1
        AND (to_jsonb(NEW) ->> TG_ARGV[0])::date >= s.start_date
    ) THEN
      RAISE EXCEPTION 'Cannot assign this posting to that season';
    END IF;
    RETURN NEW;
  END IF;

  SELECT id INTO NEW.season_id FROM seasons WHERE status = 'OPEN';
  RETURN NEW;
END $$;

DO $$
DECLARE
  entry record;
BEGIN
  FOR entry IN SELECT * FROM (VALUES
    ('fabric_inwards', 'inward_date'), ('fabric_movements', 'movement_date'),
    ('production_lots', 'production_date'), ('cutting_batches', 'cutting_date'),
    ('cutting_movements', 'movement_date'), ('lot_costs', 'entry_date'),
    ('stitching_issues', 'issue_date'), ('stitching_receipts', 'receipt_date'),
    ('rework_resolutions', 'resolved_on'), ('wastage_entries', 'entry_date'),
    ('packing_entries', 'pack_date'), ('godown_movements', 'movement_date'),
    ('dispatches', 'dispatch_date'), ('vendor_imports', 'import_date'), ('karigar_ledger', 'entry_date')
  ) AS items(table_name, date_column) LOOP
    EXECUTE format(
      'CREATE TRIGGER season_assignment BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION assign_posting_season(%L)',
      entry.table_name, entry.date_column
    );
  END LOOP;
END $$;

-- Records created before the first season existed belong to it when their dates are covered.
CREATE FUNCTION assign_first_season_postings(first_id uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  entry record;
  first_start date;
BEGIN
  SELECT start_date INTO STRICT first_start FROM seasons WHERE id = first_id AND status = 'OPEN';
  IF (SELECT count(*) FROM seasons) <> 1 THEN
    RAISE EXCEPTION 'Only the first season can claim pre-season postings';
  END IF;
  FOR entry IN SELECT * FROM (VALUES
    ('fabric_inwards', 'inward_date'), ('fabric_movements', 'movement_date'),
    ('production_lots', 'production_date'), ('cutting_batches', 'cutting_date'),
    ('cutting_movements', 'movement_date'), ('lot_costs', 'entry_date'),
    ('stitching_issues', 'issue_date'), ('stitching_receipts', 'receipt_date'),
    ('rework_resolutions', 'resolved_on'), ('wastage_entries', 'entry_date'),
    ('packing_entries', 'pack_date'), ('godown_movements', 'movement_date'),
    ('dispatches', 'dispatch_date'), ('vendor_imports', 'import_date'), ('karigar_ledger', 'entry_date')
  ) AS items(table_name, date_column) LOOP
    EXECUTE format('UPDATE %I SET season_id = $1 WHERE season_id IS NULL AND %I >= $2', entry.table_name, entry.date_column)
      USING first_id, first_start;
  END LOOP;
END $$;

COMMIT;
