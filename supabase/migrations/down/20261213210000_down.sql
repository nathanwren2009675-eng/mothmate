-- Rollback for 20261213210000_version_history_and_migration_tracking.sql.
-- Drops the version-history objects and restores the previous purge function.
-- Data already covered by snapshots is intentionally discarded: take a backup
-- (bash backups/backup.sh) before running this.
BEGIN;

DROP TRIGGER IF EXISTS records_snapshot_version ON public.records;
DROP FUNCTION IF EXISTS public.snapshot_record_version();
DROP TABLE IF EXISTS public.record_versions;
DROP TABLE IF EXISTS public.schema_migrations;

-- Previous purge function (no version-history cleanup).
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

-- The dropped duplicate index profiles_username_lower_idx is not recreated: the
-- unique index profiles_username_lower_key serves the same lookups.

COMMIT;
