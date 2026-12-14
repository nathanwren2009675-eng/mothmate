-- Rollback for 20261214190000_backup_runs.sql.
-- Drops the run log. Any rows in it are only the backup history, and the dumps themselves are
-- untouched, so nothing that matters is lost.
BEGIN;
DROP TABLE IF EXISTS public.backup_runs;
COMMIT;
