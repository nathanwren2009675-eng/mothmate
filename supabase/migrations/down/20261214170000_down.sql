-- Rollback for 20261214170000_dashboard_map_species.sql.
-- Restores aggregate_user_sites exactly as it was and removes the new first-record function.
-- No table data is touched either way.
BEGIN;

DROP FUNCTION IF EXISTS public.first_record_sites(uuid, text, integer, text);

DROP FUNCTION IF EXISTS public.aggregate_user_sites(uuid, text, integer, text);

CREATE FUNCTION public.aggregate_user_sites(p_user_id uuid, p_record_group text DEFAULT NULL::text, p_year integer DEFAULT NULL::integer) RETURNS TABLE(site_name text, grid_reference text, latitude double precision, longitude double precision, record_count bigint)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT
    COALESCE(NULLIF(btrim(r.location), ''), 'Unnamed site') AS site_name,
    r.grid_reference,
    max(s.latitude) AS latitude,
    max(s.longitude) AS longitude,
    count(*) AS record_count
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
    AND NULLIF(btrim(r.grid_reference), '') IS NOT NULL
  GROUP BY COALESCE(NULLIF(btrim(r.location), ''), 'Unnamed site'), r.grid_reference
  ORDER BY site_name, r.grid_reference;
$$;

REVOKE ALL ON FUNCTION public.aggregate_user_sites(uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aggregate_user_sites(uuid, text, integer) TO service_role;

COMMIT;
