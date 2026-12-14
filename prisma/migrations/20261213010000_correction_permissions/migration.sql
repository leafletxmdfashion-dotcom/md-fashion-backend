-- Fix own entries any day: the roles that enter data (Owner holds every permission implicitly).
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, 'corrections.self' FROM roles r
WHERE r.key IN ('ADMIN', 'MANAGER', 'STORE_KEEPER', 'CUTTING_MASTER', 'STITCHING_SUPERVISOR', 'PACKING_STAFF', 'GODOWN_STAFF')
ON CONFLICT DO NOTHING;

-- Undo everything (an entry with every entry built on it): Admin; Owner implicitly.
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, 'corrections.cascade' FROM roles r WHERE r.key = 'ADMIN'
ON CONFLICT DO NOTHING;
