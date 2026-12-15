#!/usr/bin/env bash
# Restore a MothMate backup into a throwaway PostgreSQL 17 cluster and prove it works:
# schema applies, data loads, per-table counts match the dump header, and there are no
# orphaned or duplicate records.
#
#   bash backups/restore-test.sh [backups/mothmate-YYYYmmdd-HHMMSS.sql.gz]
#
# Nothing touches production: the cluster lives in a temp directory and is deleted on exit.
# Exit codes: 0 = restore verified, 1 = failure.
set -euo pipefail
cd "$(dirname "$0")/.."

DUMP="${1:-$(ls -1t backups/mothmate-*.sql.gz 2>/dev/null | head -1)}"
[ -n "${DUMP:-}" ] && [ -f "$DUMP" ] || { echo "No dump found. Run bash backups/backup.sh first."; exit 1; }

PGBIN="${PGBIN:-/usr/lib/postgresql/17/bin}"
[ -x "$PGBIN/initdb" ] || PGBIN="$(dirname "$(command -v initdb 2>/dev/null || echo /nonexistent)")"
[ -x "$PGBIN/initdb" ] || { echo "PostgreSQL 17 not found (set PGBIN)."; exit 1; }

WORK="$(mktemp -d /tmp/mothmate-restore.XXXXXX)"
PORT="${RESTORE_TEST_PORT:-55439}"
trap 'rm -rf "$WORK"' EXIT

echo "Restoring $(basename "$DUMP") into a temporary cluster…"
"$PGBIN/initdb" -D "$WORK/data" -U postgres --auth=trust >/dev/null
"$PGBIN/pg_ctl" -D "$WORK/data" -o "-p $PORT -k $WORK -c listen_addresses=''" -l "$WORK/pg.log" -w start >/dev/null
PSQL=("$PGBIN/psql" -h "$WORK" -p "$PORT" -U postgres -v ON_ERROR_STOP=1 -q)

"${PSQL[@]}" -d postgres -c 'CREATE DATABASE restore_check' >/dev/null
"${PSQL[@]}" -d restore_check -f supabase/restore-stubs.sql >/dev/null
# A new database already has a public schema; schema.sql creates its own, as pg_dump emits it.
"${PSQL[@]}" -d restore_check -c 'DROP SCHEMA IF EXISTS public CASCADE' >/dev/null
"${PSQL[@]}" -d restore_check -f supabase/schema.sql >/dev/null

# The dump has no auth rows (they stay in Supabase), and public tables reference
# auth.users. Disable FK/trigger checks just for the load, then verify integrity below.
{ echo 'SET session_replication_role = replica;'; gunzip -c "$DUMP"; } \
  | "${PSQL[@]}" -d restore_check --single-transaction >/dev/null

fail=0
checked=0
while IFS=: read -r table expected; do
  table="$(echo "$table" | sed -E 's/^-- *//; s/ *$//')"
  expected="$(echo "$expected" | sed -E 's/ *rows* *$//; s/ //g')"
  case "$table" in records|profiles|sites|themes|record_audit|record_versions|admin_audit|revoked_sessions|admin_action_confirmations) ;; *) continue ;; esac
  actual="$("${PSQL[@]}" -d restore_check -tAc "SELECT count(*) FROM public.$table")"
  checked=$((checked + 1))
  if [ "$actual" = "$expected" ]; then
    printf '  ok   %-28s %s rows\n' "$table" "$actual"
  else
    printf '  FAIL %-28s dump says %s, restored %s\n' "$table" "$expected" "$actual"
    fail=1
  fi
done < <(gunzip -c "$DUMP" | grep -E '^-- [a-z_]+: [0-9]+ rows$')

orphans="$("${PSQL[@]}" -d restore_check -tAc "SELECT count(*) FROM public.records r LEFT JOIN public.profiles p ON p.id = r.user_id WHERE p.id IS NULL")"
dupes="$("${PSQL[@]}" -d restore_check -tAc "SELECT count(*) FROM (SELECT record_uuid FROM public.records GROUP BY record_uuid HAVING count(*) > 1) d")"
printf '  %-6s %-28s %s\n' "$([ "$orphans" = 0 ] && echo ok || echo FAIL)" "records without an owner" "$orphans"
printf '  %-6s %-28s %s\n' "$([ "$dupes" = 0 ] && echo ok || echo FAIL)" "duplicate record_uuid" "$dupes"
[ "$orphans" = "0" ] && [ "$dupes" = "0" ] || fail=1

# Re-enable the foreign keys and prove they hold (auth placeholder rows first).
"${PSQL[@]}" -d restore_check -c "INSERT INTO auth.users (id) SELECT id FROM public.profiles ON CONFLICT DO NOTHING" >/dev/null
"${PSQL[@]}" -d restore_check -c "ALTER TABLE public.profiles VALIDATE CONSTRAINT profiles_id_fkey" >/dev/null
"${PSQL[@]}" -d restore_check -c "ALTER TABLE public.records VALIDATE CONSTRAINT records_user_id_fkey" >/dev/null
echo "  ok   foreign keys validate after restore"

if [ "$checked" -eq 0 ]; then echo "  FAIL no table counts found in dump header"; fail=1; fi
if [ "$fail" -eq 0 ]; then
  echo "RESTORE VERIFIED: $checked tables, $(basename "$DUMP")"
else
  echo "RESTORE FAILED: see failures above"
fi

# Record the outcome with the live database, not the throwaway one. A failure to write this must
# not change the result of the restore check itself.
if [ -f .env ]; then
  set -a; . ./.env; set +a
  if [ -n "${SUPABASE_DB_URL:-}" ]; then
    "$PGBIN/psql" "$SUPABASE_DB_URL" -qtA -v ON_ERROR_STOP=1 \
      -c "INSERT INTO public.backup_runs (kind, ok, file_name, tables_checked) VALUES ('restore', $([ "$fail" -eq 0 ] && echo true || echo false), '$(basename "$DUMP")', $checked)" \
      >/dev/null || echo "Warning: the restore result could not be recorded."
  fi
fi
exit "$fail"
