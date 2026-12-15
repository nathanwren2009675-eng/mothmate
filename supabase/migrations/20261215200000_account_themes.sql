-- 20261215200000 — colour themes saved to accounts.
--
-- A signed-in account can save up to 20 named colour themes (four seed colours each) and
-- choose which preset or saved theme it is using. Nothing about the theme is shared between
-- accounts in a browser: the server is the only store, and the browser keeps just a first-paint
-- copy for the same account id.
--
-- Server-only table, like records and sites: RLS on with no browser-role policies, and the
-- service_role key (used by the server) does all reads and writes with an explicit user filter.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261215200000_down.sql
BEGIN;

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

-- One theme name per account, ignoring capitals so "Dusk" and "dusk" are the same name.
CREATE UNIQUE INDEX IF NOT EXISTS themes_user_name_key ON public.themes (user_id, lower(name));

ALTER TABLE public.themes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.themes FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.themes TO service_role;

-- The account's current look: light/dark/auto, which preset, or a saved theme id when the
-- preset is 'custom'. Defaults keep every existing account on auto + Fern.
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS theme_mode   text NOT NULL DEFAULT 'auto'
    CHECK (theme_mode IN ('auto', 'light', 'dark')),
  ADD COLUMN IF NOT EXISTS theme_preset text NOT NULL DEFAULT 'fern'
    CHECK (theme_preset IN ('fern', 'slate', 'orchid', 'ember', 'ocean', 'mono', 'custom')),
  ADD COLUMN IF NOT EXISTS theme_id     uuid REFERENCES public.themes(id) ON DELETE SET NULL;

INSERT INTO public.schema_migrations (version, name)
VALUES ('20261215200000', 'account_themes')
ON CONFLICT (version) DO NOTHING;

COMMIT;
