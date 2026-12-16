# MothMate backups

Supabase free projects have **no automatic backups**, so MothMate makes its own.

## What a backup contains

Every row in the public schema (records, profiles, sites, version history, audits,
revoked sessions), gzipped, with per-table row counts in the header.

It does **not** contain Supabase Auth users or password hashes: those stay in Supabase.
Recreating a project therefore needs the auth users exported separately from the
Supabase dashboard (Authentication > Users > Export), or a Supabase support request.

## Make one

    bash backups/backup.sh

Needs `SUPABASE_DB_URL` in `.env` and PostgreSQL 17 client tools (`PGBIN` if not on PATH).
Takes about a minute at 234k records, writes `backups/mothmate-YYYYmmdd-HHMMSS.sql.gz`
(owner-only), checks the archive is valid gzip, then keeps only the newest two dumps
(`KEEP_DUMPS=5 bash backups/backup.sh` to keep more). Dumps are about 28 MB each, so a
long local history fills the workspace; the daily workflow's artifacts are the archive.

## Prove one restores

    bash backups/restore-test.sh            # newest dump
    bash backups/restore-test.sh backups/mothmate-YYYYmmdd-HHMMSS.sql.gz

Starts a throwaway PostgreSQL 17 cluster in /tmp, applies `supabase/restore-stubs.sql`
and `supabase/schema.sql`, loads the dump, then checks per-table counts against the
header, records without an owner, duplicate `record_uuid`, and foreign keys. It prints
`RESTORE VERIFIED` and exits 0 on success. Nothing touches production.

**Verified 2026-12-14:** 8 tables, 233,615 records, all checks passed, from the newest dump.
The schema snapshot is regenerated from production with the command at the top of
`supabase/schema.sql`; do that after any migration, or a restore will fail on missing tables.

## Automatic daily backup

`.github/workflows/backup.yml` runs the backup plus the restore test daily at 03:17 UTC
and keeps each dump as a 30-day artifact. Add the `SUPABASE_DB_URL` repository secret,
then run the workflow once by hand to confirm it.

## Retention

- Local dumps: newest two (pruned by `backup.sh`, `KEEP_DUMPS` to change).
- GitHub artifacts: 30 days (`retention-days: 30`) — deliberately the same as the 30-day
  account purge, so a deleted account does not sit in older dumps. It does not use workspace
  storage. Until the workflow is running, the local dumps are the only copies.
- Monthly: download one artifact and run `restore-test.sh` on it, so a backup that has
  never been restored is never relied on.
- The live database separately purges soft-deleted records and version history after
  30 days, and audit rows after 1 year.

## Restoring production after a disaster

1. Create the replacement Supabase project; note its `SUPABASE_DB_URL`.
2. Run `supabase/restore-stubs.sql` and `supabase/schema.sql`, or the migrations in order.
3. Recreate the auth users, then `gunzip -c <dump> | psql "$SUPABASE_DB_URL"`.
4. Re-enrol admin TOTP: authenticator factors live in Auth, not in the dump.
5. Point `SUPABASE_URL`, the keys and `SUPABASE_DB_URL` in `.env` at the new project, redeploy.
