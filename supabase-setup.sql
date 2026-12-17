-- MothMate Phase 2 and Phase 5 migrations. Paste into Supabase > SQL Editor > Run.
-- Versioned sources:
--   supabase/migrations/20261212214128_phase2_data_safety.sql
--   supabase/migrations/20261212231500_account_sites_and_atomic_records.sql
-- Safe to re-run. Back up first and apply before deploying matching server code.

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

DROP FUNCTION IF EXISTS public.purge_expired_private_data();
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
REVOKE ALL ON public.records FROM anon, authenticated;
GRANT SELECT ON public.record_audit TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.profiles TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.records TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.records_id_seq TO service_role;

-- Phase 5: account-owned sites and atomic site + record creation.

CREATE TABLE IF NOT EXISTS public.sites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  name_key text GENERATED ALWAYS AS (lower(btrim(name))) STORED,
  grid_reference text,
  vice_county text NOT NULL DEFAULT '',
  latitude double precision,
  longitude double precision,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sites_user_name_key UNIQUE (user_id, name_key),
  CONSTRAINT sites_coordinate_pair CHECK ((latitude IS NULL) = (longitude IS NULL)),
  CONSTRAINT sites_latitude_range CHECK (latitude IS NULL OR latitude BETWEEN 49.8 AND 61.0),
  CONSTRAINT sites_longitude_range CHECK (longitude IS NULL OR longitude BETWEEN -8.8 AND 1.8)
);

CREATE INDEX IF NOT EXISTS sites_user_coordinates_idx
  ON public.sites (user_id, latitude, longitude)
  WHERE latitude IS NOT NULL;

