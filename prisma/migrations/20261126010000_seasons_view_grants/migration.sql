-- Every list that keeps to a season (fabric, stitching, packing, godown, payments, costing) needs
-- to know the seasons, so anyone who can see one of those areas can see the seasons too (the
-- first grant only covered roles with production.view, leaving out e.g. the Store Keeper).
INSERT INTO role_permissions (role_id, permission)
SELECT DISTINCT rp.role_id, 'seasons.view' FROM role_permissions rp
WHERE rp.permission IN (
  'production.view', 'fabric.view', 'stitching.view', 'packing.view', 'godown.view', 'payments.view', 'costing.view'
)
ON CONFLICT DO NOTHING;
