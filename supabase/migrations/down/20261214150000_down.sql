-- Rollback for 20261214150000_dashboard_data.sql.
-- The app falls back to counting the loaded records in the browser, which is where it
-- started; removing the function only costs speed, never correctness.
BEGIN;

DROP FUNCTION IF EXISTS public.dashboard_data(uuid, text, integer, text, text, text);

DELETE FROM public.schema_migrations WHERE version = '20261214150000';

COMMIT;
