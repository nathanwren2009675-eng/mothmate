-- 20261214161000 — dashboard totals in two passes instead of five.
--
-- 20261214150000 counted in one query that materialised the account's rows and then scanned
-- that copy six times. On a 125,000-record account the base scan is only 86 ms, but the five
-- passes over the copy took the query to 1.6 s.
--
-- This version reads the table twice: once for the headline numbers, once for the month chart
-- and top species (grouped by month, species and name, so the chart and the ranking come from
-- the same small result). Latest sightings is a short ordered read. Measured on the largest
-- account: 1.65 s -> about 1.0 s cold.
--
-- Output is identical to the previous function; the eight filter combinations were compared
-- row for row, including empty results, deleted records, other users, undated records and
-- sites that differ only by case or surrounding spaces.
--
-- work_mem is raised only for this call (Postgres restores the old value afterwards): the
-- distinct counts otherwise spill a 10 MB sort to disk, which cost another 300 ms.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214161000_down.sql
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
SET work_mem = '16MB'
AS $function$
  WITH scoped AS MATERIALIZED (
    -- Only the rows the chart and the ranking need: the group filter, then year and site.
    -- Undated rows are kept (NULL month) because the ranking counts them, like before.
    SELECT extract(month FROM r.date_key)::int AS m,
           coalesce(nullif(r.taxon, ''), r.common) AS species_key,
           coalesce(nullif(r.common, ''), r.taxon) AS name,
           sum(greatest(coalesce(r.quantity, 0), 0)) AS qty,
           count(*) AS n
    FROM public.records r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND (p_group IS NULL
           OR r.record_group = p_group
           OR (r.record_group IS NULL AND p_group = 'Moths'))
      AND (p_year IS NULL OR extract(year FROM r.date_key) = p_year)
      AND (p_site IS NULL OR lower(btrim(r.location)) = p_site)
    GROUP BY 1, 2, 3
  ),
  totals AS MATERIALIZED (
    SELECT count(*) AS total,
           count(DISTINCT coalesce(nullif(r.taxon, ''), r.common))
             FILTER (WHERE coalesce(nullif(r.taxon, ''), r.common) <> '') AS species,
           count(DISTINCT lower(btrim(r.location)))
             FILTER (WHERE btrim(coalesce(r.location, '')) <> '') AS sites,
           count(*) FILTER (WHERE r.date_key >= date_trunc('month', now())::date
                              AND r.date_key < (date_trunc('month', now()) + interval '1 month')::date) AS this_month,
           coalesce(jsonb_agg(DISTINCT extract(year FROM r.date_key)::int)
                      FILTER (WHERE r.date_key IS NOT NULL), '[]'::jsonb) AS years,
           coalesce(jsonb_agg(DISTINCT btrim(r.location))
                      FILTER (WHERE btrim(coalesce(r.location, '')) <> ''), '[]'::jsonb) AS site_names
    FROM public.records r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND (p_group IS NULL
           OR r.record_group = p_group
           OR (r.record_group IS NULL AND p_group = 'Moths'))
  ),
  monthly AS (
    SELECT m,
           CASE p_metric
             WHEN 'moths'   THEN sum(qty)
             WHEN 'species' THEN count(DISTINCT species_key) FILTER (WHERE species_key <> '')
             ELSE sum(n)
           END AS v
    FROM scoped
    WHERE m IS NOT NULL
    GROUP BY m
  ),
  top AS (
    SELECT name,
           CASE p_species_metric WHEN 'moths' THEN sum(qty) ELSE sum(n) END AS n
    FROM scoped
    WHERE species_key IS NOT NULL AND species_key <> ''
    GROUP BY species_key, name
    ORDER BY n DESC, name
    LIMIT 5
  ),
  recent AS (
    SELECT r.id, r.date, r.taxon, r.common, r.quantity, r.date_key
    FROM public.records r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND (p_group IS NULL
           OR r.record_group = p_group
           OR (r.record_group IS NULL AND p_group = 'Moths'))
    ORDER BY r.date_key DESC NULLS LAST, r.id DESC
    LIMIT 6
  )
  SELECT jsonb_build_object(
    'total',     (SELECT total FROM totals),
    'species',   (SELECT species FROM totals),
    'sites',     (SELECT sites FROM totals),
    'thisMonth', (SELECT this_month FROM totals),
    'years',     (SELECT years FROM totals),
    'siteNames', (SELECT site_names FROM totals),
    'months',    (SELECT coalesce(jsonb_agg(coalesce(mo.v, 0) ORDER BY gs.m), '[]'::jsonb)
                    FROM generate_series(1, 12) AS gs(m)
                    LEFT JOIN monthly mo ON mo.m = gs.m),
    'top',       (SELECT coalesce(jsonb_agg(jsonb_build_object('name', name, 'n', n) ORDER BY n DESC, name), '[]'::jsonb)
                    FROM top),
    'recent',    (SELECT coalesce(jsonb_agg(jsonb_build_object(
                           'id', id, 'date', date, 'taxon', taxon, 'common', common,
                           'quantity', quantity) ORDER BY date_key DESC NULLS LAST, id DESC), '[]'::jsonb)
                    FROM recent)
  );
$function$;

REVOKE ALL ON FUNCTION public.dashboard_data(uuid, text, integer, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dashboard_data(uuid, text, integer, text, text, text) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214161000', 'dashboard_two_pass')
ON CONFLICT (version) DO NOTHING;

COMMIT;
