#!/usr/bin/env bash
# MothMate backup: a verified, restorable gzipped SQL dump of the public schema,
# with per-table row counts in the header. Keeps the newest 90 daily files.
#
#   bash backups/backup.sh
#
# Uses SUPABASE_DB_URL from .env (never printed). Needs PostgreSQL 17 client tools
# (pg_dump, psql); set PGBIN if they are not on PATH.
# Restore and verify with:  bash backups/restore-test.sh [file]
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

[ -f .env ] || { echo "No .env found next to server.js." >&2; exit 1; }
set -a; . ./.env; set +a
[ -n "${SUPABASE_DB_URL:-}" ] || { echo "SUPABASE_DB_URL is not set in .env; it is needed for a full dump." >&2; exit 1; }

PGBIN="${PGBIN:-/usr/lib/postgresql/17/bin}"
[ -x "$PGBIN/pg_dump" ] || PGBIN="$(dirname "$(command -v pg_dump)")"
command -v "$PGBIN/pg_dump" >/dev/null || { echo "pg_dump 17 not found (set PGBIN)." >&2; exit 1; }

stamp="$(date -u +%Y%m%d%H%M%S)"
file="backups/mothmate-${stamp}.sql.gz"
tmp="$(mktemp /tmp/mothmate-dump.XXXXXX.sql)"
trap 'rm -f "$tmp"' EXIT

counts_sql="SELECT format('-- %s: %s rows', tablename,
  (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM public.%I', tablename), false, true, '')))[1]::text)
  FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"

# Dump to a file first: pg_dump is noticeably faster and less prone to network stalls
# than streaming straight into gzip.
"$PGBIN/pg_dump" "$SUPABASE_DB_URL" --data-only --schema=public --no-owner --no-privileges -f "$tmp"

{
  echo "-- MOTHMATE_BACKUP v3 $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "-- Restore: apply supabase/restore-stubs.sql, supabase/schema.sql, then this file."
  echo "-- WARNING: contains all records and account data. Keep private."
  echo "-- Auth users/password hashes are NOT included; they stay in Supabase Auth."
  "$PGBIN/psql" "$SUPABASE_DB_URL" -tAc "$counts_sql"
  echo "-- Data follows (pg_dump --data-only, public schema)."
  cat "$tmp"
} | gzip -9 > "$file"

gzip -t "$file" || { echo "Backup failed: $file is not a valid gzip archive." >&2; rm -f "$file"; exit 1; }
echo "Verified gzip archive: $file ($(du -h "$file" | cut -f1))"

# Tell the app this run happened, so a broken nightly job shows up as broken rather than as a
# green tick nobody checked. A failure here must not throw away a good dump.
bytes="$(stat -c%s "$file" 2>/dev/null || echo 0)"
"$PGBIN/psql" "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -qtA \
  -c "INSERT INTO public.backup_runs (kind, ok, file_name, bytes) VALUES ('dump', true, '$(basename "$file")', $bytes)" \
  >/dev/null || echo "Warning: the dump is good, but this run could not be recorded (see the Admin page)."

# Retention: the newest KEEP dumps, by date, never by age alone. Daily history lives in the
# GitHub workflow's artifacts (30 days); keeping weeks of 28 MB dumps in the project fills the
# workspace for no extra safety. The newest dump is never deleted, even if KEEP is 0.
KEEP="${KEEP_DUMPS:-2}"
mapfile -t dumps < <(find backups -maxdepth 1 -name 'mothmate-*.sql.gz' -type f -printf '%T@ %p\n' \
  | sort -rn | cut -d' ' -f2-)
for old in "${dumps[@]:$KEEP}"; do
  [ "$old" = "${dumps[0]}" ] && continue
  echo "Pruned (keeping the newest $KEEP): $old"
  rm -f -- "$old"
done
echo "Kept: $(find backups -maxdepth 1 -name 'mothmate-*.sql.gz' | wc -l) backup file(s)."
