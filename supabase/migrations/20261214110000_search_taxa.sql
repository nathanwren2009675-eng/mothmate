-- 20261214110000 — search the shared taxon reference from the app.
--
-- The autocomplete used to scan a CSV loaded at start-up, so a refreshed reference list
-- only took effect after a redeploy. This function does the same lookup against the
-- `taxa` / `taxon_names` tables instead: exact name beats prefix, prefix beats "contains",
-- and an exact Bradley & Fletcher code also counts as exact. It only reads.
--
-- Ranking matches the previous in-memory behaviour; `matched_name`/`matched_kind` say which
-- synonym or English name caused the hit, so the client can show it.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214110000_down.sql
BEGIN;

CREATE OR REPLACE FUNCTION public.search_taxa(p_query text, p_limit integer DEFAULT 20)
RETURNS TABLE (
  taxon_id        bigint,
  taxon_key       text,
  scientific_name text,
  vernacular      text,
  code            text,
  matched_name    text,
  matched_kind    text,
  score           integer
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  WITH q AS (SELECT lower(btrim(p_query)) AS lq),
  hits AS (
    -- Every name a species answers to. left()/position() rather than LIKE so that % and _
    -- typed by a user stay ordinary characters.
    SELECT n.taxon_id,
           CASE WHEN n.name_lower = q.lq THEN 0
                WHEN left(n.name_lower, length(q.lq)) = q.lq THEN 1
                WHEN position(q.lq in n.name_lower) > 0 THEN 2
                ELSE 9 END AS score,
           n.name,
           n.kind
    FROM public.taxon_names n, q
    WHERE length(q.lq) >= 2
    UNION ALL
    -- An exact checklist number is as good as an exact name.
    SELECT t.id, 0, t.code, 'code'
    FROM public.taxa t, q
    WHERE length(q.lq) >= 2 AND t.code IS NOT NULL AND lower(t.code) = q.lq
  ),
  best AS (
    -- One scoring pass. The window finds each species' best score, so a species that matches
    -- both exactly and loosely is reported once, under the better score.
    SELECT h.taxon_id, h.score, h.name, h.kind,
           min(h.score) OVER (PARTITION BY h.taxon_id) AS best
    FROM hits h
    WHERE h.score < 9
  ),
  picked AS (
    SELECT DISTINCT ON (b.taxon_id) b.taxon_id, b.best AS score, b.name, b.kind
    FROM best b
    WHERE b.score = b.best
    ORDER BY b.taxon_id,
             (b.kind = 'synonym') DESC,       -- say "you typed a synonym" when that is the hit
             (b.kind = 'vernacular') DESC,
             b.name
  )
  SELECT t.id, t.taxon_key, t.scientific_name, t.vernacular, t.code,
         CASE WHEN p.kind IN ('synonym', 'vernacular') AND lower(p.name) <> lower(t.scientific_name)
              THEN p.name END AS matched_name,
         CASE WHEN p.kind IN ('synonym', 'vernacular') AND lower(p.name) <> lower(t.scientific_name)
              THEN p.kind END AS matched_kind,
         p.score
  FROM picked p
  JOIN public.taxa t ON t.id = p.taxon_id
  ORDER BY p.score, t.scientific_name
  LIMIT greatest(1, least(coalesce(p_limit, 20), 50));
$function$;

REVOKE ALL ON FUNCTION public.search_taxa(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.search_taxa(text, integer) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261214110000', 'search_taxa')
ON CONFLICT (version) DO NOTHING;

COMMIT;
