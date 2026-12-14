-- 20261214130000 — a stored sort date for records, so a page costs a page.
--
-- 20261214120000 let the database return one page and the totals. Measured on a 125,000-row
-- account, though, sorting it still parsed the date text for every row: 1.1 s for ten rows
-- and 2.1 s for the totals.
--
-- `records.date` is free text typed by the recorder, so the parsed date is kept alongside it
-- in a generated column. Generated columns are maintained by the database itself: this never
-- fires the version or audit triggers and never changes a record's version. Nothing is
-- rewritten either; `date` stays exactly as entered, and `date_key` is derived from it.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214130000_down.sql
BEGIN;

ALTER TABLE public.records
  ADD COLUMN IF NOT EXISTS date_key date
  GENERATED ALWAYS AS (public.date_key(date)) STORED;

-- The order the records table shows by default: newest first, undated last, oldest id last.
CREATE INDEX IF NOT EXISTS records_user_date_active_idx
  ON public.records (user_id, date_key DESC, id DESC)
  WHERE deleted_at IS NULL;

-- Re-point the two readers at the stored column. Same behaviour, no per-row parsing.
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
    WHEN 'date'     THEN 'r.date_key'
    ELSE 'r.date_key'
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

CREATE OR REPLACE FUNCTION public.record_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH mine AS (
    SELECT r.taxon, r.common, r.location,
           extract(year from r.date_key)::int  AS y,
           extract(month from r.date_key)::int AS m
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

REVOKE ALL ON FUNCTION public.list_records(uuid, integer, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_stats(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_records(uuid, integer, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_stats(uuid) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214130000', 'records_date_key')
ON CONFLICT (version) DO NOTHING;

COMMIT;
