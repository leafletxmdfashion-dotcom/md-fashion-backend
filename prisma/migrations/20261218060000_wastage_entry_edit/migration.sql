-- An item made from wastage can now be edited, through its stitching issue: the pieces of a size
-- may be corrected, like the lines of any other issue (the edit is kept in the audit log). A line
-- is still never removed, and never moves to another entry, size or position.

CREATE FUNCTION wastage_entry_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.id = OLD.id AND NEW.entry_id = OLD.entry_id
     AND NEW.size_label = OLD.size_label AND NEW.position = OLD.position THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION '% is append-only: only the pieces of a line can be corrected', TG_TABLE_NAME;
END $$;

DROP TRIGGER wastage_entry_lines_append_only ON wastage_entry_lines;

CREATE TRIGGER wastage_entry_lines_guard BEFORE UPDATE OR DELETE ON wastage_entry_lines
  FOR EACH ROW EXECUTE FUNCTION wastage_entry_line_guard();
