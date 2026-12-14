-- 20261214190000 — a record of every backup and restore check.
--
-- A backup nobody checks is a hope, not a safety net. Each run now writes one row here:
-- the nightly workflow, a manual dump, and the restore test. The Admin page reads the newest
-- of each and says plainly when the last good one is too old.
--
-- Rows hold no personal data: a timestamp, a pass/fail flag, the dump's file name, its size,
-- and how many tables the restore check compared. No records, no account ids.
--
-- Apply with: psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f this-file
-- Rollback:  supabase/migrations/down/20261214190000_down.sql
BEGIN;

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

COMMIT;
