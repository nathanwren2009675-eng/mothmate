-- Rollback for 20261214140000_paging_index_and_stats_pass.sql.
-- Restores the index name from 20261214130000 and the six-subquery stats function.
-- Behaviour is unchanged either way; both are correct, only slower.
BEGIN;

DROP INDEX IF EXISTS public.records_user_date_nl_idx;
CREATE INDEX IF NOT EXISTS records_user_date_active_idx
  ON public.records (user_id, date_key DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE OR REPLACE FUNCTION public.record_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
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

DELETE FROM public.schema_migrations WHERE version = '20261214140000';

COMMIT;
