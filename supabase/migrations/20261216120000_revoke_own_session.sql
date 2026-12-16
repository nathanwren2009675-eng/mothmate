-- 20261216120000 — let a signed-in user end one chosen session.
--
-- The Settings page's "Sign out" button next to a device posts a session id to
-- /api/auth/sessions/revoke, and the server calls
-- revoke_own_sessions(p_user_id, p_keep_session_id, p_session_id). The installed function
-- only took (p_user_id, p_keep_session_id), so every revoke failed with PGRST202. That
-- included "Sign out all other devices", which sends no id but still passed p_session_id.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261216120000_down.sql
BEGIN;

DROP FUNCTION public.revoke_own_sessions(uuid, uuid);

CREATE FUNCTION public.revoke_own_sessions(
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
  -- With p_session_id, only that session is ended (provided it belongs to p_user_id).
  -- Otherwise every session is ended except p_keep_session_id; NULL means all of them.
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

REVOKE ALL ON FUNCTION public.revoke_own_sessions(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_own_sessions(uuid, uuid, uuid) TO service_role;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261216120000', 'revoke_own_session')
ON CONFLICT (version) DO NOTHING;

COMMIT;
