-- Rollback for 20261213230000_taxa_reference.sql.
-- Removes the link and the reference tables. Record identifications are untouched: every
-- taxon, common and code value stays as the recorder entered it, and no version rows are
-- created or removed by this script.
-- Take a backup (bash backups/backup.sh) before running this.
BEGIN;

DROP FUNCTION IF EXISTS public.link_record_taxa(uuid, uuid);
DROP TABLE IF EXISTS public.record_taxa;

DROP INDEX IF EXISTS public.records_user_taxon_idx;
ALTER TABLE public.records DROP COLUMN IF EXISTS taxon_id;

DROP TABLE IF EXISTS public.taxon_names;
DROP TABLE IF EXISTS public.taxa;

DELETE FROM public.schema_migrations WHERE version = '20261213230000';

COMMIT;
