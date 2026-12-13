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

-- A signed-in user ending their own sessions ("sign out everywhere", account deletion).
CREATE OR REPLACE FUNCTION public.revoke_own_sessions(
  p_user_id uuid,
  p_keep_session_id uuid DEFAULT NULL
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
    AND (p_keep_session_id IS NULL OR s.id <> p_keep_session_id)
  ON CONFLICT (session_id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;

  DELETE FROM auth.sessions s
  WHERE s.user_id = p_user_id
    AND (p_keep_session_id IS NULL OR s.id <> p_keep_session_id);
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
REVOKE ALL ON FUNCTION public.revoke_own_sessions(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_set_user_role(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_delete_account(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.purge_expired_private_data() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.list_user_sessions(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_revoke_user_sessions(uuid, uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.revoke_own_sessions(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_set_user_role(uuid, uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_delete_account(uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.purge_expired_private_data() TO service_role;
