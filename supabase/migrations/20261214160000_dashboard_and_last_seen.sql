-- 20261214160000 — faster dashboard totals, and a record of when an account was last used.
--
-- 1. dashboard_data() rescanned the account six times because the planner inlined the
--    common table expression into every reference (2.0 s on a 125,000-record account).
--    Materialising it once and counting in a single pass brings that to about 1 s, and the
--    group filter is written so an index can be used rather than an expression per row.
--
-- 2. profiles.last_seen_at records the last time an account made a request. The server uses
--    it to end a session that has been idle too long, so a signed-in browser does not stay
--    signed in indefinitely. It holds a timestamp only, nothing about what was done.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214160000_down.sql
BEGIN;

-- An index built while testing this was not used by the planner and only slows writes.
DROP INDEX IF EXISTS public.records_dash_idx;

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;

CREATE OR REPLACE FUNCTION public.dashboard_data(
  p_user_id        uuid,
  p_group          text DEFAULT NULL,
  p_year           integer DEFAULT NULL,
  p_site           text DEFAULT NULL,
  p_metric         text DEFAULT 'records',
  p_species_metric text DEFAULT 'records'
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH mine AS MATERIALIZED (
    SELECT r.id, r.taxon, r.common, r.location, r.quantity, r.date, r.date_key,
           extract(year from r.date_key)::int  AS y,
           extract(month from r.date_key)::int AS m,
           coalesce(nullif(r.taxon, ''), r.common) AS species_key
    FROM public.records r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      -- Written this way (rather than coalesce(...) = p_group) so the planner can use an
      -- index on record_group when one exists.
      AND (p_group IS NULL
           OR r.record_group = p_group
           OR (r.record_group IS NULL AND p_group = 'Moths'))
  ),
  scalars AS (
    SELECT count(*) AS total,
           count(DISTINCT species_key) FILTER (WHERE species_key IS NOT NULL AND species_key <> '') AS species,
           count(DISTINCT lower(btrim(location))) FILTER (WHERE btrim(coalesce(location, '')) <> '') AS sites,
           count(*) FILTER (WHERE y = extract(year from now())::int
                              AND m = extract(month from now())::int) AS this_month,
           coalesce(jsonb_agg(DISTINCT y) FILTER (WHERE y IS NOT NULL), '[]'::jsonb) AS years,
           coalesce(jsonb_agg(DISTINCT btrim(location))
                      FILTER (WHERE btrim(coalesce(location, '')) <> ''), '[]'::jsonb) AS site_names
    FROM mine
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
    SELECT species_key AS key,
           coalesce(nullif(common, ''), taxon) AS name,
           CASE p_species_metric
             WHEN 'moths' THEN sum(greatest(coalesce(quantity, 0), 0))
             ELSE count(*)
           END AS n
    FROM scoped
    WHERE species_key IS NOT NULL AND species_key <> ''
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
    'total',     (SELECT total FROM scalars),
    'species',   (SELECT species FROM scalars),
    'sites',     (SELECT sites FROM scalars),
    'thisMonth', (SELECT this_month FROM scalars),
    'years',     (SELECT years FROM scalars),
    'siteNames', (SELECT site_names FROM scalars),
    'months',    (SELECT coalesce(jsonb_agg(coalesce(mo.v, 0) ORDER BY gs.m), '[]'::jsonb)
                    FROM generate_series(1, 12) AS gs(m)
                    LEFT JOIN monthly mo ON mo.m = gs.m),
    'top',       (SELECT coalesce(jsonb_agg(jsonb_build_object('name', name, 'n', n) ORDER BY n DESC, name), '[]'::jsonb)
                    FROM top),
    'recent',    (SELECT coalesce(jsonb_agg(jsonb_build_object(
                           'id', id, 'date', date, 'taxon', taxon, 'common', common,
                           'quantity', quantity) ORDER BY rn), '[]'::jsonb)
                    FROM recent)
  );
$function$;

REVOKE ALL ON FUNCTION public.dashboard_data(uuid, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_data(uuid, text, integer, text, text, text) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214160000', 'dashboard_materialized_and_last_seen')
ON CONFLICT (version) DO NOTHING;

COMMIT;
