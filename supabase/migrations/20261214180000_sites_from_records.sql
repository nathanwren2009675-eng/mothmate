-- Sites that come from records, plus a longer import budget.
--
-- 1. import_records gets its own statement timeout. The bulk insert fires the audit and
--    version triggers once per row, so a large single call can exceed the database's default
--    8 seconds. Measured: 5,000 rows take about 3.4 s, 25,000 rows were cancelled. The server
--    now splits a failed chunk, and this headroom stops a legitimate 5,000-row chunk failing.
-- 2. sync_user_sites_from_records saves one site per distinct record location, with the grid
--    reference and vice county that location most often carries. It only ever INSERTs site
--    rows: it never writes to records, never changes a saved site, and never touches another
--    account. Existing sites are left exactly as they are.
--
-- Rollback: supabase/migrations/down/20261214180000_down.sql

BEGIN;

ALTER FUNCTION public.import_records(uuid, uuid, jsonb) SET statement_timeout TO '45s';

CREATE OR REPLACE FUNCTION public.sync_user_sites_from_records(p_user_id uuid)
RETURNS TABLE(created integer, already integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_created integer := 0;
  v_total integer := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'A user id is required';
  END IF;

  -- One row per place name: the spelling used most often, and the grid reference that name
  -- carries most often. name_key is a generated column, so it is never written here.
  WITH candidates AS (
    SELECT left(btrim(r.location), 120) AS name,
           mode() WITHIN GROUP (ORDER BY NULLIF(btrim(r.grid_reference), '')) AS grid_reference,
           min(NULLIF(btrim(r.vice_county), '')) AS vice_county
    FROM public.records AS r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND NULLIF(btrim(r.location), '') IS NOT NULL
    GROUP BY 1
  ), ins AS (
    INSERT INTO public.sites (user_id, name, grid_reference, vice_county)
    SELECT p_user_id, c.name, c.grid_reference, COALESCE(c.vice_county, '')
    FROM candidates AS c
    ON CONFLICT (user_id, name_key) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO v_created FROM ins;

  SELECT count(DISTINCT left(btrim(r.location), 120)) INTO v_total
  FROM public.records AS r
  WHERE r.user_id = p_user_id
    AND r.deleted_at IS NULL
    AND NULLIF(btrim(r.location), '') IS NOT NULL;

  RETURN QUERY SELECT v_created, GREATEST(v_total - v_created, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_user_sites_from_records(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_user_sites_from_records(uuid) TO service_role;

COMMIT;
