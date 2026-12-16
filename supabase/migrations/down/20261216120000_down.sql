-- Rollback for 20261216120000_revoke_own_session.sql.
-- Puts back the two-argument function. Single-session revoke will fail again if the server
-- still passes p_session_id.
BEGIN;

DROP FUNCTION public.revoke_own_sessions(uuid, uuid, uuid);

CREATE FUNCTION public.revoke_own_sessions(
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

REVOKE ALL ON FUNCTION public.revoke_own_sessions(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_own_sessions(uuid, uuid) TO service_role;

DELETE FROM public.schema_migrations WHERE version = '20261216120000';

COMMIT;
