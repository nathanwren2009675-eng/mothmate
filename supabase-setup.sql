-- MothMate Phase 2 migration. Paste into Supabase > SQL Editor > Run.
-- Versioned source: supabase/migrations/20261212214128_phase2_data_safety.sql.
-- Safe to re-run. Apply the database migration before deploying the matching server code.

ALTER TABLE public.records
  ADD COLUMN IF NOT EXISTS status text,
  ADD COLUMN IF NOT EXISTS reference text,
  ADD COLUMN IF NOT EXISTS record_group text;

CREATE INDEX IF NOT EXISTS records_user_id_idx
  ON public.records (user_id);

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS deletion_requested_at timestamptz;

ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS profiles_role_check;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_role_check CHECK (role IN ('user', 'admin'));

ALTER TABLE public.records
  ADD COLUMN IF NOT EXISTS record_uuid uuid,
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

UPDATE public.records
SET record_uuid = gen_random_uuid()
WHERE record_uuid IS NULL;

ALTER TABLE public.records
  ALTER COLUMN record_uuid SET DEFAULT gen_random_uuid(),
  ALTER COLUMN record_uuid SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS records_record_uuid_uidx
  ON public.records (record_uuid);

CREATE INDEX IF NOT EXISTS records_deleted_at_idx
  ON public.records (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- Keep audit metadata after Auth-user deletion; the retention RPC removes it after one year.
CREATE TABLE IF NOT EXISTS public.record_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  record_uuid uuid NOT NULL,
  user_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('created', 'updated', 'deleted', 'restored', 'purged')),
  version integer NOT NULL,
  changed_fields text[] NOT NULL DEFAULT ARRAY[]::text[],
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS record_audit_user_record_created_idx
  ON public.record_audit (user_id, record_uuid, created_at DESC);

CREATE TABLE IF NOT EXISTS public.admin_mfa_sessions (
  session_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  verified_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS admin_mfa_sessions_expires_at_idx
  ON public.admin_mfa_sessions (expires_at);

CREATE OR REPLACE FUNCTION public.current_account_is_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND deletion_requested_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION public.current_account_is_active() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_account_is_active() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bump_record_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF (to_jsonb(NEW) - ARRAY['version']::text[])
     IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['version']::text[]) THEN
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.audit_record_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_record_uuid uuid;
  v_actor_id uuid;
  v_action text;
  v_version integer;
  v_changed_fields text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_user_id := NEW.user_id;
    v_record_uuid := NEW.record_uuid;
    v_action := 'created';
    v_version := NEW.version;
  ELSIF TG_OP = 'UPDATE' THEN
    v_user_id := NEW.user_id;
    v_record_uuid := NEW.record_uuid;
    v_version := NEW.version;

    SELECT COALESCE(array_agg(n.key ORDER BY n.key), ARRAY[]::text[])
    INTO v_changed_fields
    FROM jsonb_each(to_jsonb(NEW) - ARRAY['id', 'record_uuid', 'user_id', 'version', 'created_at']::text[]) AS n
    JOIN jsonb_each(to_jsonb(OLD) - ARRAY['id', 'record_uuid', 'user_id', 'version', 'created_at']::text[]) AS o
      USING (key)
    WHERE n.value IS DISTINCT FROM o.value;

    IF cardinality(v_changed_fields) = 0 THEN
      RETURN NULL;
    END IF;

    v_action := CASE
      WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN 'deleted'
      WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN 'restored'
      ELSE 'updated'
    END;
  ELSE
    IF pg_trigger_depth() > 1 THEN
      RETURN NULL;
    END IF;
    v_user_id := OLD.user_id;
    v_record_uuid := OLD.record_uuid;
    v_action := 'purged';
    v_version := OLD.version;
  END IF;

  IF v_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  v_actor_id := COALESCE(auth.uid(), v_user_id);

  INSERT INTO public.record_audit (
    record_uuid, user_id, actor_id, action, version, changed_fields
  ) VALUES (
    v_record_uuid, v_user_id, v_actor_id, v_action, v_version, v_changed_fields
  );

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.bump_record_version() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.audit_record_change() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS records_bump_version ON public.records;
CREATE TRIGGER records_bump_version
BEFORE UPDATE ON public.records
FOR EACH ROW EXECUTE FUNCTION public.bump_record_version();

DROP TRIGGER IF EXISTS records_audit_change ON public.records;
CREATE TRIGGER records_audit_change
AFTER INSERT OR UPDATE OR DELETE ON public.records
FOR EACH ROW EXECUTE FUNCTION public.audit_record_change();

CREATE OR REPLACE FUNCTION public.request_account_deletion(p_user_id uuid)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_requested_at timestamptz;
BEGIN
  SELECT deletion_requested_at
  INTO v_requested_at
  FROM public.profiles
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account profile not found';
  END IF;

  IF v_requested_at IS NULL THEN
    v_requested_at := clock_timestamp();
    UPDATE public.profiles
    SET deletion_requested_at = v_requested_at
    WHERE id = p_user_id;

    UPDATE public.records
    SET deleted_at = v_requested_at
    WHERE user_id = p_user_id
      AND deleted_at IS NULL;
  END IF;

  RETURN v_requested_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_account_deletion(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_requested_at timestamptz;
BEGIN
  SELECT deletion_requested_at
  INTO v_requested_at
  FROM public.profiles
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_requested_at IS NULL THEN
    RAISE EXCEPTION 'No pending account deletion';
  END IF;

  IF v_requested_at <= clock_timestamp() - interval '30 days' THEN
    RAISE EXCEPTION 'The account recovery period has expired';
  END IF;

  UPDATE public.records
  SET deleted_at = NULL
  WHERE user_id = p_user_id
    AND deleted_at >= v_requested_at;

  UPDATE public.profiles
  SET deletion_requested_at = NULL
  WHERE id = p_user_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.purge_expired_private_data()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  DELETE FROM public.records
  WHERE deleted_at < clock_timestamp() - interval '30 days';

  DELETE FROM public.record_audit
  WHERE created_at < clock_timestamp() - interval '1 year';

  DELETE FROM public.admin_mfa_sessions
  WHERE expires_at <= clock_timestamp();
END;
$$;

REVOKE ALL ON FUNCTION public.request_account_deletion(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.cancel_account_deletion(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_expired_private_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_account_deletion(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.cancel_account_deletion(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_expired_private_data() TO service_role;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.record_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_mfa_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow all access" ON public.records;
DROP POLICY IF EXISTS "own records" ON public.records;
CREATE POLICY "own records"
  ON public.records
  FOR ALL
  TO authenticated
  USING (
    user_id = auth.uid()
    AND deleted_at IS NULL
    AND public.current_account_is_active()
  )
  WITH CHECK (
    user_id = auth.uid()
    AND deleted_at IS NULL
    AND public.current_account_is_active()
  );

REVOKE ALL ON public.profiles FROM anon, authenticated;
REVOKE ALL ON public.record_audit FROM anon, authenticated;
REVOKE ALL ON public.admin_mfa_sessions FROM anon, authenticated;
REVOKE ALL ON public.records FROM anon, authenticated;
GRANT SELECT ON public.record_audit TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.profiles TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.records TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_mfa_sessions TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.records_id_seq TO service_role;

