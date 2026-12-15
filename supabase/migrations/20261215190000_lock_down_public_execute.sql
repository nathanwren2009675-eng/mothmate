-- 20261215190000 — lock the migration log and close public EXECUTE on two functions.
--
-- Found by Supabase's "RLS disabled in public" advisor and a follow-up check with the
-- anon key:
--   1. public.schema_migrations had RLS off and full grants for anon/authenticated, so the
--      anon key could read and change the migration log over the REST API. The log holds no
--      personal data (version, name, time), but it should be server-only like every other
--      table.
--   2. PostgreSQL gives EXECUTE on new functions to PUBLIC by default. An earlier migration
--      revoked import_records() from anon and authenticated but not PUBLIC, so both keys
--      could still call it over the API (confirmed: an empty anon RPC call returned 200).
--      It is SECURITY DEFINER and writes records for whichever account id it is handed.
--      snapshot_record_version() has the same PUBLIC grant (it is a trigger function and is
--      not exposed as an RPC).
--
-- The server talks to the database with the service_role key, which bypasses RLS and keeps
-- its grants, so app behaviour does not change.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261215190000_down.sql
BEGIN;

-- 1. Migration log: RLS on with no policies, and no privileges for the browser roles.
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.schema_migrations TO service_role;

-- 2. Remove the implicit PUBLIC grant (and any explicit anon/authenticated grants) from both
--    functions. service_role keeps EXECUTE: imports and the record-version trigger rely on it.
REVOKE ALL ON FUNCTION public.import_records(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_records(uuid, uuid, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.snapshot_record_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_record_version() TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261215190000', 'lock_down_public_execute')
ON CONFLICT (version) DO NOTHING;

COMMIT;
