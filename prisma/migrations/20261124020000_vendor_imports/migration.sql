-- Finished items bought from other vendors and put straight into the godown, beside what the factory
-- makes. One import is one vendor bill (IM-0001…) with lines per item and size at a bought rate. Each
-- line posts an IMPORT_IN godown movement, so imported stock sits in the same godown_stock as packed
-- stock and goes out by the same dispatches. Reversing posts IMPORT_REVERSAL movements; the stock
-- CHECK (balance >= 0) refuses it once those pieces have been dispatched.

CREATE TABLE vendor_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number integer GENERATED ALWAYS AS IDENTITY UNIQUE,
  import_date date NOT NULL,
  vendor text NOT NULL CHECK (char_length(btrim(vendor)) BETWEEN 1 AND 100),
  bill_no text CHECK (char_length(bill_no) <= 40),
  notes text CHECK (char_length(notes) <= 500),
  pieces integer NOT NULL CHECK (pieces > 0),
  amount numeric(14, 2) NOT NULL CHECK (amount >= 0),
  status text NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
  reversed_at timestamptz,
  reversed_by uuid REFERENCES users (id),
  reversal_reason text CHECK (char_length(reversal_reason) <= 500),
  created_by uuid NOT NULL REFERENCES users (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT vendor_imports_reversed CHECK ((status = 'REVERSED') = (reversed_at IS NOT NULL))
);
CREATE INDEX vendor_imports_date_idx ON vendor_imports (import_date DESC, number DESC);

-- What was bought: item, size, pieces and rate. Like the godown ledger, only article_id may change
-- (an item merge moves it); everything else is fixed once posted.
CREATE TABLE vendor_import_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  import_id uuid NOT NULL REFERENCES vendor_imports (id),
  article_id uuid NOT NULL REFERENCES articles (id),
  size_label text NOT NULL CHECK (char_length(btrim(size_label)) BETWEEN 1 AND 20),
  position integer NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  rate numeric(12, 2) NOT NULL CHECK (rate >= 0),
  amount numeric(14, 2) NOT NULL CHECK (amount >= 0)
);
CREATE INDEX vendor_import_lines_import_idx ON vendor_import_lines (import_id);
CREATE INDEX vendor_import_lines_article_idx ON vendor_import_lines (article_id);
CREATE TRIGGER vendor_import_lines_append_only BEFORE UPDATE OR DELETE ON vendor_import_lines
  FOR EACH ROW EXECUTE FUNCTION guard_godown_movement();

ALTER TABLE godown_movements ADD COLUMN import_id uuid REFERENCES vendor_imports (id);
ALTER TABLE godown_movements DROP CONSTRAINT godown_movements_type_check;
ALTER TABLE godown_movements ADD CONSTRAINT godown_movements_type_check CHECK (type IN (
  'PACKED_IN', 'PACKING_REVERSAL', 'DISPATCH', 'DISPATCH_REVERSAL', 'ADJUST_IN', 'ADJUST_OUT',
  'IMPORT_IN', 'IMPORT_REVERSAL'
));
ALTER TABLE godown_movements DROP CONSTRAINT godown_movements_source;
ALTER TABLE godown_movements ADD CONSTRAINT godown_movements_source CHECK (
  (type IN ('PACKED_IN', 'PACKING_REVERSAL')) = (packing_entry_id IS NOT NULL)
  AND (type IN ('DISPATCH', 'DISPATCH_REVERSAL')) = (dispatch_id IS NOT NULL)
  AND (type IN ('IMPORT_IN', 'IMPORT_REVERSAL')) = (import_id IS NOT NULL)
  AND (type NOT IN ('ADJUST_IN', 'ADJUST_OUT') OR reason IS NOT NULL));
CREATE INDEX godown_movements_import_idx ON godown_movements (import_id) WHERE import_id IS NOT NULL;

-- Recording imports is for the Owner and Admin.
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, 'godown.import' FROM roles r WHERE r.key IN ('OWNER', 'ADMIN')
ON CONFLICT DO NOTHING;
