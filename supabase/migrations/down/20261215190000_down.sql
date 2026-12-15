-- Rollback for 20261215190000_lock_down_public_execute.sql.
-- Reopens the previous grants. Only use this to debug a server call that fails with a
-- permission error: it puts back the public EXECUTE hole on import_records().
BEGIN;

DELETE FROM public.schema_migrations WHERE version = '20261215190000';
REVOKE SELECT, INSERT ON TABLE public.schema_migrations FROM service_role;
GRANT ALL ON TABLE public.schema_migrations TO anon, authenticated;
ALTER TABLE public.schema_migrations DISABLE ROW LEVEL SECURITY;

GRANT EXECUTE ON FUNCTION public.import_records(uuid, uuid, jsonb) TO PUBLIC;
GRANT EXECUTE ON FUNCTION public.snapshot_record_version() TO PUBLIC, anon, authenticated;

COMMIT;
