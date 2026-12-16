--
-- PostgreSQL database dump
--

\restrict EM1bHZWToKWnBcV3O92Mf9ilMbNMAVcAhMj1FYsMg3K7Uqm3AMxyyqtv4YsSi4t

-- Dumped from database version 17.11
-- Dumped by pg_dump version 17.12 (Debian 17.12-1.pgdg12+1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public;


--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS 'standard public schema';


--
-- Name: admin_delete_account(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.admin_delete_account(p_actor_id uuid, p_target_user_id uuid) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: admin_revoke_user_sessions(uuid, uuid, uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.admin_revoke_user_sessions(p_actor_id uuid, p_target_user_id uuid, p_session_id uuid DEFAULT NULL::uuid, p_reason text DEFAULT 'admin_revoked'::text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: admin_schedule_account_deletion(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.admin_schedule_account_deletion(p_actor_id uuid, p_target_user_id uuid) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: admin_set_user_role(uuid, uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.admin_set_user_role(p_actor_id uuid, p_target_user_id uuid, p_role text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: admin_set_user_suspension(uuid, uuid, boolean, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.admin_set_user_suspension(p_actor_id uuid, p_target_user_id uuid, p_suspended boolean, p_reason text DEFAULT ''::text) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: aggregate_user_sites(uuid, text, integer, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.aggregate_user_sites(p_user_id uuid, p_record_group text DEFAULT NULL::text, p_year integer DEFAULT NULL::integer, p_site text DEFAULT NULL::text) RETURNS TABLE(site_name text, grid_reference text, latitude double precision, longitude double precision, record_count bigint, species_count bigint)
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


--
-- Name: audit_record_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.audit_record_change() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: bump_record_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.bump_record_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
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


--
-- Name: cancel_account_deletion(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.cancel_account_deletion(p_user_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: create_record_with_site(uuid, jsonb, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_record_with_site(p_user_id uuid, p_record jsonb, p_site_id uuid DEFAULT NULL::uuid, p_new_site jsonb DEFAULT NULL::jsonb) RETURNS TABLE(record_id bigint, record_uuid uuid, site_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
$_$;


--
-- Name: current_account_is_active(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.current_account_is_active() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = auth.uid()
      AND deletion_requested_at IS NULL
  );
$$;


--
-- Name: dashboard_data(uuid, text, integer, text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.dashboard_data(p_user_id uuid, p_group text DEFAULT NULL::text, p_year integer DEFAULT NULL::integer, p_site text DEFAULT NULL::text, p_metric text DEFAULT 'records'::text, p_species_metric text DEFAULT 'records'::text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    SET work_mem TO '16MB'
    AS $$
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
$$;


--
-- Name: date_key(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.date_key(p_text text) RETURNS date
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $_$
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
$_$;


--
-- Name: ensure_one_admin(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ensure_one_admin() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE role = 'admin') THEN
    RAISE EXCEPTION 'Cannot remove the last admin';
  END IF;
  RETURN NULL;
END;
$$;


--
-- Name: find_nearby_user_site(uuid, double precision, double precision, double precision); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.find_nearby_user_site(p_user_id uuid, p_latitude double precision, p_longitude double precision, p_radius_m double precision DEFAULT 100) RETURNS TABLE(site_id uuid, name text, grid_reference text, vice_county text, latitude double precision, longitude double precision, distance_m double precision)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: first_record_sites(uuid, text, integer, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.first_record_sites(p_user_id uuid, p_record_group text DEFAULT NULL::text, p_year integer DEFAULT NULL::integer, p_site text DEFAULT NULL::text) RETURNS TABLE(taxon text, common text, first_date date, site_name text, grid_reference text, latitude double precision, longitude double precision)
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


--
-- Name: import_records(uuid, uuid, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.import_records(p_user_id uuid, p_actor_id uuid, p_rows jsonb) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    SET statement_timeout TO '45s'
    AS $$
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
$$;


--
-- Name: link_record_taxa(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.link_record_taxa(p_user_id uuid, p_record_uuid uuid DEFAULT NULL::uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.records (
    id bigint NOT NULL,
    code text,
    taxon text NOT NULL,
    common text,
    location text,
    grid_reference text,
    vice_county text,
    quantity integer DEFAULT 1,
    stage text,
    date text,
    recorder text,
    determiner text,
    method text,
    comment text,
    created_at timestamp with time zone DEFAULT now(),
    user_id uuid,
    source text,
    sex text,
    status text,
    reference text,
    record_group text,
    record_uuid uuid DEFAULT gen_random_uuid() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    deleted_at timestamp with time zone,
    site_id uuid,
    date_key date GENERATED ALWAYS AS (public.date_key(date)) STORED
);


--
-- Name: list_records(uuid, integer, integer, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.list_records(p_user_id uuid, p_limit integer DEFAULT 10, p_offset integer DEFAULT 0, p_sort text DEFAULT 'date'::text, p_dir text DEFAULT 'desc'::text) RETURNS SETOF public.records
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $_$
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
$_$;


--
-- Name: list_user_sessions(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.list_user_sessions(p_user_id uuid) RETURNS TABLE(session_id uuid, created_at timestamp with time zone, refreshed_at timestamp with time zone, not_after timestamp with time zone, user_agent text, ip text, aal text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO ''
    AS $$
  SELECT s.id, s.created_at, s.refreshed_at, s.not_after, s.user_agent, host(s.ip), s.aal::text
  FROM auth.sessions s
  WHERE s.user_id = p_user_id
  ORDER BY COALESCE(s.refreshed_at, s.created_at) DESC;
$$;


--
-- Name: purge_expired_private_data(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.purge_expired_private_data() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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
$$;


--
-- Name: record_stats(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.record_stats(p_user_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;


--
-- Name: request_account_deletion(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.request_account_deletion(p_user_id uuid) RETURNS timestamp with time zone
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: revoke_own_sessions(uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.revoke_own_sessions(p_user_id uuid, p_keep_session_id uuid DEFAULT NULL::uuid, p_session_id uuid DEFAULT NULL::uuid) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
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


--
-- Name: search_taxa(text, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.search_taxa(p_query text, p_limit integer DEFAULT 20) RETURNS TABLE(taxon_id bigint, taxon_key text, scientific_name text, vernacular text, code text, matched_name text, matched_kind text, score integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;


--
-- Name: snapshot_record_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.snapshot_record_version() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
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
$$;


--
-- Name: sync_user_sites_from_records(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sync_user_sites_from_records(p_user_id uuid) RETURNS TABLE(created integer, already integer)
    LANGUAGE plpgsql SECURITY DEFINER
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


--
-- Name: admin_action_confirmations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_action_confirmations (
    session_id uuid NOT NULL,
    user_id uuid NOT NULL,
    confirmed_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL
);


--
-- Name: admin_audit; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_audit (
    id bigint NOT NULL,
    actor_id uuid NOT NULL,
    target_user_id uuid,
    action text NOT NULL,
    succeeded boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    detail text
);


--
-- Name: admin_audit_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.admin_audit ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.admin_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: backup_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.backup_runs (
    id bigint NOT NULL,
    kind text NOT NULL,
    ok boolean NOT NULL,
    file_name text,
    bytes bigint,
    tables_checked integer,
    detail text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT backup_runs_bytes_check CHECK (((bytes IS NULL) OR (bytes >= 0))),
    CONSTRAINT backup_runs_detail_check CHECK (((detail IS NULL) OR (char_length(detail) <= 500))),
    CONSTRAINT backup_runs_kind_check CHECK ((kind = ANY (ARRAY['dump'::text, 'restore'::text]))),
    CONSTRAINT backup_runs_tables_checked_check CHECK (((tables_checked IS NULL) OR (tables_checked >= 0)))
);


--
-- Name: backup_runs_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.backup_runs ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.backup_runs_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.profiles (
    id uuid NOT NULL,
    username text NOT NULL,
    username_lower text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    role text DEFAULT 'user'::text NOT NULL,
    deletion_requested_at timestamp with time zone,
    suspended_at timestamp with time zone,
    suspension_reason text,
    last_seen_at timestamp with time zone,
    theme_mode text DEFAULT 'auto'::text NOT NULL,
    theme_preset text DEFAULT 'fern'::text NOT NULL,
    theme_id uuid,
    CONSTRAINT profiles_role_check CHECK ((role = ANY (ARRAY['user'::text, 'admin'::text]))),
    CONSTRAINT profiles_theme_mode_check CHECK ((theme_mode = ANY (ARRAY['auto'::text, 'light'::text, 'dark'::text]))),
    CONSTRAINT profiles_theme_preset_check CHECK ((theme_preset = ANY (ARRAY['fern'::text, 'slate'::text, 'orchid'::text, 'ember'::text, 'ocean'::text, 'mono'::text, 'custom'::text])))
);


--
-- Name: record_audit; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.record_audit (
    id bigint NOT NULL,
    record_uuid uuid NOT NULL,
    user_id uuid NOT NULL,
    actor_id uuid NOT NULL,
    action text NOT NULL,
    version integer NOT NULL,
    changed_fields text[] DEFAULT ARRAY[]::text[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT record_audit_action_check CHECK ((action = ANY (ARRAY['created'::text, 'updated'::text, 'deleted'::text, 'restored'::text, 'purged'::text])))
);


--
-- Name: record_audit_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.record_audit ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.record_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: record_taxa; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.record_taxa (
    record_id bigint NOT NULL,
    taxon_id bigint NOT NULL,
    matched_name text NOT NULL,
    matched_kind text NOT NULL,
    linked_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT record_taxa_matched_kind_check CHECK ((matched_kind = ANY (ARRAY['scientific'::text, 'vernacular'::text, 'synonym'::text])))
);


--
-- Name: record_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.record_versions (
    id bigint NOT NULL,
    record_uuid uuid NOT NULL,
    user_id uuid NOT NULL,
    version integer NOT NULL,
    action text NOT NULL,
    actor_id uuid,
    snapshot jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT record_versions_action_check CHECK ((action = ANY (ARRAY['updated'::text, 'deleted'::text, 'restored'::text])))
);


--
-- Name: record_versions_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.record_versions ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.record_versions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: records_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.records ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.records_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: revoked_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.revoked_sessions (
    session_id uuid NOT NULL,
    user_id uuid NOT NULL,
    revoked_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_by uuid,
    reason text DEFAULT ''::text NOT NULL
);


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    version text NOT NULL,
    name text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: sites; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    name text NOT NULL,
    name_key text GENERATED ALWAYS AS (lower(btrim(name))) STORED,
    grid_reference text,
    vice_county text DEFAULT ''::text NOT NULL,
    latitude double precision,
    longitude double precision,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT sites_coordinate_pair CHECK (((latitude IS NULL) = (longitude IS NULL))),
    CONSTRAINT sites_latitude_range CHECK (((latitude IS NULL) OR ((latitude >= (49.8)::double precision) AND (latitude <= (61.0)::double precision)))),
    CONSTRAINT sites_longitude_range CHECK (((longitude IS NULL) OR ((longitude >= ('-8.8'::numeric)::double precision) AND (longitude <= (1.8)::double precision)))),
    CONSTRAINT sites_name_check CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 120)))
);


--
-- Name: taxa; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.taxa (
    id bigint NOT NULL,
    taxon_key text NOT NULL,
    scientific_name text NOT NULL,
    vernacular text,
    code text,
    rank text DEFAULT 'Species'::text NOT NULL,
    group_name text DEFAULT 'Moths'::text NOT NULL,
    authority text,
    source text NOT NULL,
    source_version text,
    source_url text,
    license text,
    attribution text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: taxa_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.taxa ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.taxa_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: taxon_names; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.taxon_names (
    id bigint NOT NULL,
    taxon_id bigint NOT NULL,
    name text NOT NULL,
    name_lower text NOT NULL,
    kind text NOT NULL,
    CONSTRAINT taxon_names_kind_check CHECK ((kind = ANY (ARRAY['scientific'::text, 'vernacular'::text, 'synonym'::text])))
);


--
-- Name: taxon_names_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.taxon_names ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.taxon_names_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: themes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.themes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    name text NOT NULL,
    primary_colour text NOT NULL,
    secondary_colour text NOT NULL,
    tertiary_colour text NOT NULL,
    accent_colour text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT themes_accent_colour_check CHECK ((accent_colour ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT themes_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 40))),
    CONSTRAINT themes_primary_colour_check CHECK ((primary_colour ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT themes_secondary_colour_check CHECK ((secondary_colour ~ '^#[0-9a-f]{6}$'::text)),
    CONSTRAINT themes_tertiary_colour_check CHECK ((tertiary_colour ~ '^#[0-9a-f]{6}$'::text))
);


--
-- Name: account_settings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.account_settings (
    user_id uuid NOT NULL,
    settings jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT account_settings_settings_check CHECK ((jsonb_typeof(settings) = 'object'::text))
);


--
-- Name: admin_action_confirmations admin_action_confirmations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_action_confirmations
    ADD CONSTRAINT admin_action_confirmations_pkey PRIMARY KEY (session_id);


--
-- Name: admin_audit admin_audit_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_audit
    ADD CONSTRAINT admin_audit_pkey PRIMARY KEY (id);


--
-- Name: backup_runs backup_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.backup_runs
    ADD CONSTRAINT backup_runs_pkey PRIMARY KEY (id);


--
-- Name: profiles profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (id);


--
-- Name: profiles profiles_username_lower_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_username_lower_key UNIQUE (username_lower);


--
-- Name: record_audit record_audit_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.record_audit
    ADD CONSTRAINT record_audit_pkey PRIMARY KEY (id);


--
-- Name: record_taxa record_taxa_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.record_taxa
    ADD CONSTRAINT record_taxa_pkey PRIMARY KEY (record_id);


--
-- Name: record_versions record_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.record_versions
    ADD CONSTRAINT record_versions_pkey PRIMARY KEY (id);


--
-- Name: records records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.records
    ADD CONSTRAINT records_pkey PRIMARY KEY (id);


--
-- Name: revoked_sessions revoked_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.revoked_sessions
    ADD CONSTRAINT revoked_sessions_pkey PRIMARY KEY (session_id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: sites sites_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_pkey PRIMARY KEY (id);


--
-- Name: sites sites_user_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_user_name_key UNIQUE (user_id, name_key);


--
-- Name: taxa taxa_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxa
    ADD CONSTRAINT taxa_pkey PRIMARY KEY (id);


--
-- Name: taxa taxa_taxon_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxa
    ADD CONSTRAINT taxa_taxon_key_key UNIQUE (taxon_key);


--
-- Name: taxon_names taxon_names_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxon_names
    ADD CONSTRAINT taxon_names_pkey PRIMARY KEY (id);


--
-- Name: taxon_names taxon_names_taxon_id_name_lower_kind_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxon_names
    ADD CONSTRAINT taxon_names_taxon_id_name_lower_kind_key UNIQUE (taxon_id, name_lower, kind);


--
-- Name: account_settings account_settings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_settings
    ADD CONSTRAINT account_settings_pkey PRIMARY KEY (user_id);


--
-- Name: themes themes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.themes
    ADD CONSTRAINT themes_pkey PRIMARY KEY (id);


--
-- Name: admin_action_confirmations_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_action_confirmations_expires_idx ON public.admin_action_confirmations USING btree (expires_at);


--
-- Name: admin_audit_actor_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_audit_actor_created_idx ON public.admin_audit USING btree (actor_id, created_at DESC);


--
-- Name: admin_audit_target_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_audit_target_created_idx ON public.admin_audit USING btree (target_user_id, created_at DESC);


--
-- Name: backup_runs_kind_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX backup_runs_kind_created_idx ON public.backup_runs USING btree (kind, created_at DESC);


--
-- Name: record_audit_user_record_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX record_audit_user_record_created_idx ON public.record_audit USING btree (user_id, record_uuid, created_at DESC);


--
-- Name: record_taxa_taxon_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX record_taxa_taxon_idx ON public.record_taxa USING btree (taxon_id);


--
-- Name: record_versions_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX record_versions_created_idx ON public.record_versions USING btree (created_at);


--
-- Name: record_versions_owner_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX record_versions_owner_idx ON public.record_versions USING btree (user_id, record_uuid, created_at DESC);


--
-- Name: records_deleted_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX records_deleted_at_idx ON public.records USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);


--
-- Name: records_record_uuid_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX records_record_uuid_uidx ON public.records USING btree (record_uuid);


--
-- Name: records_user_date_nl_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX records_user_date_nl_idx ON public.records USING btree (user_id, date_key DESC NULLS LAST, id DESC NULLS LAST) WHERE (deleted_at IS NULL);


--
-- Name: records_user_id_id_active_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX records_user_id_id_active_idx ON public.records USING btree (user_id, id) WHERE (deleted_at IS NULL);


--
-- Name: records_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX records_user_id_idx ON public.records USING btree (user_id);


--
-- Name: records_user_site_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX records_user_site_idx ON public.records USING btree (user_id, site_id) WHERE (site_id IS NOT NULL);


--
-- Name: revoked_sessions_revoked_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX revoked_sessions_revoked_at_idx ON public.revoked_sessions USING btree (revoked_at);


--
-- Name: revoked_sessions_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX revoked_sessions_user_idx ON public.revoked_sessions USING btree (user_id);


--
-- Name: sites_user_coordinates_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX sites_user_coordinates_idx ON public.sites USING btree (user_id, latitude, longitude) WHERE (latitude IS NOT NULL);


--
-- Name: taxon_names_lower_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX taxon_names_lower_idx ON public.taxon_names USING btree (name_lower);


--
-- Name: taxon_names_taxon_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX taxon_names_taxon_idx ON public.taxon_names USING btree (taxon_id);


--
-- Name: themes_user_name_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX themes_user_name_key ON public.themes USING btree (user_id, lower(name));


--
-- Name: profiles profiles_keep_one_admin; Type: TRIGGER; Schema: public; Owner: -
--

CREATE CONSTRAINT TRIGGER profiles_keep_one_admin AFTER DELETE OR UPDATE ON public.profiles DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.ensure_one_admin();


--
-- Name: records records_audit_change; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER records_audit_change AFTER INSERT OR DELETE OR UPDATE ON public.records FOR EACH ROW EXECUTE FUNCTION public.audit_record_change();


--
-- Name: records records_bump_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER records_bump_version BEFORE UPDATE ON public.records FOR EACH ROW EXECUTE FUNCTION public.bump_record_version();


--
-- Name: records records_snapshot_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER records_snapshot_version AFTER UPDATE ON public.records FOR EACH ROW EXECUTE FUNCTION public.snapshot_record_version();


--
-- Name: admin_action_confirmations admin_action_confirmations_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_action_confirmations
    ADD CONSTRAINT admin_action_confirmations_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: profiles profiles_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: profiles profiles_theme_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_theme_id_fkey FOREIGN KEY (theme_id) REFERENCES public.themes(id) ON DELETE SET NULL;


--
-- Name: record_taxa record_taxa_record_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.record_taxa
    ADD CONSTRAINT record_taxa_record_id_fkey FOREIGN KEY (record_id) REFERENCES public.records(id) ON DELETE CASCADE;


--
-- Name: record_taxa record_taxa_taxon_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.record_taxa
    ADD CONSTRAINT record_taxa_taxon_id_fkey FOREIGN KEY (taxon_id) REFERENCES public.taxa(id) ON DELETE CASCADE;


--
-- Name: record_versions record_versions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.record_versions
    ADD CONSTRAINT record_versions_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: records records_site_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.records
    ADD CONSTRAINT records_site_id_fkey FOREIGN KEY (site_id) REFERENCES public.sites(id) ON DELETE SET NULL;


--
-- Name: records records_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.records
    ADD CONSTRAINT records_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: sites sites_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sites
    ADD CONSTRAINT sites_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: taxon_names taxon_names_taxon_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.taxon_names
    ADD CONSTRAINT taxon_names_taxon_id_fkey FOREIGN KEY (taxon_id) REFERENCES public.taxa(id) ON DELETE CASCADE;


--
-- Name: account_settings account_settings_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account_settings
    ADD CONSTRAINT account_settings_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: themes themes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.themes
    ADD CONSTRAINT themes_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: admin_action_confirmations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.admin_action_confirmations ENABLE ROW LEVEL SECURITY;

--
-- Name: admin_audit; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.admin_audit ENABLE ROW LEVEL SECURITY;

--
-- Name: backup_runs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.backup_runs ENABLE ROW LEVEL SECURITY;

--
-- Name: record_versions own record versions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "own record versions" ON public.record_versions FOR SELECT TO authenticated USING ((user_id = auth.uid()));


--
-- Name: records own records; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "own records" ON public.records TO authenticated USING (((user_id = auth.uid()) AND (deleted_at IS NULL) AND public.current_account_is_active())) WITH CHECK (((user_id = auth.uid()) AND (deleted_at IS NULL) AND public.current_account_is_active()));


--
-- Name: sites own sites; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "own sites" ON public.sites TO authenticated USING (((user_id = auth.uid()) AND public.current_account_is_active())) WITH CHECK (((user_id = auth.uid()) AND public.current_account_is_active()));


--
-- Name: profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: record_audit; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.record_audit ENABLE ROW LEVEL SECURITY;

--
-- Name: record_taxa; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.record_taxa ENABLE ROW LEVEL SECURITY;

--
-- Name: record_versions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.record_versions ENABLE ROW LEVEL SECURITY;

--
-- Name: records; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.records ENABLE ROW LEVEL SECURITY;

--
-- Name: revoked_sessions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.revoked_sessions ENABLE ROW LEVEL SECURITY;

--
-- Name: schema_migrations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;

--
-- Name: sites; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.sites ENABLE ROW LEVEL SECURITY;

--
-- Name: taxa; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.taxa ENABLE ROW LEVEL SECURITY;

--
-- Name: taxa taxa_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY taxa_read ON public.taxa FOR SELECT TO authenticated USING (true);


--
-- Name: taxon_names; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.taxon_names ENABLE ROW LEVEL SECURITY;

--
-- Name: taxon_names taxon_names_read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY taxon_names_read ON public.taxon_names FOR SELECT TO authenticated USING (true);


--
-- Name: account_settings; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.account_settings ENABLE ROW LEVEL SECURITY;


--
-- Name: themes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.themes ENABLE ROW LEVEL SECURITY;


--
-- PostgreSQL database dump complete
--

\unrestrict EM1bHZWToKWnBcV3O92Mf9ilMbNMAVcAhMj1FYsMg3K7Uqm3AMxyyqtv4YsSi4t

