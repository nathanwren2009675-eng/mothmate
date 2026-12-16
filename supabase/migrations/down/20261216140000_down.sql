-- Rollback for 20261216140000_account_settings.sql.
-- Settings revert to browser-only storage; the old server ignores this table.
BEGIN;

DROP TABLE IF EXISTS public.account_settings;

DELETE FROM public.schema_migrations WHERE version = '20261216140000';

COMMIT;
