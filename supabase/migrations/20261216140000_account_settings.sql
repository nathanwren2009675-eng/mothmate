-- 20261216140000 — per-account app settings.
--
-- Saved lists and view choices (methods, references, presets, form defaults, sort, dashboard
-- and map choices) live on the account so they follow the person to another device. The browser
-- keeps a copy under the account's own key for instant paint and offline use, but the account
-- row is the source of truth, and signing out clears the browser copy.
--
-- Server-only table, like records, sites and themes: RLS on with no browser-role policies, and
-- the service_role key (used by the server) does all reads and writes with an explicit user
-- filter. One row per account.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261216140000_down.sql
BEGIN;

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

COMMIT;
