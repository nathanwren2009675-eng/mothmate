-- Rollback for 20261214120000_paged_records_and_stats.sql.
-- The app keeps working: it falls back to /api/load for the first screen as well.
BEGIN;

DROP FUNCTION IF EXISTS public.record_stats(uuid);
DROP FUNCTION IF EXISTS public.list_records(uuid, integer, integer, text, text);
DROP FUNCTION IF EXISTS public.date_key(text);

DELETE FROM public.schema_migrations WHERE version = '20261214120000';

COMMIT;
