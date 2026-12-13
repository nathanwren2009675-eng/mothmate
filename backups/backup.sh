#!/usr/bin/env bash
# MothMate manual backup (Supabase free tier: no automatic backups).
# Exports every public table via the service-role client to a restorable SQL file.
# Uses SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from .env (never printed).
# Output: backups/mothmate-YYYYmmdd-HHMMSS.sql  (data only; schema is in
# supabase/migrations/ + supabase-setup.sql). Restore: see backups/README.md
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
node backups/export-data.js
