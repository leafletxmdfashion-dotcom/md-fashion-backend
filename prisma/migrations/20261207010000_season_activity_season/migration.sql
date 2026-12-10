-- Which season accepted each posting, next to its date: the open season's start can then be
-- corrected without leaving any of its postings dated before it.
CREATE OR REPLACE VIEW season_activity_dates AS
  SELECT inward_date AS day, season_id FROM fabric_inwards
  UNION ALL SELECT movement_date, season_id FROM fabric_movements
  UNION ALL SELECT production_date, season_id FROM production_lots
  UNION ALL SELECT cutting_date, season_id FROM cutting_batches
  UNION ALL SELECT movement_date, season_id FROM cutting_movements
  UNION ALL SELECT entry_date, season_id FROM lot_costs
  UNION ALL SELECT issue_date, season_id FROM stitching_issues
  UNION ALL SELECT receipt_date, season_id FROM stitching_receipts
  UNION ALL SELECT resolved_on, season_id FROM rework_resolutions
  UNION ALL SELECT entry_date, season_id FROM wastage_entries
  UNION ALL SELECT pack_date, season_id FROM packing_entries
  UNION ALL SELECT movement_date, season_id FROM godown_movements
  UNION ALL SELECT dispatch_date, season_id FROM dispatches
  UNION ALL SELECT import_date, season_id FROM vendor_imports
  UNION ALL SELECT entry_date, season_id FROM karigar_ledger;
