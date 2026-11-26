-- Approvals are removed: reversals and adjustments run directly (still reversal-only and audited).
-- Past approval events stay in the audit log.
DELETE FROM role_permissions WHERE permission = 'approvals.decide';
DELETE FROM user_permission_overrides WHERE permission = 'approvals.decide';
DROP TABLE approval_requests;
ALTER TABLE app_settings DROP COLUMN approve_adjustments, DROP COLUMN approve_reversals;
