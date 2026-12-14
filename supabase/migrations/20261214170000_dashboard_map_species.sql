-- Two map views for the dashboard, both counted in the database so no record list is ever sent.
--
--   1. aggregate_user_sites gains a species count per site (how many different species were
--      recorded there) and an optional site filter, so a site can be shaded by richness.
--   2. first_record_sites returns, for each distinct recorded species name, the earliest record
--      and the place it was made. Names are grouped exactly as they were recorded (lower-cased
--      and trimmed, never fuzzy-matched), so a synonym stays a separate pin rather than being
--      silently merged. Nothing in the records table is read as changed.
--
-- Both are owner-scoped: the caller passes p_user_id, and the server always passes the id from
-- the signed-in session, never one supplied by the browser.
--
-- No table data changes. Rollback: supabase/migrations/down/20261214170000_down.sql

BEGIN;

DROP FUNCTION IF EXISTS public.aggregate_user_sites(uuid, text, integer);

CREATE FUNCTION public.aggregate_user_sites(
  p_user_id      uuid,
  p_record_group text DEFAULT NULL,
  p_year         integer DEFAULT NULL,
  p_site         text DEFAULT NULL
) RETURNS TABLE(site_name text, grid_reference text, latitude double precision,
                longitude double precision, record_count bigint, species_count bigint)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    SET work_mem TO '16MB'
    AS $$
  -- Group the records first, then look up coordinates for the few hundred sites that come out.
  -- Joining to sites across all records first made this about four times slower (1.1 s -> 0.3 s
  -- on an account with 125,000 records), because the name-or-link join ran once per record.
  WITH grouped AS (
    SELECT COALESCE(NULLIF(btrim(r.location), ''), 'Unnamed site') AS site_name,
           r.grid_reference,
           count(*) AS record_count,
           count(DISTINCT lower(btrim(r.taxon))) FILTER (WHERE NULLIF(btrim(r.taxon), '') IS NOT NULL) AS species_count,
           -- A record linked to a saved site prefers that site's coordinates.
           (array_agg(r.site_id) FILTER (WHERE r.site_id IS NOT NULL))[1] AS site_id
    FROM public.records AS r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND (p_record_group IS NULL OR COALESCE(r.record_group, 'Moths') = p_record_group)
      AND (p_year IS NULL OR substring(r.date FROM '[0-9]{4}')::integer = p_year)
      AND (p_site IS NULL OR lower(btrim(r.location)) = p_site)
      AND NULLIF(btrim(r.grid_reference), '') IS NOT NULL
    GROUP BY 1, 2
  )
  SELECT g.site_name,
         g.grid_reference,
         s.latitude,
         s.longitude,
         g.record_count,
         g.species_count
  FROM grouped AS g
  LEFT JOIN LATERAL (
    SELECT st.latitude, st.longitude
    FROM public.sites AS st
    WHERE st.user_id = p_user_id
      AND (
        (
          st.id = g.site_id
          AND COALESCE(st.grid_reference, '') = COALESCE(g.grid_reference, '')
        )
        OR (
          g.site_id IS NULL
          AND st.name_key = lower(btrim(g.site_name))
          AND COALESCE(st.grid_reference, '') = COALESCE(g.grid_reference, '')
        )
      )
    LIMIT 1
  ) AS s ON true
  ORDER BY g.site_name, g.grid_reference;
$$;

REVOKE ALL ON FUNCTION public.aggregate_user_sites(uuid, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aggregate_user_sites(uuid, text, integer, text) TO service_role;

-- One row per distinct recorded species name: the earliest record, and where it was made.
CREATE OR REPLACE FUNCTION public.first_record_sites(
  p_user_id      uuid,
  p_record_group text DEFAULT NULL,
  p_year         integer DEFAULT NULL,
  p_site         text DEFAULT NULL
) RETURNS TABLE(taxon text, common text, first_date date, site_name text,
                grid_reference text, latitude double precision, longitude double precision)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    SET work_mem TO '16MB'
    AS $$
  WITH mine AS (
    SELECT r.id, r.taxon, r.common, r.date_key, r.location, r.grid_reference,
           s.latitude, s.longitude
    FROM public.records AS r
    LEFT JOIN public.sites AS s
      ON s.user_id = r.user_id
     AND (
       (
         s.id = r.site_id
         AND COALESCE(s.grid_reference, '') = COALESCE(r.grid_reference, '')
       )
       OR (
         r.site_id IS NULL
         AND s.name_key = lower(btrim(COALESCE(r.location, '')))
         AND COALESCE(s.grid_reference, '') = COALESCE(r.grid_reference, '')
       )
     )
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND (p_record_group IS NULL OR COALESCE(r.record_group, 'Moths') = p_record_group)
      AND (p_year IS NULL OR substring(r.date FROM '[0-9]{4}')::integer = p_year)
      AND (p_site IS NULL OR lower(btrim(r.location)) = p_site)
      AND NULLIF(btrim(r.taxon), '') IS NOT NULL
  )
  SELECT DISTINCT ON (lower(btrim(taxon)))
         btrim(taxon) AS taxon,
         common,
         date_key AS first_date,
         COALESCE(NULLIF(btrim(location), ''), 'Unnamed site') AS site_name,
         grid_reference,
         latitude,
         longitude
  FROM mine
  -- A dated record wins over an undated one, so the pin is never placed by a missing date.
  ORDER BY lower(btrim(taxon)), date_key ASC NULLS LAST, id ASC;
$$;

REVOKE ALL ON FUNCTION public.first_record_sites(uuid, text, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.first_record_sites(uuid, text, integer, text) TO service_role;

COMMIT;
