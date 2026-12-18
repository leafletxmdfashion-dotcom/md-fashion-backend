-- Stitching work can go to a saved team, one karigar, or a one-off group (no team record). The
-- kind follows from the two existing columns, so older writers keep working unchanged.
ALTER TABLE stitching_issues DROP CONSTRAINT stitching_issues_assignee_check;
ALTER TABLE stitching_issues ADD CONSTRAINT stitching_issues_assignee_check CHECK (num_nonnulls(team_id, karigar_id) <= 1);
ALTER TABLE stitching_issues ADD COLUMN assignee_kind text GENERATED ALWAYS AS (
  CASE WHEN team_id IS NOT NULL THEN 'TEAM' WHEN karigar_id IS NOT NULL THEN 'SOLO' ELSE 'AD_HOC' END) STORED;

-- Who is paid for one receipt, and in what proportion. This is the receipt's own record: later
-- rate changes, rework pay and corrections of this receipt use it, not the issue's roster.
CREATE TABLE stitching_receipt_participants (
  receipt_id   uuid NOT NULL REFERENCES stitching_receipts(id),
  karigar_id   uuid NOT NULL REFERENCES karigars(id),
  karigar_name text NOT NULL,
  position     int NOT NULL,
  -- ISSUE: on the issue's roster. ADDED: brought in for this receipt only.
  source       text NOT NULL CHECK (source IN ('ISSUE', 'ADDED')),
  included     boolean NOT NULL,
  -- What was typed, kept for the record: a share (PERCENT) or rupees (AMOUNT).
  percent      numeric(5, 2) CHECK (percent BETWEEN 0 AND 100),
  amount       numeric(14, 2) CHECK (amount >= 0),
  -- The share of this receipt's pay, relative to the others: 1 (equal), hundredths of a percent, or
  -- the agreed paisa. Zero for someone left out.
  weight       bigint NOT NULL CHECK (weight >= 0 AND (included OR weight = 0)),
  PRIMARY KEY (receipt_id, karigar_id)
);

-- Receipts so far were split over the issue's members: equally, or (a custom split) as the pay
-- actually posted for them shows.
INSERT INTO stitching_receipt_participants (receipt_id, karigar_id, karigar_name, position, source, included, weight)
SELECT r.id, m.karigar_id, m.karigar_name,
       row_number() OVER (PARTITION BY r.id ORDER BY m.karigar_name, m.karigar_id) - 1, 'ISSUE', true,
       CASE WHEN r.split_method = 'EQUAL' OR COALESCE(t.paisa, 0) = 0 THEN 1 ELSE COALESCE(e.paisa, 0) END
FROM stitching_receipts r
JOIN stitching_issue_members m ON m.issue_id = r.issue_id
LEFT JOIN (SELECT source_id, karigar_id, round(sum(amount) * 100)::bigint AS paisa FROM karigar_ledger
           WHERE source_type = 'STITCHING' AND type = 'EARNING' GROUP BY 1, 2) e
  ON e.source_id = r.id AND e.karigar_id = m.karigar_id
LEFT JOIN (SELECT source_id, round(sum(amount) * 100)::bigint AS paisa FROM karigar_ledger
           WHERE source_type = 'STITCHING' AND type = 'EARNING' GROUP BY 1) t
  ON t.source_id = r.id;

-- Recovered rework is paid like its receipt. Rework resolved before this keeps the rule it was
-- paid under (the issue's roster). Set through the default, so no posted row is rewritten.
ALTER TABLE rework_resolutions ADD COLUMN pay_basis text NOT NULL DEFAULT 'ISSUE' CHECK (pay_basis IN ('ISSUE', 'RECEIPT'));
ALTER TABLE rework_resolutions ALTER COLUMN pay_basis SET DEFAULT 'RECEIPT';

-- Which receipt or rework resolution each person's part of a rate change belongs to.
CREATE TABLE rate_change_allocations (
  rate_change_id uuid NOT NULL REFERENCES rate_changes(id),
  origin_type    text NOT NULL CHECK (origin_type IN ('STITCHING', 'REWORK')),
  origin_id      uuid NOT NULL,
  karigar_id     uuid NOT NULL REFERENCES karigars(id),
  amount         numeric(14, 2) NOT NULL,
  PRIMARY KEY (rate_change_id, origin_id, karigar_id)
);

CREATE INDEX rate_change_allocations_origin ON rate_change_allocations (origin_id);

-- A posting sent twice (lost reply, double tap) is made once: the second gets the first's result.
CREATE TABLE idempotency_keys (
  actor_id     uuid NOT NULL REFERENCES users(id),
  scope        text NOT NULL,
  key          text NOT NULL,
  request_hash text NOT NULL,
  result       jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor_id, scope, key)
);
