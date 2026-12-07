-- Cutting masters are paid by the season: the pieces they cut in a season, counted once stitched,
-- at a rate per item set for that season (the same for every cutting master). Nothing is earned per
-- cutting; ending the season settles each master's statement into one ledger earning.

-- Every cutting master is on season pay, and only cutting masters are.
ALTER TABLE karigars DROP CONSTRAINT karigars_pay_mode_check;
ALTER TABLE karigars ADD CONSTRAINT karigars_pay_mode_check
  CHECK (pay_mode IN ('PER_PIECE', 'PER_PALA', 'PER_KG', 'FIXED_JOB', 'SALARY', 'SEASONAL'));
UPDATE karigars SET pay_mode = 'SEASONAL', pay_rate = 0 WHERE category = 'CUTTING_MASTER';
ALTER TABLE karigars ADD CONSTRAINT karigars_season_pay
  CHECK ((category = 'CUTTING_MASTER') = (pay_mode = 'SEASONAL'));

-- A cutting finalized by a season-paid master: its pay comes from the season statement.
-- Cuttings finalized before (paid per cutting at the time) stay false and are never paid twice.
ALTER TABLE cutting_batches ADD COLUMN season_pay boolean NOT NULL DEFAULT false;

ALTER TABLE karigar_ledger DROP CONSTRAINT karigar_ledger_source_type_check;
ALTER TABLE karigar_ledger ADD CONSTRAINT karigar_ledger_source_type_check
  CHECK (source_type IN ('CUTTING', 'STITCHING', 'REWORK', 'PACKING', 'MANUAL', 'RATE_CHANGE', 'SEASON'));

-- The cutting rate per piece of an item in a season.
CREATE TABLE season_rates (
  season_id uuid NOT NULL REFERENCES seasons (id),
  article_id uuid NOT NULL REFERENCES articles (id),
  rate numeric(12, 2) NOT NULL CHECK (rate >= 0),
  updated_by uuid NOT NULL REFERENCES users (id),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, article_id)
);

-- One cutting master's season, settled when the season ended (reversed if it is reopened).
CREATE TABLE season_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  season_id uuid NOT NULL REFERENCES seasons (id),
  karigar_id uuid NOT NULL REFERENCES karigars (id),
  cut integer NOT NULL,
  stitched integer NOT NULL,
  -- Pieces not yet stitched when the season ended, paid at the cut count by the admin's choice.
  paid_at_cut integer NOT NULL DEFAULT 0,
  earned numeric(14, 2) NOT NULL,
  opening numeric(14, 2) NOT NULL,
  kharcha numeric(14, 2) NOT NULL,
  other numeric(14, 2) NOT NULL,
  net numeric(14, 2) NOT NULL,
  status text NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX season_settlements_once ON season_settlements (season_id, karigar_id) WHERE status = 'POSTED';

CREATE TABLE season_settlement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id uuid NOT NULL REFERENCES season_settlements (id),
  article_id uuid NOT NULL REFERENCES articles (id),
  item text NOT NULL,
  position integer NOT NULL,
  cut integer NOT NULL,
  stitched integer NOT NULL,
  paid integer NOT NULL,
  rate numeric(12, 2) NOT NULL,
  amount numeric(14, 2) NOT NULL
);
CREATE TRIGGER season_settlement_lines_append_only BEFORE UPDATE OR DELETE ON season_settlement_lines
  FOR EACH ROW EXECUTE FUNCTION reject_ledger_change();

-- What a season closed with (stock, work in hand, balances, totals), saved when it ends.
ALTER TABLE seasons ADD COLUMN closing jsonb;

-- Reopening an ended season is the Owner's call.
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, 'seasons.reopen' FROM roles r WHERE r.key = 'OWNER'
ON CONFLICT DO NOTHING;
