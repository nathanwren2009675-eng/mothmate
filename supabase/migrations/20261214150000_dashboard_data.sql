-- 20261214150000 — everything the dashboard shows, counted in one query.
--
-- The dashboard used to wait for every record to reach the browser and then count them
-- there. On a 125,000-record account that meant nothing appeared for several seconds. These
-- numbers come from the database instead, so the dashboard can paint before the record list
-- is loaded at all.
--
-- The rules match the page exactly:
--   * the group filter is applied to everything;
--   * the year and site filters apply to the month chart and the top species, not to the
--     "latest sightings" strip, which is always the newest few;
--   * "moths" sums quantity (a blank or zero quantity adds nothing), "records" counts rows,
--     "species" counts distinct names;
--   * undated records count in the totals but are left out of the chart rather than guessed.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214150000_down.sql
BEGIN;

CREATE OR REPLACE FUNCTION public.dashboard_data(
  p_user_id        uuid,
  p_group          text DEFAULT NULL,
  p_year           integer DEFAULT NULL,     -- NULL means all years
  p_site           text DEFAULT NULL,        -- lower-case location, NULL means all sites
  p_metric         text DEFAULT 'records',   -- records | moths | species
  p_species_metric text DEFAULT 'records'    -- records | moths
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH mine AS (
    SELECT r.id, r.taxon, r.common, r.location, r.quantity, r.date, r.date_key,
           extract(year from r.date_key)::int  AS y,
           extract(month from r.date_key)::int AS m,
           coalesce(nullif(r.taxon, ''), r.common) AS species_key
    FROM public.records r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND (p_group IS NULL OR coalesce(r.record_group, 'Moths') = p_group)
  ),
  scoped AS (
    SELECT * FROM mine
    WHERE (p_year IS NULL OR y = p_year)
      AND (p_site IS NULL OR lower(btrim(location)) = p_site)
  ),
  monthly AS (
    SELECT m,
           CASE p_metric
             WHEN 'moths'   THEN sum(greatest(coalesce(quantity, 0), 0))
             WHEN 'species' THEN count(DISTINCT species_key) FILTER (WHERE species_key <> '')
             ELSE count(*)
           END AS v
    FROM scoped
    WHERE m IS NOT NULL
    GROUP BY m
  ),
  top AS (
    SELECT coalesce(nullif(taxon, ''), common) AS key,
           coalesce(nullif(common, ''), taxon) AS name,
           CASE p_species_metric
             WHEN 'moths' THEN sum(greatest(coalesce(quantity, 0), 0))
             ELSE count(*)
           END AS n
    FROM scoped
    WHERE coalesce(nullif(taxon, ''), common) IS NOT NULL
      AND coalesce(nullif(taxon, ''), common) <> ''
    GROUP BY 1, 2
    ORDER BY n DESC, 2
    LIMIT 5
  ),
  recent AS (
    SELECT id, date, taxon, common, quantity,
           row_number() OVER (ORDER BY date_key DESC NULLS LAST, id DESC) AS rn
    FROM mine
    ORDER BY rn
    LIMIT 6
  )
  SELECT jsonb_build_object(
    'total',      (SELECT count(*) FROM mine),
    'species',    (SELECT count(DISTINCT species_key) FROM mine WHERE species_key <> ''),
    'sites',      (SELECT count(DISTINCT lower(btrim(location))) FROM mine WHERE btrim(coalesce(location, '')) <> ''),
    'thisMonth',  (SELECT count(*) FROM mine
                    WHERE y = extract(year from now())::int AND m = extract(month from now())::int),
    'years',      (SELECT coalesce(jsonb_agg(y ORDER BY y DESC), '[]'::jsonb)
                     FROM (SELECT DISTINCT y FROM mine WHERE y IS NOT NULL) ys),
    'siteNames',  (SELECT coalesce(jsonb_agg(n ORDER BY lower(n)), '[]'::jsonb)
                     FROM (SELECT DISTINCT btrim(location) AS n FROM mine
                            WHERE btrim(coalesce(location, '')) <> '') s),
    'months',     (SELECT coalesce(jsonb_agg(coalesce(mo.v, 0) ORDER BY gs.m), '[]'::jsonb)
                     FROM generate_series(1, 12) AS gs(m)
                     LEFT JOIN monthly mo ON mo.m = gs.m),
    'top',        (SELECT coalesce(jsonb_agg(jsonb_build_object('name', name, 'n', n) ORDER BY n DESC, name), '[]'::jsonb)
                     FROM top),
    'recent',     (SELECT coalesce(jsonb_agg(jsonb_build_object(
                            'id', id, 'date', date, 'taxon', taxon, 'common', common,
                            'quantity', quantity) ORDER BY rn), '[]'::jsonb)
                     FROM recent)
  );
$function$;

REVOKE ALL ON FUNCTION public.dashboard_data(uuid, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_data(uuid, text, integer, text, text, text) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214150000', 'dashboard_data')
ON CONFLICT (version) DO NOTHING;

COMMIT;
