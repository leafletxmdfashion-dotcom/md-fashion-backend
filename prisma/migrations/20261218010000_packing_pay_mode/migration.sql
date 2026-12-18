-- Packing without a paid assignee: the pieces go to the godown, nobody earns packing pay.
-- ASSIGNED: exactly one packing team or person (the rate may still be pending).
-- UNASSIGNED: no team, no person, no rate, no earning — and so never "rate pending".
-- Every existing entry is ASSIGNED.
ALTER TABLE packing_entries ADD COLUMN pay_mode text NOT NULL DEFAULT 'ASSIGNED';

ALTER TABLE packing_entries DROP CONSTRAINT packing_entries_packed_by_check;
ALTER TABLE packing_entries ADD CONSTRAINT packing_entries_packed_by_check CHECK (
  (packer_id IS NULL) = (packer_name IS NULL)
  AND (team_id IS NULL) = (team_name IS NULL)
  AND (
    (pay_mode = 'ASSIGNED' AND num_nonnulls(team_id, packer_id) = 1)
    OR (pay_mode = 'UNASSIGNED' AND team_id IS NULL AND packer_id IS NULL AND rate IS NULL AND earning = 0)
  )
);

-- An unassigned entry never has members to pay.
CREATE FUNCTION packing_entry_members_assigned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT pay_mode FROM packing_entries WHERE id = NEW.entry_id) <> 'ASSIGNED' THEN
    RAISE EXCEPTION 'A packing entry without pay has no members';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER packing_entry_members_assigned BEFORE INSERT ON packing_entry_members
  FOR EACH ROW EXECUTE FUNCTION packing_entry_members_assigned();
