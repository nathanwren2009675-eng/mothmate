-- 20261213210000 — record version history, migration tracking, duplicate index removal.
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback: supabase/migrations/down/20261213210000_down.sql
-- Everything here is transactional: a failure leaves the database unchanged.
BEGIN;

-- 1. A record of which migrations have been applied, so a fresh database and
--    production can be compared. Backfilled with the three already-applied files.
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  version     text PRIMARY KEY,
  name        text NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.schema_migrations (version, name) VALUES
  ('20261212214128', 'phase2_data_safety'),
  ('20261212231500', 'account_sites_and_atomic_records'),
  ('20261213190000', 'totp_admin_sessions_and_purge')
ON CONFLICT (version) DO NOTHING;

-- 2. Previous values of every record, so an edit or soft delete can be undone by
--    its owner. Values live here, not in the audit log (which stores field names only).
--    Rows are owned by one account and readable by that account alone.
CREATE TABLE IF NOT EXISTS public.record_versions (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_uuid  uuid NOT NULL,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  version      integer NOT NULL,          -- the record version this snapshot is the "before" of
  action       text NOT NULL CHECK (action IN ('updated', 'deleted', 'restored')),
  actor_id     uuid,                      -- account that made the change
  snapshot     jsonb NOT NULL,            -- all previous column values for the record
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS record_versions_owner_idx
  ON public.record_versions (user_id, record_uuid, created_at DESC);
CREATE INDEX IF NOT EXISTS record_versions_created_idx
  ON public.record_versions (created_at);

ALTER TABLE public.record_versions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "own record versions" ON public.record_versions;
CREATE POLICY "own record versions" ON public.record_versions
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

REVOKE ALL ON public.record_versions FROM anon;
GRANT SELECT ON public.record_versions TO authenticated;
-- No INSERT/UPDATE/DELETE policy or grant: snapshots are written only by the trigger.

-- 3. Snapshot the old row whenever a record changes. Permanent deletion (the 30-day
--    purge, or account deletion) intentionally leaves no copy behind.
CREATE OR REPLACE FUNCTION public.snapshot_record_version()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_action text;
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RETURN NULL;
  END IF;

  -- Ignore no-op updates (including the version bump itself).
  IF (to_jsonb(OLD) - ARRAY['version']::text[]) = (to_jsonb(NEW) - ARRAY['version']::text[]) THEN
    RETURN NULL;
  END IF;

  v_action := CASE
    WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'deleted'
    WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'restored'
    ELSE 'updated'
  END;

  INSERT INTO public.record_versions (record_uuid, user_id, version, action, actor_id, snapshot)
  VALUES (
    OLD.record_uuid,
    OLD.user_id,
    OLD.version,
    v_action,
    NULLIF(current_setting('mothmate.actor_id', true), '')::uuid,
    to_jsonb(OLD) - 'id'
  );
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS records_snapshot_version ON public.records;
CREATE TRIGGER records_snapshot_version
  AFTER UPDATE ON public.records
  FOR EACH ROW EXECUTE FUNCTION public.snapshot_record_version();

-- 4. Purge now also removes version history: gone with the record it belongs to,
--    and older than one year even for live records.
CREATE OR REPLACE FUNCTION public.purge_expired_private_data()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_user_id uuid;
  v_purged integer := 0;
BEGIN
  DELETE FROM public.records
  WHERE deleted_at < clock_timestamp() - interval '30 days'
    AND user_id IN (
      SELECT id FROM public.profiles
      WHERE deletion_requested_at IS NULL
         OR deletion_requested_at >= clock_timestamp() - interval '30 days'
    );

  -- Version history of records that no longer exist, and history older than a year.
  DELETE FROM public.record_versions v
  WHERE NOT EXISTS (SELECT 1 FROM public.records r WHERE r.record_uuid = v.record_uuid);
  DELETE FROM public.record_versions
  WHERE created_at < clock_timestamp() - interval '1 year';

  DELETE FROM public.admin_action_confirmations
  WHERE expires_at <= clock_timestamp();

  DELETE FROM public.revoked_sessions
  WHERE revoked_at < clock_timestamp() - interval '30 days';

  DELETE FROM public.record_audit
  WHERE created_at < clock_timestamp() - interval '1 year';

  DELETE FROM public.admin_audit
  WHERE created_at < clock_timestamp() - interval '1 year';

  FOR v_user_id IN
    SELECT id FROM public.profiles
    WHERE deletion_requested_at IS NOT NULL
      AND deletion_requested_at < clock_timestamp() - interval '30 days'
  LOOP
    DELETE FROM auth.users WHERE id = v_user_id;
    v_purged := v_purged + 1;
  END LOOP;

  RETURN v_purged;
END;
$function$;

-- 5. One atomic insert for a whole import request. The browser sends a file in
--    chunks, but each request either lands completely or not at all: no half-import
--    from a crash or a validation error. Repeating a request is safe because
--    record_uuid is unique (ON CONFLICT DO NOTHING).
CREATE OR REPLACE FUNCTION public.import_records(p_user_id uuid, p_actor_id uuid, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_saved integer;
BEGIN
  IF p_user_id IS NULL OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid import payload';
  END IF;

  PERFORM set_config('mothmate.actor_id', COALESCE(p_actor_id, p_user_id)::text, true);

  WITH inserted AS (
    INSERT INTO public.records (
      user_id, record_uuid, code, taxon, common, location, grid_reference, vice_county,
      quantity, stage, date, recorder, determiner, method, comment, source, sex, status,
      reference, record_group, site_id
    )
    SELECT
      p_user_id, r.record_uuid, r.code, r.taxon, r.common, r.location, r.grid_reference, r.vice_county,
      r.quantity, r.stage, r.date, r.recorder, r.determiner, r.method, r.comment, r.source, r.sex, r.status,
      r.reference, r.record_group, r.site_id
    FROM jsonb_to_recordset(p_rows) AS r(
      record_uuid uuid, code text, taxon text, common text, location text, grid_reference text,
      vice_county text, quantity integer, stage text, date text, recorder text, determiner text,
      method text, comment text, source text, sex text, status text, reference text,
      record_group text, site_id uuid
    )
    ON CONFLICT (record_uuid) DO NOTHING
    RETURNING 1
  )
  SELECT count(*)::int INTO v_saved FROM inserted;

  RETURN v_saved;
END;
$function$;

REVOKE ALL ON FUNCTION public.import_records(uuid, uuid, jsonb) FROM anon, authenticated;

-- 6. profiles_username_lower_idx duplicates the unique constraint's index; every
--    write maintained both. Keep the unique one.
DROP INDEX IF EXISTS public.profiles_username_lower_idx;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261213210000', 'version_history_and_migration_tracking')
ON CONFLICT (version) DO NOTHING;

COMMIT;
