-- Rollback for 20261215200000_account_themes.sql.
-- Drops the saved themes and the three look columns on profiles. Every account returns to the
-- default auto + Fern look; records and sites are untouched.
BEGIN;

DELETE FROM public.schema_migrations WHERE version = '20261215200000';
ALTER TABLE public.profiles
  DROP COLUMN IF EXISTS theme_id,
  DROP COLUMN IF EXISTS theme_preset,
  DROP COLUMN IF EXISTS theme_mode;
DROP TABLE IF EXISTS public.themes;

COMMIT;
