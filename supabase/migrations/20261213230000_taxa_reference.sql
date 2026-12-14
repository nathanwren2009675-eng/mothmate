-- 20261213230000 — shared taxonomy reference: stable keys, accepted names, synonyms,
-- provenance, and a link from each record to the species it was identified as.
--
-- Nothing here rewrites a record. `records.taxon`, `common` and `code` stay exactly as the
-- recorder entered them. The link sits in its own table, so attaching it never touches the
-- records row and never fires the version or audit triggers.
--
-- Amended after the first apply: the link started as `records.taxon_id`. That column was
-- dropped because updating it bumped every record's `version`, wrote a version snapshot and
-- an audit row for data the recorder never changed. The DROP below cleans up wherever the
-- first version was applied; on a fresh database it is a no-op.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261213230000_down.sql
BEGIN;

-- 1. The shared reference list. One row per accepted species. `taxon_key` is the stable
--    UKSI / NBN identifier, so a rename does not change the identity of the species.
CREATE TABLE IF NOT EXISTS public.taxa (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  taxon_key       text NOT NULL UNIQUE,
  scientific_name text NOT NULL,
  vernacular      text,
  code            text,                       -- Bradley & Fletcher checklist number, moths only
  rank            text NOT NULL DEFAULT 'Species',
  group_name      text NOT NULL DEFAULT 'Moths',
  authority       text,
  source          text NOT NULL,
  source_version  text,
  source_url      text,
  license         text,
  attribution     text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- 2. Every name a species can be looked up by: the accepted scientific name, the English
--    name, and any synonyms. Exact-match index plus a taxon index keeps both the
--    autocomplete and the re-link queries cheap.
CREATE TABLE IF NOT EXISTS public.taxon_names (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  taxon_id   bigint NOT NULL REFERENCES public.taxa(id) ON DELETE CASCADE,
  name       text NOT NULL,
  name_lower text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('scientific', 'vernacular', 'synonym')),
  UNIQUE (taxon_id, name_lower, kind)
);
CREATE INDEX IF NOT EXISTS taxon_names_lower_idx ON public.taxon_names (name_lower);
CREATE INDEX IF NOT EXISTS taxon_names_taxon_idx ON public.taxon_names (taxon_id);

-- 3. The link. One row per record at most, and only where the identification matched a
--    reference name exactly. Unmatched or free-text identifications simply have no row.
--    `matched_name` and `matched_kind` record why the link was made, so a wrong match can
--    be traced without guessing.
CREATE TABLE IF NOT EXISTS public.record_taxa (
  record_id    bigint PRIMARY KEY REFERENCES public.records(id) ON DELETE CASCADE,
  taxon_id     bigint NOT NULL REFERENCES public.taxa(id) ON DELETE CASCADE,
  matched_name text NOT NULL,
  matched_kind text NOT NULL CHECK (matched_kind IN ('scientific', 'vernacular', 'synonym')),
  linked_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS record_taxa_taxon_idx ON public.record_taxa (taxon_id);

-- 4. Remove the first-version column, if this database ever had it.
DROP INDEX IF EXISTS public.records_user_taxon_idx;
ALTER TABLE public.records DROP COLUMN IF EXISTS taxon_id;

-- 5. A single place that links records to the reference list, called after a manual save
--    and after an import. Exact matches only; the original identification is never changed.
--    A null user means every user (used by the seed job), which is safe because only
--    service_role may call this. A record uuid re-links just that record and replaces any
--    previous link, so an edited identification cannot leave a stale one behind.
CREATE OR REPLACE FUNCTION public.link_record_taxa(p_user_id uuid, p_record_uuid uuid DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_linked integer;
BEGIN
  IF p_record_uuid IS NOT NULL THEN
    DELETE FROM public.record_taxa rt
    USING public.records r
    WHERE rt.record_id = r.id
      AND r.record_uuid = p_record_uuid
      AND (p_user_id IS NULL OR r.user_id = p_user_id);
  END IF;

  WITH ranked AS (
    SELECT DISTINCT ON (name_lower) name_lower, taxon_id, name, kind
    FROM public.taxon_names
    ORDER BY name_lower,
             CASE kind WHEN 'scientific' THEN 0 WHEN 'synonym' THEN 1 ELSE 2 END,
             id
  )
  INSERT INTO public.record_taxa (record_id, taxon_id, matched_name, matched_kind)
  SELECT r.id, k.taxon_id, k.name, k.kind
  FROM public.records r
  JOIN ranked k ON k.name_lower = lower(btrim(r.taxon))
  WHERE (p_user_id IS NULL OR r.user_id = p_user_id)
    AND (p_record_uuid IS NULL OR r.record_uuid = p_record_uuid)
  ON CONFLICT (record_id) DO UPDATE
    SET taxon_id     = EXCLUDED.taxon_id,
        matched_name = EXCLUDED.matched_name,
        matched_kind = EXCLUDED.matched_kind,
        linked_at    = now()
    WHERE public.record_taxa.taxon_id IS DISTINCT FROM EXCLUDED.taxon_id;

  GET DIAGNOSTICS v_linked = ROW_COUNT;
  RETURN v_linked;
END;
$function$;

REVOKE ALL ON FUNCTION public.link_record_taxa(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_record_taxa(uuid, uuid) TO service_role;

-- 6. Link whatever is already there. With an empty name table this does nothing; the seed
--    job calls the same function once the list is loaded.
SELECT public.link_record_taxa(NULL);

-- 7. Reference data is shared and read-only for ordinary accounts. The link table is not
--    exposed to them at all: it is read through records, which already filter by owner.
ALTER TABLE public.taxa ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.taxon_names ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.record_taxa ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS taxa_read ON public.taxa;
CREATE POLICY taxa_read ON public.taxa FOR SELECT TO authenticated USING (true);
DROP POLICY IF EXISTS taxon_names_read ON public.taxon_names;
CREATE POLICY taxon_names_read ON public.taxon_names FOR SELECT TO authenticated USING (true);

REVOKE ALL ON public.taxa, public.taxon_names, public.record_taxa FROM anon, authenticated;
GRANT SELECT ON public.taxa, public.taxon_names TO authenticated;
GRANT ALL ON public.taxa, public.taxon_names, public.record_taxa TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.taxa_id_seq, public.taxon_names_id_seq TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261213230000', 'taxa_reference')
ON CONFLICT (version) DO NOTHING;

COMMIT;
