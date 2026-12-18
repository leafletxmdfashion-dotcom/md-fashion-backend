-- Totals that must not move across a schema upgrade. Run before and after `db:migrate`, then diff.
-- psql -At -f tools/upgrade-totals.sql
SELECT 'fabric', f.name, s.balance, s.purchased_qty, s.purchased_amount
  FROM fabric_stock s JOIN fabrics f ON f.id = s.fabric_id ORDER BY f.name;
SELECT 'fabric_moves', fabric_id, coalesce(season_id::text, '-'), type, sum(qty_in), sum(qty_out), count(*)
  FROM fabric_movements GROUP BY 2, 3, 4 ORDER BY 2, 3, 4;
SELECT 'pay', k.number, coalesce(l.season_id::text, '-'), l.type, sum(l.amount), count(*)
  FROM karigar_ledger l JOIN karigars k ON k.id = l.karigar_id GROUP BY 2, 3, 4 ORDER BY 2, 3, 4;
SELECT 'output', lot_id, size_label, coalesce(colour_name, '-'), sum(accepted_quantity), sum(available_for_stitching)
  FROM cutting_outputs GROUP BY 2, 3, 4 ORDER BY 2, 3, 4;
SELECT 'lot_cost', lot_id, coalesce(season_id::text, '-'), kind, sum(amount), count(*)
  FROM lot_costs GROUP BY 2, 3, 4 ORDER BY 2, 3, 4;
SELECT 'godown', article_id, size_label, qty_in, qty_out, balance FROM godown_stock ORDER BY 2, 3;
SELECT 'issue', number, status, coalesce(rate::text, 'pending'), split_method, coalesce(team_name, '-') FROM stitching_issues ORDER BY number;
SELECT 'receipt', number, status, good, coalesce(earning::text, '-'), split_method FROM stitching_receipts ORDER BY number;
SELECT 'packing', number, status, pieces, coalesce(rate::text, 'pending'), coalesce(earning::text, '-') FROM packing_entries ORDER BY number;
SELECT 'settlement', settlement_id, position, item, cut, stitched, paid, rate, amount FROM season_settlement_lines ORDER BY 2, 3;
SELECT 'karigar', number, name, category, active, coalesce(user_id::text, '-') FROM karigars ORDER BY number;
