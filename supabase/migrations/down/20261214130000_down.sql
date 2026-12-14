-- Rollback for 20261214130000_records_date_key.sql.
-- Reverts the two readers to parsing the date text, then removes the column and index.
-- Record values are untouched: `date` itself is not changed by this migration or its undo.
BEGIN;

DROP INDEX IF EXISTS public.records_user_date_active_idx;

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

CREATE OR REPLACE FUNCTION public.record_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH mine AS (
    SELECT r.taxon, r.common, r.location,
           extract(year from public.date_key(r.date))::int  AS y,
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

REVOKE ALL ON FUNCTION public.list_records(uuid, integer, integer, text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_stats(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_records(uuid, integer, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_stats(uuid) TO service_role;

ALTER TABLE public.records DROP COLUMN IF EXISTS date_key;

DELETE FROM public.schema_migrations WHERE version = '20261214130000';

COMMIT;
