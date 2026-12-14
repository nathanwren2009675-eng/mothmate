-- Rollback for 20261214110000_search_taxa.sql. Removes the search function; the app falls
-- back to the CSV checklist, which is still shipped and loaded.
BEGIN;

DROP FUNCTION IF EXISTS public.search_taxa(text, integer);

DELETE FROM public.schema_migrations WHERE version = '20261214110000';

COMMIT;
