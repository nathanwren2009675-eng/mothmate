-- Rollback for 20261214180000_sites_from_records.sql.
-- Drops the site-from-records function and returns import_records to the database default
-- statement timeout. Site rows that were already created are kept: they are the user's saved
-- sites and deleting them here would throw away real data.
BEGIN;

DROP FUNCTION IF EXISTS public.sync_user_sites_from_records(uuid);

ALTER FUNCTION public.import_records(uuid, uuid, jsonb) RESET statement_timeout;

COMMIT;
