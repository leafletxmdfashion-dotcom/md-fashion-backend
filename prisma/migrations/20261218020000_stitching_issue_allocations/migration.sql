-- Which cut output each stitching issue line took its pieces from, in the order they were taken.
-- Deleting or shrinking an issue returns pieces to exactly these outputs, so the pieces a lot's
-- cuttings show as waiting never change their source.
CREATE TABLE stitching_issue_allocations (
  issue_line_id uuid NOT NULL REFERENCES stitching_issue_lines (id) ON DELETE CASCADE,
  cutting_output_id uuid NOT NULL REFERENCES cutting_outputs (id),
  position int NOT NULL,
  quantity int NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (issue_line_id, cutting_output_id)
);
CREATE INDEX stitching_issue_allocations_output_idx ON stitching_issue_allocations (cutting_output_id);

-- Older issues: the source is certain only where one finalized output of the lot can have fed the
-- line (its size, and its colour unless the line is a bulk line). Those are filled in.
INSERT INTO stitching_issue_allocations (issue_line_id, cutting_output_id, position, quantity)
SELECT l.id, min(o.id::text)::uuid, 0, l.quantity
FROM stitching_issue_lines l
JOIN stitching_issues i ON i.id = l.issue_id AND i.status = 'POSTED'
JOIN production_lots p ON p.id = i.lot_id AND p.source <> 'WASTAGE'
JOIN cutting_outputs o ON o.lot_id = i.lot_id AND o.size_label = l.size_label
  AND (l.colour = '' OR o.colour_name = l.colour)
JOIN cutting_batches b ON b.id = o.batch_id AND b.status = 'FINALIZED'
WHERE l.quantity > 0
GROUP BY l.id, l.quantity
HAVING count(*) = 1;

-- Keep them only where they agree with what each output says has left it; anything else stays
-- unresolved (no rows), and is handled conservatively rather than guessed.
DELETE FROM stitching_issue_allocations a
USING (
  SELECT o.id
  FROM cutting_outputs o
  LEFT JOIN stitching_issue_allocations x ON x.cutting_output_id = o.id
  GROUP BY o.id, o.accepted_quantity, o.available_for_stitching
  HAVING COALESCE(sum(x.quantity), 0) <> o.accepted_quantity - o.available_for_stitching
) wrong
WHERE a.cutting_output_id = wrong.id;
