-- Who works in which season. A person is one row in karigars for life (same number, login and
-- ledger); this table says whether they are on a season's roster. No row = not enrolled.
CREATE TABLE karigar_season_memberships (
  season_id  uuid NOT NULL REFERENCES seasons(id),
  karigar_id uuid NOT NULL REFERENCES karigars(id),
  status     text NOT NULL CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  -- INFERRED: worked out from past work or the old active flag, not chosen by someone.
  origin     text NOT NULL DEFAULT 'EXPLICIT' CHECK (origin IN ('EXPLICIT', 'INFERRED')),
  reason     text,
  changed_by uuid REFERENCES users(id),
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season_id, karigar_id)
);

CREATE INDEX karigar_season_memberships_karigar ON karigar_season_memberships (karigar_id);

-- Past seasons: anyone with season-tagged work or pay was on that roster. In the open season a
-- person who has since been switched off shows as archived. No money or login row is touched.
INSERT INTO karigar_season_memberships (season_id, karigar_id, status, origin)
SELECT e.season_id, e.karigar_id,
       CASE WHEN s.status = 'OPEN' AND NOT k.active THEN 'ARCHIVED' ELSE 'ACTIVE' END, 'INFERRED'
FROM (
  SELECT season_id, karigar_id FROM karigar_ledger
  UNION SELECT season_id, cutting_master_id FROM cutting_batches
  UNION SELECT season_id, karigar_id FROM stitching_issues
  UNION SELECT i.season_id, m.karigar_id FROM stitching_issue_members m JOIN stitching_issues i ON i.id = m.issue_id
  UNION SELECT p.season_id, m.karigar_id FROM packing_entry_members m JOIN packing_entries p ON p.id = m.entry_id
) e
JOIN seasons s ON s.id = e.season_id
JOIN karigars k ON k.id = e.karigar_id
WHERE e.season_id IS NOT NULL AND e.karigar_id IS NOT NULL;

-- The open season carries on with everyone who is active today.
INSERT INTO karigar_season_memberships (season_id, karigar_id, status, origin)
SELECT s.id, k.id, 'ACTIVE', 'INFERRED' FROM seasons s CROSS JOIN karigars k
WHERE s.status = 'OPEN' AND k.active
ON CONFLICT DO NOTHING;
