-- 20261214120000 — read a collection in pages, and read its totals, without loading it all.
--
-- `/api/load` returns every record so the browser can filter them itself. That is fine for
-- a few thousand records and painful for a hundred thousand: the server pages through the
-- database, serialises ~68 MB, and the browser holds it all before the first row appears.
--
-- These functions let the first screen appear from a page of ten records plus a summary.
-- They read only, take the owner as an argument, and never widen what an account can see.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214120000_down.sql
BEGIN;

-- 1. A date for sorting and counting out of free text.
--    Recorders type "07/07/2025" most of the time, and often add words ("07/07/2025 MV
--    trap"), so only a clean DD/MM/YYYY or YYYY-MM-DD counts. Anything else is NULL, which
--    sorts last and is left out of the year list, rather than being guessed at.
--    An impossible day (31 February) is not an error: the month start plus the offset keeps
--    it in March, which is close enough for a sort key and can never fail a page.
CREATE OR REPLACE FUNCTION public.date_key(p_text text)
RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT CASE
    WHEN p_text ~ '^\d{1,2}/\d{1,2}/\d{4}$'
     AND substring(p_text from 4 for 2)::int BETWEEN 1 AND 12
     AND substring(p_text from 1 for 2)::int BETWEEN 1 AND 31
     AND substring(p_text from 7 for 4)::int BETWEEN 1 AND 9999
      THEN make_date(substring(p_text from 7 for 4)::int,
                     substring(p_text from 4 for 2)::int, 1)
           + (substring(p_text from 1 for 2)::int - 1)
    WHEN p_text ~ '^\d{4}-\d{2}-\d{2}$'
     AND substring(p_text from 6 for 2)::int BETWEEN 1 AND 12
     AND substring(p_text from 9 for 2)::int BETWEEN 1 AND 31
     AND substring(p_text from 1 for 4)::int BETWEEN 1 AND 9999
      THEN make_date(substring(p_text from 1 for 4)::int,
                     substring(p_text from 6 for 2)::int, 1)
           + (substring(p_text from 9 for 2)::int - 1)
  END
$function$;

-- 2. One page of a user's live records, in the order the table shows them.
CREATE OR REPLACE FUNCTION public.list_records(
  p_user_id uuid,
  p_limit   integer DEFAULT 10,
  p_offset  integer DEFAULT 0,
  p_sort    text DEFAULT 'date',
  p_dir     text DEFAULT 'desc'
)
RETURNS SETOF public.records
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_dir   text := CASE WHEN lower(coalesce(p_dir, 'desc')) = 'asc' THEN 'ASC' ELSE 'DESC' END;
  v_order text;
BEGIN
  -- A whitelist, so the sort name can never reach the query as SQL.
  v_order := CASE p_sort
    WHEN 'taxon'    THEN 'lower(r.taxon)'
    WHEN 'common'   THEN 'lower(r.common)'
    WHEN 'location' THEN 'lower(r.location)'
    WHEN 'code'     THEN 'r.code'
    WHEN 'quantity' THEN 'r.quantity'
    WHEN 'id'       THEN 'r.id'
    WHEN 'date'     THEN 'public.date_key(r.date)'
    ELSE 'public.date_key(r.date)'
  END;

  RETURN QUERY EXECUTE format(
    'SELECT r.* FROM public.records r
      WHERE r.user_id = $1 AND r.deleted_at IS NULL
      ORDER BY %s %s NULLS LAST, r.id %s
      LIMIT $2 OFFSET $3',
    v_order, v_dir, v_dir)
  USING p_user_id,
        least(greatest(coalesce(p_limit, 10), 1), 200),
        greatest(coalesce(p_offset, 0), 0);
END;
$function$;

-- 3. The numbers the dashboard used to count in the browser. Species and site counts follow
--    the page's own rules exactly: species is the taxon, or the common name where there is
--    no taxon; a site is a location, trimmed and compared without case.
CREATE OR REPLACE FUNCTION public.record_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH mine AS (
    SELECT r.taxon, r.common, r.location,
           extract(year from public.date_key(r.date))::int AS y,
           extract(month from public.date_key(r.date))::int AS m
    FROM public.records r
    WHERE r.user_id = p_user_id AND r.deleted_at IS NULL
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM mine),
    'species', (SELECT count(DISTINCT coalesce(nullif(taxon, ''), common)) FROM mine
                 WHERE coalesce(nullif(taxon, ''), common) IS NOT NULL
                   AND coalesce(nullif(taxon, ''), common) <> ''),
    'sites', (SELECT count(DISTINCT lower(btrim(location))) FROM mine
               WHERE btrim(coalesce(location, '')) <> ''),
    'thisMonth', (SELECT count(*) FROM mine
                   WHERE y = extract(year from now())::int AND m = extract(month from now())::int),
    'years', (SELECT coalesce(jsonb_agg(y ORDER BY y DESC), '[]'::jsonb)
                FROM (SELECT DISTINCT y FROM mine WHERE y IS NOT NULL) ys),
    'siteNames', (SELECT coalesce(jsonb_agg(n ORDER BY lower(n)), '[]'::jsonb)
                    FROM (SELECT DISTINCT btrim(location) AS n FROM mine
                           WHERE btrim(coalesce(location, '')) <> '') s)
  );
$function$;

REVOKE ALL ON FUNCTION public.date_key(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.list_records(uuid, integer, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_stats(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.date_key(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.list_records(uuid, integer, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_stats(uuid) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214120000', 'paged_records_and_stats')
ON CONFLICT (version) DO NOTHING;

COMMIT;