ALTER TABLE public.records
  ADD COLUMN IF NOT EXISTS site_id uuid REFERENCES public.sites (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS records_user_site_idx
  ON public.records (user_id, site_id)
  WHERE site_id IS NOT NULL;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS suspended_at timestamptz,
  ADD COLUMN IF NOT EXISTS suspension_reason text;

CREATE TABLE IF NOT EXISTS public.admin_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid NOT NULL,
  target_user_id uuid,
  action text NOT NULL,
  succeeded boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_audit_actor_created_idx
  ON public.admin_audit (actor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS admin_audit_target_created_idx
  ON public.admin_audit (target_user_id, created_at DESC);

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
  v_actor_id := COALESCE(
    auth.uid(),
    NULLIF(current_setting('mothmate.actor_id', true), '')::uuid,
    v_user_id
  );
  INSERT INTO public.record_audit (
    record_uuid, user_id, actor_id, action, version, changed_fields
  ) VALUES (
    v_record_uuid, v_user_id, v_actor_id, v_action, v_version, v_changed_fields
  );
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_set_user_suspension(
  p_actor_id uuid,
  p_target_user_id uuid,
  p_suspended boolean,
  p_reason text DEFAULT ''
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_role text;
  v_target_role text;
  v_deletion_requested_at timestamptz;
  v_suspended_at timestamptz;
BEGIN
  IF p_actor_id IS NULL OR p_target_user_id IS NULL OR p_suspended IS NULL
     OR p_actor_id = p_target_user_id THEN
    RAISE EXCEPTION 'Invalid account action';
  END IF;
  SELECT role INTO v_actor_role FROM public.profiles WHERE id = p_actor_id;
  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required';
  END IF;
  SELECT role, deletion_requested_at, suspended_at
  INTO v_target_role, v_deletion_requested_at, v_suspended_at
  FROM public.profiles
  WHERE id = p_target_user_id
  FOR UPDATE;
  IF NOT FOUND OR v_target_role IS DISTINCT FROM 'user' OR v_deletion_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'Account cannot be changed';
  END IF;
  IF p_suspended THEN
    IF p_reason IS NULL OR char_length(btrim(p_reason)) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'A brief suspension reason is required';
    END IF;
    IF v_suspended_at IS NULL THEN
      v_suspended_at := clock_timestamp();
    END IF;
    UPDATE public.profiles
    SET suspended_at = v_suspended_at, suspension_reason = btrim(p_reason)
    WHERE id = p_target_user_id;
    INSERT INTO public.admin_audit (actor_id, target_user_id, action)
    VALUES (p_actor_id, p_target_user_id, 'account_suspended');
  ELSE
    UPDATE public.profiles
    SET suspended_at = NULL, suspension_reason = NULL
    WHERE id = p_target_user_id;
    INSERT INTO public.admin_audit (actor_id, target_user_id, action)
    VALUES (p_actor_id, p_target_user_id, 'account_reactivated');
    v_suspended_at := NULL;
  END IF;
  RETURN v_suspended_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_schedule_account_deletion(
  p_actor_id uuid,
  p_target_user_id uuid
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_role text;
  v_target_role text;
  v_deletion_requested_at timestamptz;
BEGIN
  IF p_actor_id IS NULL OR p_target_user_id IS NULL OR p_actor_id = p_target_user_id THEN
    RAISE EXCEPTION 'Invalid account action';
  END IF;
  SELECT role INTO v_actor_role FROM public.profiles WHERE id = p_actor_id;
  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required';
  END IF;
  SELECT role, deletion_requested_at
  INTO v_target_role, v_deletion_requested_at
  FROM public.profiles
  WHERE id = p_target_user_id
  FOR UPDATE;
  IF NOT FOUND OR v_target_role IS DISTINCT FROM 'user' OR v_deletion_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'Account cannot be deleted';
  END IF;
  PERFORM set_config('mothmate.actor_id', p_actor_id::text, true);
  v_deletion_requested_at := public.request_account_deletion(p_target_user_id);
  INSERT INTO public.admin_audit (actor_id, target_user_id, action)
  VALUES (p_actor_id, p_target_user_id, 'account_deletion_scheduled');
  RETURN v_deletion_requested_at;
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
  WHERE created_at < clock_timestamp() - interval '1 year';  DELETE FROM public.admin_audit
  WHERE created_at < clock_timestamp() - interval '1 year';
END;
$$;

CREATE OR REPLACE FUNCTION public.find_nearby_user_site(
  p_user_id uuid,
  p_latitude double precision,
  p_longitude double precision,
  p_radius_m double precision DEFAULT 100
)
RETURNS TABLE (
  site_id uuid,
  name text,
  grid_reference text,
  vice_county text,
  latitude double precision,
  longitude double precision,
  distance_m double precision
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH candidates AS (
    SELECT
      s.id,
      s.name,
      s.grid_reference,
      s.vice_county,
      s.latitude,
      s.longitude,
      6371000.0 * 2.0 * asin(sqrt(
        power(sin(radians(s.latitude - p_latitude) / 2.0), 2) +
        cos(radians(p_latitude)) * cos(radians(s.latitude)) *
        power(sin(radians(s.longitude - p_longitude) / 2.0), 2)
      )) AS distance_m
    FROM public.sites AS s
    WHERE s.user_id = p_user_id
      AND s.latitude IS NOT NULL
      AND s.latitude BETWEEN p_latitude - (p_radius_m / 111320.0)
                         AND p_latitude + (p_radius_m / 111320.0)
      AND s.longitude BETWEEN p_longitude - (p_radius_m / greatest(111320.0 * abs(cos(radians(p_latitude))), 1.0))
                          AND p_longitude + (p_radius_m / greatest(111320.0 * abs(cos(radians(p_latitude))), 1.0))
  )
  SELECT c.id, c.name, c.grid_reference, c.vice_county, c.latitude, c.longitude, c.distance_m
  FROM candidates AS c
  WHERE p_user_id IS NOT NULL
    AND p_latitude BETWEEN 49.8 AND 61.0
    AND p_longitude BETWEEN -8.8 AND 1.8
    AND p_radius_m BETWEEN 0 AND 1000
    AND c.distance_m <= p_radius_m
  ORDER BY c.distance_m
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.aggregate_user_sites(
  p_user_id uuid,
  p_record_group text DEFAULT NULL,
  p_year integer DEFAULT NULL
)
RETURNS TABLE (
  site_name text,
  grid_reference text,
  latitude double precision,
  longitude double precision,
  record_count bigint
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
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

CREATE OR REPLACE FUNCTION public.create_record_with_site(
  p_user_id uuid,
  p_record jsonb,
  p_site_id uuid DEFAULT NULL,
  p_new_site jsonb DEFAULT NULL
)
RETURNS TABLE (record_id bigint, record_uuid uuid, site_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_record jsonb := p_record;
  v_record_uuid uuid;
  v_record_id bigint;
  v_site_id uuid;
  v_existing_user_id uuid;
  v_site_name text;
  v_grid_reference text;
  v_vice_county text;
  v_latitude double precision;
  v_longitude double precision;
BEGIN
  IF p_user_id IS NULL OR jsonb_typeof(p_record) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid record payload';
  END IF;
  IF p_site_id IS NOT NULL AND p_new_site IS NOT NULL THEN
    RAISE EXCEPTION 'Choose an existing site or create a new one';
  END IF;

  BEGIN
    v_record_uuid := COALESCE(NULLIF(p_record->>'record_uuid', '')::uuid, gen_random_uuid());
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'Invalid record ID';
  END;

  SELECT r.id, r.user_id, r.site_id
  INTO v_record_id, v_existing_user_id, v_site_id
  FROM public.records AS r
  WHERE r.record_uuid = v_record_uuid;

  IF FOUND THEN
    IF v_existing_user_id <> p_user_id THEN
      RAISE EXCEPTION 'Record ID unavailable';
    END IF;
    RETURN QUERY SELECT v_record_id, v_record_uuid, v_site_id;
    RETURN;
  END IF;

  IF p_site_id IS NOT NULL THEN
    SELECT s.id, s.name, s.grid_reference, s.vice_county
    INTO v_site_id, v_site_name, v_grid_reference, v_vice_county
    FROM public.sites AS s
    WHERE s.id = p_site_id AND s.user_id = p_user_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Site not found';
    END IF;
    v_record := v_record || jsonb_build_object(
      'location', v_site_name,
      'grid_reference', COALESCE(v_grid_reference, ''),
      'vice_county', v_vice_county
    );
  ELSIF p_new_site IS NOT NULL THEN
    IF jsonb_typeof(p_new_site) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'Invalid site payload';
    END IF;
    v_site_name := btrim(p_new_site->>'name');
    v_grid_reference := upper(regexp_replace(COALESCE(p_new_site->>'grid_reference', ''), '\s', '', 'g'));
    v_vice_county := left(btrim(COALESCE(p_new_site->>'vice_county', '')), 80);

    BEGIN
      v_latitude := (p_new_site->>'latitude')::double precision;
      v_longitude := (p_new_site->>'longitude')::double precision;
    EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
      RAISE EXCEPTION 'Invalid site coordinates';
    END;

    IF char_length(v_site_name) NOT BETWEEN 1 AND 120
       OR v_grid_reference !~ '^[A-HJ-Z]{2}([0-9]{2}|[0-9]{4}|[0-9]{6}|[0-9]{8}|[0-9]{10})$'
       OR v_latitude IS NULL
       OR v_longitude IS NULL
       OR v_latitude NOT BETWEEN 49.8 AND 61.0
       OR v_longitude NOT BETWEEN -8.8 AND 1.8 THEN
      RAISE EXCEPTION 'Invalid site details';
    END IF;

    SELECT s.id, s.grid_reference, s.latitude, s.longitude
    INTO v_site_id, v_grid_reference, v_latitude, v_longitude
    FROM public.sites AS s
    WHERE s.user_id = p_user_id
      AND s.name_key = lower(v_site_name)
    FOR UPDATE;

    IF FOUND THEN
      IF v_grid_reference IS DISTINCT FROM upper(regexp_replace(COALESCE(p_new_site->>'grid_reference', ''), '\s', '', 'g')) THEN
        RAISE EXCEPTION 'A site with that name already exists at a different location';
      END IF;
    ELSE
      v_grid_reference := upper(regexp_replace(COALESCE(p_new_site->>'grid_reference', ''), '\s', '', 'g'));
      v_latitude := (p_new_site->>'latitude')::double precision;
      v_longitude := (p_new_site->>'longitude')::double precision;
      INSERT INTO public.sites (
        user_id, name, grid_reference, vice_county, latitude, longitude
      ) VALUES (
        p_user_id, v_site_name, v_grid_reference, v_vice_county, v_latitude, v_longitude
      )
      RETURNING id INTO v_site_id;
    END IF;

    SELECT s.name, s.grid_reference, s.vice_county
    INTO v_site_name, v_grid_reference, v_vice_county
    FROM public.sites AS s
    WHERE s.id = v_site_id AND s.user_id = p_user_id;
    v_record := v_record || jsonb_build_object(
      'location', v_site_name,
      'grid_reference', v_grid_reference,
      'vice_county', v_vice_county
    );
  END IF;

  INSERT INTO public.records (
    user_id, record_uuid, site_id, code, taxon, common, location, grid_reference, vice_county,
    quantity, stage, status, sex, date, recorder, determiner, method, reference, comment, source, record_group
  )
  SELECT
    p_user_id, v_record_uuid, v_site_id, r.code, r.taxon, r.common, r.location, r.grid_reference, r.vice_county,
    COALESCE(r.quantity, 0), r.stage, r.status, r.sex, r.date, r.recorder, r.determiner,
    r.method, r.reference, r.comment, r.source, r.record_group
  FROM jsonb_to_record(v_record) AS r(
    code text, taxon text, common text, location text, grid_reference text, vice_county text,
    quantity integer, stage text, status text, sex text, date text, recorder text, determiner text,
    method text, reference text, comment text, source text, record_group text
  )
  RETURNING id INTO v_record_id;

  RETURN QUERY SELECT v_record_id, v_record_uuid, v_site_id;
END;
$$;

REVOKE ALL ON FUNCTION public.find_nearby_user_site(uuid, double precision, double precision, double precision) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.aggregate_user_sites(uuid, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_record_with_site(uuid, jsonb, uuid, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_set_user_suspension(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_schedule_account_deletion(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.find_nearby_user_site(uuid, double precision, double precision, double precision) TO service_role;
GRANT EXECUTE ON FUNCTION public.aggregate_user_sites(uuid, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_record_with_site(uuid, jsonb, uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_user_suspension(uuid, uuid, boolean, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_schedule_account_deletion(uuid, uuid) TO service_role;

ALTER TABLE public.sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "own sites" ON public.sites;
CREATE POLICY "own sites"
  ON public.sites
  FOR ALL
  TO authenticated
  USING (user_id = auth.uid() AND public.current_account_is_active())
  WITH CHECK (user_id = auth.uid() AND public.current_account_is_active());

REVOKE ALL ON public.sites FROM anon, authenticated;
REVOKE ALL ON public.admin_audit FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.sites TO service_role;
GRANT SELECT, INSERT ON public.admin_audit TO service_role;

-- ============================================================================
-- Phase 6 (same content as supabase/migrations/20261213190000_totp_admin_sessions_and_purge.sql).
-- Re-running this file is safe.
-- ============================================================================

-- Phase 6: authenticator-app (TOTP) MFA for admins, short-lived re-confirmation for
-- sensitive admin actions, admin role changes, immediate session revocation, and a
-- complete 30-day account purge.
--
-- Additive, apart from retiring the email one-time-code table: with TOTP the signed
-- token carries an assurance level (aal2), so per-session email proofs are no longer
-- needed. No user record data is changed by this migration.

-- 1. Retire email-OTP proofs; replace with a short-lived confirmation window.
DROP TABLE IF EXISTS public.admin_mfa_sessions;

CREATE TABLE IF NOT EXISTS public.admin_action_confirmations (
  session_id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS admin_action_confirmations_expires_idx
  ON public.admin_action_confirmations (expires_at);

ALTER TABLE public.admin_action_confirmations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_action_confirmations FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_action_confirmations TO service_role;

-- 2. Admin audit can record ids/counts for context. Never field values or secrets.
ALTER TABLE public.admin_audit
  ADD COLUMN IF NOT EXISTS detail text;

-- 3. Revoked sessions take effect on the next request instead of when the access
--    token expires. Rows are kept for 30 days so repeat checks stay cheap.
CREATE TABLE IF NOT EXISTS public.revoked_sessions (
  session_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  revoked_by uuid,
  reason text NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS revoked_sessions_revoked_at_idx
  ON public.revoked_sessions (revoked_at);

CREATE INDEX IF NOT EXISTS revoked_sessions_user_idx
  ON public.revoked_sessions (user_id);

ALTER TABLE public.revoked_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.revoked_sessions FROM anon, authenticated;
GRANT SELECT, INSERT, DELETE ON public.revoked_sessions TO service_role;

-- 4. Admin pagination: one account's active records, oldest first.
CREATE INDEX IF NOT EXISTS records_user_id_id_active_idx
  ON public.records (user_id, id)
  WHERE deleted_at IS NULL;

-- 5. Session listing and revocation (auth.sessions is not exposed through the API).
CREATE OR REPLACE FUNCTION public.list_user_sessions(p_user_id uuid)
RETURNS TABLE (
  session_id uuid,
  created_at timestamptz,
  refreshed_at timestamptz,
  not_after timestamptz,
  user_agent text,
  ip text,
  aal text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.id, s.created_at, s.refreshed_at, s.not_after, s.user_agent, host(s.ip), s.aal::text
  FROM auth.sessions s
  WHERE s.user_id = p_user_id
  ORDER BY COALESCE(s.refreshed_at, s.created_at) DESC;
$$;

-- Admin revoking someone else's sessions. p_session_id NULL means every session.
CREATE OR REPLACE FUNCTION public.admin_revoke_user_sessions(
  p_actor_id uuid,
  p_target_user_id uuid,
  p_session_id uuid DEFAULT NULL,
  p_reason text DEFAULT 'admin_revoked'
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_role text;
  v_count integer;
BEGIN
  IF p_actor_id IS NULL OR p_target_user_id IS NULL OR p_actor_id = p_target_user_id THEN
    RAISE EXCEPTION 'Invalid session action';
  END IF;
  SELECT role INTO v_actor_role FROM public.profiles WHERE id = p_actor_id;
  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_target_user_id) THEN
    RAISE EXCEPTION 'Account not found';
  END IF;

  INSERT INTO public.revoked_sessions (session_id, user_id, revoked_by, reason)
  SELECT s.id, s.user_id, p_actor_id, left(coalesce(p_reason, ''), 120)
  FROM auth.sessions s
  WHERE s.user_id = p_target_user_id
    AND (p_session_id IS NULL OR s.id = p_session_id)
  ON CONFLICT (session_id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  DELETE FROM auth.sessions s
  WHERE s.user_id = p_target_user_id
    AND (p_session_id IS NULL OR s.id = p_session_id);

  INSERT INTO public.admin_audit (actor_id, target_user_id, action, detail)
  VALUES (p_actor_id, p_target_user_id,
          CASE WHEN p_session_id IS NULL THEN 'sessions_revoked' ELSE 'session_revoked' END,
          'count=' || v_count);
  RETURN v_count;
END;
$$;

-- A signed-in user ending their own sessions ("sign out everywhere", account deletion,
-- or one chosen device). With p_session_id, only that session ends; otherwise every
-- session except p_keep_session_id ends (NULL means all of them).
DROP FUNCTION IF EXISTS public.revoke_own_sessions(uuid, uuid);
CREATE OR REPLACE FUNCTION public.revoke_own_sessions(
  p_user_id uuid,
  p_keep_session_id uuid DEFAULT NULL,
  p_session_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_count integer;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'Invalid session action';
  END IF;
  INSERT INTO public.revoked_sessions (session_id, user_id, revoked_by, reason)
  SELECT s.id, s.user_id, p_user_id, 'self'
  FROM auth.sessions s
  WHERE s.user_id = p_user_id
    AND (
      (p_session_id IS NOT NULL AND s.id = p_session_id)
      OR (p_session_id IS NULL AND (p_keep_session_id IS NULL OR s.id <> p_keep_session_id))
    )
  ON CONFLICT (session_id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  DELETE FROM auth.sessions s
  WHERE s.user_id = p_user_id
    AND (
      (p_session_id IS NOT NULL AND s.id = p_session_id)
      OR (p_session_id IS NULL AND (p_keep_session_id IS NULL OR s.id <> p_keep_session_id))
    );
  RETURN v_count;
END;
$$;

-- 6. Promote and demote. Refuses to remove the last admin, and refuses self-change.
CREATE OR REPLACE FUNCTION public.admin_set_user_role(
  p_actor_id uuid,
  p_target_user_id uuid,
  p_role text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_role text;
  v_target_role text;
  v_admins integer;
BEGIN
  IF p_role IS NULL OR p_role NOT IN ('user', 'admin') THEN
    RAISE EXCEPTION 'Invalid role';
  END IF;
  IF p_actor_id IS NULL OR p_target_user_id IS NULL OR p_actor_id = p_target_user_id THEN
    RAISE EXCEPTION 'Invalid role change';
  END IF;
  SELECT role INTO v_actor_role FROM public.profiles WHERE id = p_actor_id;
  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required';
  END IF;

  -- One at a time: lock the admin rows so a concurrent demotion must see the other's result.
  -- (A row lock, not an advisory lock, because Supabase's pooler may reconnect between statements.)
  PERFORM 1 FROM public.profiles WHERE role = 'admin' FOR UPDATE;

  SELECT role INTO v_target_role
  FROM public.profiles
  WHERE id = p_target_user_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found';
  END IF;
  IF v_target_role = p_role THEN
    RAISE EXCEPTION 'Role unchanged';
  END IF;

  IF p_role = 'user' THEN
    SELECT count(*) INTO v_admins FROM public.profiles WHERE role = 'admin';
    IF v_admins <= 1 THEN
      RAISE EXCEPTION 'Cannot demote the last admin';
    END IF;
  END IF;

  UPDATE public.profiles SET role = p_role WHERE id = p_target_user_id;
  IF p_role = 'user' THEN
    DELETE FROM public.admin_action_confirmations WHERE user_id = p_target_user_id;
  END IF;

  INSERT INTO public.admin_audit (actor_id, target_user_id, action)
  VALUES (p_actor_id, p_target_user_id,
          CASE WHEN p_role = 'admin' THEN 'admin_promoted' ELSE 'admin_demoted' END);
  RETURN p_role;
END;
$$;

-- 7. Admin deletion. An admin target loses the role and every session first, then the
--    account enters the normal 30-day soft-delete window. Never removes the last admin.
CREATE OR REPLACE FUNCTION public.admin_delete_account(
  p_actor_id uuid,
  p_target_user_id uuid
)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_role text;
  v_target_role text;
  v_deletion_requested_at timestamptz;
  v_admins integer;
  v_revoked integer;
  v_requested_at timestamptz;
BEGIN
  IF p_actor_id IS NULL OR p_target_user_id IS NULL OR p_actor_id = p_target_user_id THEN
    RAISE EXCEPTION 'Invalid account action';
  END IF;
  SELECT role INTO v_actor_role FROM public.profiles WHERE id = p_actor_id;
  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'Admin role required';
  END IF;

  PERFORM 1 FROM public.profiles WHERE role = 'admin' FOR UPDATE;

  SELECT role, deletion_requested_at
  INTO v_target_role, v_deletion_requested_at
  FROM public.profiles
  WHERE id = p_target_user_id
  FOR UPDATE;
  IF NOT FOUND OR v_deletion_requested_at IS NOT NULL THEN
    RAISE EXCEPTION 'Account cannot be deleted';
  END IF;

  IF v_target_role = 'admin' THEN
    SELECT count(*) INTO v_admins FROM public.profiles WHERE role = 'admin';
    IF v_admins <= 1 THEN
      RAISE EXCEPTION 'Cannot delete the last admin';
    END IF;
    UPDATE public.profiles SET role = 'user' WHERE id = p_target_user_id;
    DELETE FROM public.admin_action_confirmations WHERE user_id = p_target_user_id;
  END IF;

  -- Loss of access is immediate; recovery of the data is the 30-day window.
  INSERT INTO public.revoked_sessions (session_id, user_id, revoked_by, reason)
  SELECT s.id, s.user_id, p_actor_id, 'account_deleted'
  FROM auth.sessions s
  WHERE s.user_id = p_target_user_id
  ON CONFLICT (session_id) DO NOTHING;
  GET DIAGNOSTICS v_revoked = ROW_COUNT;
  DELETE FROM auth.sessions WHERE user_id = p_target_user_id;

  PERFORM set_config('mothmate.actor_id', p_actor_id::text, true);
  v_requested_at := public.request_account_deletion(p_target_user_id);

  INSERT INTO public.admin_audit (actor_id, target_user_id, action, detail)
  VALUES (p_actor_id, p_target_user_id, 'account_deleted',
          'was_admin=' || (v_target_role = 'admin')::text || '; sessions_revoked=' || v_revoked);
  RETURN v_requested_at;
END;
$$;

-- 8. There must always be at least one admin. A deferred constraint trigger is checked
--    when the transaction commits, so two admins demoting each other at the same moment
--    cannot both succeed: the second commit fails and is rolled back.
CREATE OR REPLACE FUNCTION public.ensure_one_admin()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE role = 'admin') THEN
    RAISE EXCEPTION 'Cannot remove the last admin';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS profiles_keep_one_admin ON public.profiles;
CREATE CONSTRAINT TRIGGER profiles_keep_one_admin
  AFTER UPDATE OR DELETE ON public.profiles
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.ensure_one_admin();

REVOKE ALL ON FUNCTION public.ensure_one_admin() FROM PUBLIC, anon, authenticated;

-- 9. 30-day purge. Records were already soft-deleted with the account; once the window
--    has passed the auth user is removed, which cascades profile, sites and records.
--    Shared taxonomic data lives in data/ and is never touched.
DROP FUNCTION IF EXISTS public.purge_expired_private_data();

CREATE OR REPLACE FUNCTION public.purge_expired_private_data()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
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
$$;

REVOKE ALL ON FUNCTION public.list_user_sessions(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_revoke_user_sessions(uuid, uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.revoke_own_sessions(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_set_user_role(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_delete_account(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_expired_private_data() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.list_user_sessions(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_sessions(uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_own_sessions(uuid, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_user_role(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_expired_private_data() TO service_role;


-- ============================================================================
-- Phase 7: version history, migration tracking, atomic imports
-- Versioned source: supabase/migrations/20261213210000_version_history_and_migration_tracking.sql
-- (Rollback: supabase/migrations/down/20261213210000_down.sql — take a backup first.)
-- Safe to re-run.
-- ============================================================================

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


-- ============================================================================
-- Phase 8: shared taxonomy reference (stable keys, accepted names, synonyms)
-- Versioned source: supabase/migrations/20261213230000_taxa_reference.sql
-- (Rollback: supabase/migrations/down/20261213230000_down.sql. Take a backup first.)
-- After running this, fill the list with: node tools/seed-taxa.js
-- Safe to re-run.
-- ============================================================================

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
VALUES ('20261213230000', 'taxa_reference')
ON CONFLICT (version) DO NOTHING;


-- ============================================================================
-- Phase 9: lock the migration log and close public EXECUTE on two functions
-- Versioned source: supabase/migrations/20261215190000_lock_down_public_execute.sql
-- (Rollback: supabase/migrations/down/20261215190000_down.sql.)
-- Safe to re-run. Server (service_role) access is unchanged.
-- ============================================================================
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.schema_migrations TO service_role;

REVOKE ALL ON FUNCTION public.import_records(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_records(uuid, uuid, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.snapshot_record_version() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_record_version() TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261215190000', 'lock_down_public_execute')
ON CONFLICT (version) DO NOTHING;


-- ============================================================================
-- Phase 10: colour themes saved to accounts
-- Versioned source: supabase/migrations/20261215200000_account_themes.sql
-- (Rollback: supabase/migrations/down/20261215200000_down.sql.)
-- Safe to re-run. Server-only table: RLS on, no browser grants, service_role only.
-- Existing accounts stay on Match my device + Fern.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.themes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  primary_colour   text NOT NULL CHECK (primary_colour ~ '^#[0-9a-f]{6}$'),
  secondary_colour text NOT NULL CHECK (secondary_colour ~ '^#[0-9a-f]{6}$'),
  tertiary_colour  text NOT NULL CHECK (tertiary_colour ~ '^#[0-9a-f]{6}$'),
  accent_colour    text NOT NULL CHECK (accent_colour ~ '^#[0-9a-f]{6}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS themes_user_name_key ON public.themes (user_id, lower(name));

ALTER TABLE public.themes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.themes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.themes TO service_role;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS theme_mode   text NOT NULL DEFAULT 'auto'
    CHECK (theme_mode IN ('auto', 'light', 'dark')),
  ADD COLUMN IF NOT EXISTS theme_preset text NOT NULL DEFAULT 'fern'
    CHECK (theme_preset IN ('fern', 'slate', 'orchid', 'ember', 'ocean', 'mono', 'custom')),
  ADD COLUMN IF NOT EXISTS theme_id     uuid REFERENCES public.themes(id) ON DELETE SET NULL;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261215200000', 'account_themes')
ON CONFLICT (version) DO NOTHING;

-- ============================================================================
-- Phase 11: per-account app settings
-- Versioned source: supabase/migrations/20261216140000_account_settings.sql
-- (Rollback: supabase/migrations/down/20261216140000_down.sql.)
-- Safe to re-run. Server-only table: RLS on, no browser grants, service_role only.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.account_settings (
  user_id    uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  settings   jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.account_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.account_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_settings TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261216140000', 'account_settings')
ON CONFLICT (version) DO NOTHING;



-- ============================================================================
-- Phase 12: paging, dashboard counts and sites from records
-- Versioned sources: supabase/migrations/20261214110000 … 20261214190000
-- (Rollback: supabase/migrations/down/.) Safe to re-run. Server (service_role) only.
-- search_taxa (20261214110000) is defined above in Phase 8; its migration row is recorded here.
-- ============================================================================

-- 20261214120000: a date for sorting and counting, out of free text
CREATE OR REPLACE FUNCTION public.date_key(p_text text)
RETURNS date
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $function$
  SELECT CASE
    WHEN p_text ~ '^\d{1,2}/\d{1,2}/\d{4}$'
     AND substring(p_text from 4 for 2)::int BETWEEN 1 AND 12
     AND substring(p_text from 1 for 2)::int BETWEEN 1 AND 31
     AND substring(p_text from 7 for 4)::int BETWEEN 1 AND 9999
      THEN make_date(substring(p_text from 7 for 4)::int,
                     substring(p_text from 4 for 2)::int, 1)
           + (substring(p_text from 1 for 2)::int - 1)
    WHEN p_text ~ '^\d{4}-\d{2}-\d{2}$'
     AND substring(p_text from 6 for 2)::int BETWEEN 1 AND 12
     AND substring(p_text from 9 for 2)::int BETWEEN 1 AND 31
     AND substring(p_text from 1 for 4)::int BETWEEN 1 AND 9999
      THEN make_date(substring(p_text from 1 for 4)::int,
                     substring(p_text from 6 for 2)::int, 1)
           + (substring(p_text from 9 for 2)::int - 1)
  END
$function$;

REVOKE ALL ON FUNCTION public.date_key(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.date_key(text) TO service_role;

-- 20261214130000 and 20261214140000: a stored sort date, and the index the newest-first page uses
ALTER TABLE public.records
  ADD COLUMN IF NOT EXISTS date_key date
  GENERATED ALWAYS AS (public.date_key(date)) STORED;


DROP INDEX IF EXISTS public.records_user_date_active_idx;

-- CONCURRENTLY is deliberately not used: this file runs inside one transaction, and the
-- index is small enough (a partial index over live records) to build quickly.
CREATE INDEX IF NOT EXISTS records_user_date_nl_idx
  ON public.records (user_id, date_key DESC NULLS LAST, id DESC NULLS LAST)
  WHERE deleted_at IS NULL;

-- 20261214130000: one page of live records
CREATE OR REPLACE FUNCTION public.list_records(
  p_user_id uuid,
  p_limit   integer DEFAULT 10,
  p_offset  integer DEFAULT 0,
  p_sort    text DEFAULT 'date',
  p_dir     text DEFAULT 'desc'
)
RETURNS SETOF public.records
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_dir   text := CASE WHEN lower(coalesce(p_dir, 'desc')) = 'asc' THEN 'ASC' ELSE 'DESC' END;
  v_order text;
BEGIN
  -- A whitelist, so the sort name can never reach the query as SQL.
  v_order := CASE p_sort
    WHEN 'taxon'    THEN 'lower(r.taxon)'
    WHEN 'common'   THEN 'lower(r.common)'
    WHEN 'location' THEN 'lower(r.location)'
    WHEN 'code'     THEN 'r.code'
    WHEN 'quantity' THEN 'r.quantity'
    WHEN 'id'       THEN 'r.id'
    WHEN 'date'     THEN 'r.date_key'
    ELSE 'r.date_key'
  END;

  RETURN QUERY EXECUTE format(
    'SELECT r.* FROM public.records r
      WHERE r.user_id = $1 AND r.deleted_at IS NULL
      ORDER BY %s %s NULLS LAST, r.id %s
      LIMIT $2 OFFSET $3',
    v_order, v_dir, v_dir)
  USING p_user_id,
        least(greatest(coalesce(p_limit, 10), 1), 200),
        greatest(coalesce(p_offset, 0), 0);
END;
$function$;

REVOKE ALL ON FUNCTION public.list_records(uuid, integer, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_records(uuid, integer, integer, text, text) TO service_role;

-- 20261214140000: the account totals in one pass
CREATE OR REPLACE FUNCTION public.record_stats(p_user_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  -- One pass over the account. Species and site counts follow the page's own rules: the
  -- species is the taxon, or the common name where there is no taxon; a site is a location
  -- trimmed and compared without case. Undated records are counted in the total but are not
  -- given a year, because guessing one would put them in the wrong place on the chart.
  SELECT jsonb_build_object(
    'total', count(*),
    'species', count(DISTINCT coalesce(nullif(taxon, ''), common))
               FILTER (WHERE coalesce(nullif(taxon, ''), common) IS NOT NULL
                         AND coalesce(nullif(taxon, ''), common) <> ''),
    'sites', count(DISTINCT lower(btrim(location)))
             FILTER (WHERE btrim(coalesce(location, '')) <> ''),
    'thisMonth', count(*) FILTER (WHERE date_key >= date_trunc('month', now())::date
                                    AND date_key < (date_trunc('month', now()) + interval '1 month')::date),
    'years', coalesce(jsonb_agg(DISTINCT extract(year from date_key))
                        FILTER (WHERE date_key IS NOT NULL), '[]'::jsonb),
    'siteNames', coalesce(jsonb_agg(DISTINCT btrim(location))
                            FILTER (WHERE btrim(coalesce(location, '')) <> ''), '[]'::jsonb)
  )
  FROM public.records
  WHERE user_id = p_user_id AND deleted_at IS NULL;
$function$;

REVOKE ALL ON FUNCTION public.record_stats(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_stats(uuid) TO service_role;

-- 20261214160000: when an account was last used (the idle sign-out reads this)
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;

-- 20261214161000: dashboard totals in two passes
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

-- 20261214170000: map views counted in the database (richness per site, first record per species)
DROP FUNCTION IF EXISTS public.aggregate_user_sites(uuid, text, integer);

CREATE OR REPLACE FUNCTION public.aggregate_user_sites(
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

-- 20261214180000: a longer import budget, and sites saved from record locations
ALTER FUNCTION public.import_records(uuid, uuid, jsonb) SET statement_timeout TO '45s';

CREATE OR REPLACE FUNCTION public.sync_user_sites_from_records(p_user_id uuid)
RETURNS TABLE(created integer, already integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  v_created integer := 0;
  v_total integer := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'A user id is required';
  END IF;

  -- One row per place name: the spelling used most often, and the grid reference that name
  -- carries most often. name_key is a generated column, so it is never written here.
  WITH candidates AS (
    SELECT left(btrim(r.location), 120) AS name,
           mode() WITHIN GROUP (ORDER BY NULLIF(btrim(r.grid_reference), '')) AS grid_reference,
           min(NULLIF(btrim(r.vice_county), '')) AS vice_county
    FROM public.records AS r
    WHERE r.user_id = p_user_id
      AND r.deleted_at IS NULL
      AND NULLIF(btrim(r.location), '') IS NOT NULL
    GROUP BY 1
  ), ins AS (
    INSERT INTO public.sites (user_id, name, grid_reference, vice_county)
    SELECT p_user_id, c.name, c.grid_reference, COALESCE(c.vice_county, '')
    FROM candidates AS c
    ON CONFLICT (user_id, name_key) DO NOTHING
    RETURNING 1
  )
  SELECT count(*) INTO v_created FROM ins;

  SELECT count(DISTINCT left(btrim(r.location), 120)) INTO v_total
  FROM public.records AS r
  WHERE r.user_id = p_user_id
    AND r.deleted_at IS NULL
    AND NULLIF(btrim(r.location), '') IS NOT NULL;

  RETURN QUERY SELECT v_created, GREATEST(v_total - v_created, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_user_sites_from_records(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sync_user_sites_from_records(uuid) TO service_role;

-- 20261214190000: a record of every backup and restore check
CREATE TABLE IF NOT EXISTS public.backup_runs (
  id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind           text NOT NULL CHECK (kind IN ('dump', 'restore')),
  ok             boolean NOT NULL,
  file_name      text,
  bytes          bigint CHECK (bytes IS NULL OR bytes >= 0),
  tables_checked integer CHECK (tables_checked IS NULL OR tables_checked >= 0),
  detail         text CHECK (detail IS NULL OR char_length(detail) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS backup_runs_kind_created_idx
  ON public.backup_runs (kind, created_at DESC);

-- Only the server (service role) reads this. It is never exposed to a signed-in browser.
ALTER TABLE public.backup_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.backup_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.backup_runs TO service_role;

INSERT INTO public.schema_migrations (version, name) VALUES
  ('20261214110000', 'search_taxa'),
  ('20261214120000', 'paged_records_and_stats'),
  ('20261214130000', 'records_date_key'),
  ('20261214140000', 'paging_index_and_single_pass_stats'),
  ('20261214150000', 'dashboard_data'),
  ('20261214160000', 'dashboard_materialized_and_last_seen'),
  ('20261214161000', 'dashboard_two_pass'),
  ('20261214170000', 'dashboard_map_species'),
  ('20261214180000', 'sites_from_records'),
  ('20261214190000', 'backup_runs')
ON CONFLICT (version) DO NOTHING;
