-- Make from wastage, with its source on record.
-- A cutting's offcut (its WASTAGE movement) can be reused: cut again into counted pieces in Cutting
-- (a finalized cutting with no fabric from the store), or made directly in Stitching. Either way the
-- reuse names its source: a listed offcut, or just the fabric the scrap came from. The offcut's kg
-- stays an estimate: nothing is subtracted from it, and store stock is never touched.

-- Lots of recycled cut pieces: counted through cutting_outputs like any cut lot.
ALTER TABLE production_lots DROP CONSTRAINT production_lots_source_check;
ALTER TABLE production_lots ADD CONSTRAINT production_lots_source_check
  CHECK (source IN ('CUTTING', 'WASTAGE', 'WASTAGE_CUT'));

ALTER TABLE cutting_batches
  ADD COLUMN origin text NOT NULL DEFAULT 'STOCK',
  ADD COLUMN wastage_movement_id uuid REFERENCES cutting_movements (id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  ADD COLUMN wastage_fabric_id uuid REFERENCES fabrics (id) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE cutting_batches ADD CONSTRAINT cutting_batches_origin_check CHECK (origin IN ('STOCK', 'WASTAGE'));
-- A cutting from wastage names exactly one source; a cutting from store stock names none.
ALTER TABLE cutting_batches ADD CONSTRAINT cutting_batches_wastage_source CHECK (
  num_nonnulls(wastage_movement_id, wastage_fabric_id) = CASE origin WHEN 'WASTAGE' THEN 1 ELSE 0 END);
CREATE INDEX cutting_batches_wastage_movement_idx ON cutting_batches (wastage_movement_id) WHERE wastage_movement_id IS NOT NULL;

-- Direct wastage entries: the source is optional (entries from before this have none).
ALTER TABLE wastage_entries
  ADD COLUMN source_movement_id uuid REFERENCES cutting_movements (id) ON DELETE NO ACTION ON UPDATE NO ACTION,
  ADD COLUMN source_fabric_id uuid REFERENCES fabrics (id) ON DELETE NO ACTION ON UPDATE NO ACTION;
ALTER TABLE wastage_entries ADD CONSTRAINT wastage_entries_one_source
  CHECK (num_nonnulls(source_movement_id, source_fabric_id) <= 1);
CREATE INDEX wastage_entries_source_movement_idx ON wastage_entries (source_movement_id) WHERE source_movement_id IS NOT NULL;

-- An offcut stays available for reuse until someone marks it used up (and can be unmarked).
CREATE TABLE wastage_source_status (
  cutting_movement_id uuid PRIMARY KEY REFERENCES cutting_movements (id) ON DELETE CASCADE,
  used_up_at timestamptz NOT NULL DEFAULT now(),
  used_up_by uuid NOT NULL REFERENCES users (id),
  note text CHECK (char_length(note) <= 300)
);
