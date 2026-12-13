# MothMate backups (Supabase free tier — no automatic backups)

Supabase free projects have **no automatic backups**. Run this yourself
before every schema change, and at least weekly.

## Create a backup
    bash backups/backup.sh
Writes `backups/mothmate-YYYYMMDD-HHMMSS.sql.gz` (gzip, owner-only).
Contains **all public data** (profiles, records, sites, audits).
Never commit backups/ to git; never share these files.

## Restore-test (do this once per backup you rely on)
1. Create empty test database, apply schema (migrations + supabase-setup.sql), then:
       gunzip -c backups/mothmate-YYYYMMDD-HHMMSS.sql.gz | psql <test-db>
2. Verify:  SELECT count(*) FROM public.records;  -- expect 238452 (2026-12-13)
3. Drop the test database.

## Retention
Keep 90 days, then delete expired files yourself. The live DB separately
purges soft-deleted records after 30 days and audit rows after 1 year.

## Notes
- Auth users/password hashes (Supabase `auth` schema) are NOT in this export;
  recreating the project means re-creating auth users (`profiles.id` references them).
- A backup that has never been restore-tested is not a backup.
