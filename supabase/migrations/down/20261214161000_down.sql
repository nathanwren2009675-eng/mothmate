-- Rollback for 20261214161000_dashboard_two_pass.sql.
-- Restores the previous dashboard_data exactly (correct, about 1.6 s cold instead of 1.0 s).
BEGIN;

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

DELETE FROM public.schema_migrations WHERE version = '20261214161000';

COMMIT;
