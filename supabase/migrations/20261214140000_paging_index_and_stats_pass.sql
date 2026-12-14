-- 20261214140000 — make the default page an index lookup, and count the totals in one pass.
--
-- Measuring 20261214130000 on a 125,000-row account showed two leftovers:
--   * the index ordered dates DESC with the default NULLS FIRST, but the page asks for
--     NULLS LAST, so the newest-first page could not use it (393 ms). With the matching
--     index the same page is 2 ms.
--   * record_stats ran its six subqueries as six passes over the account (2.3 s, spilling
--     to disk). One aggregate pass is about 1 s on this shared database.
--
-- Undated records stay where they were: last in the table, and out of the year list.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214140000_down.sql
BEGIN;

DROP INDEX IF EXISTS public.records_user_date_active_idx;

-- CONCURRENTLY is deliberately not used: this file runs inside one transaction, and the
-- index is small enough (a partial index over live records) to build quickly.
CREATE INDEX IF NOT EXISTS records_user_date_nl_idx
  ON public.records (user_id, date_key DESC NULLS LAST, id DESC NULLS LAST)
  WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION public.record_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  -- One pass over the account. Species and site counts follow the page's own rules: the
  -- species is the taxon, or the common name where there is no taxon; a site is a location
  -- trimmed and compared without case. Undated records are counted in the total but are not
  -- given a year, because guessing one would put them in the wrong place on the chart.
  SELECT jsonb_build_object(
    'total', count(*),
    'species', count(DISTINCT coalesce(nullif(taxon, ''), common))
               FILTER (WHERE coalesce(nullif(taxon, ''), common) IS NOT NULL
                         AND coalesce(nullif(taxon, ''), common) <> ''),
    'sites', count(DISTINCT lower(btrim(location)))
             FILTER (WHERE btrim(coalesce(location, '')) <> ''),
    'thisMonth', count(*) FILTER (WHERE date_key >= date_trunc('month', now())::date
                                    AND date_key < (date_trunc('month', now()) + interval '1 month')::date),
    'years', coalesce(jsonb_agg(DISTINCT extract(year from date_key))
                        FILTER (WHERE date_key IS NOT NULL), '[]'::jsonb),
    'siteNames', coalesce(jsonb_agg(DISTINCT btrim(location))
                            FILTER (WHERE btrim(coalesce(location, '')) <> ''), '[]'::jsonb)
  )
  FROM public.records
  WHERE user_id = p_user_id AND deleted_at IS NULL;
$function$;

REVOKE ALL ON FUNCTION public.record_stats(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_stats(uuid) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214140000', 'paging_index_and_single_pass_stats')
ON CONFLICT (version) DO NOTHING;

COMMIT;
