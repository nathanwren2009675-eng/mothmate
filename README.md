# MothMate: setup

## First time (or on a new computer)
1. Install Node.js 22 or newer from nodejs.org.
2. Create `.env` next to `server.js` (it is never committed). It needs three lines: `SUPABASE_URL=`, `SUPABASE_ANON_KEY=` and `SUPABASE_SERVICE_ROLE_KEY=` from your Supabase project settings. Optional: `SUPABASE_DB_URL=` for backups.
3. The UK Species Inventory snapshot is `data/abh_moth_list.csv`; source, licence and snapshot metadata are in `data/taxonomy-source.json`. Update it only from the authoritative NHM dataset and retain stable taxon keys.
4. In Supabase > SQL Editor, paste and run `supabase-setup.sql` (safe to re-run). Back up the database first; apply schema changes before deploying matching server code.
5. In a terminal in this folder, run once:  `npm install`   (downloads the packages into `node_modules`, which is not included in the zip)

## Every time
    node server.js
Then open http://localhost:3000   (Ctrl+C in the terminal stops it).

## Tests
    npm test                    # unit tests, no network
    npm run test:features       # 14 API checks: import, versioning, isolation (needs .env)
    npm run test:browser        # 8 click-through checks in Chromium (needs .env + a running server)
    npm run test:e2e             # full front-end suite against a mock API (no .env needed)
    npm run test:shots
    npm run test:performance

`test:features` and `test:browser` create throwaway accounts (`probe_…`), exercise the
real routes, then delete them with their records. Point them elsewhere with `BASE=`.
Start the server first (`node server.js`); both default to `http://127.0.0.1:3000`.

The browser suites need Playwright: `npm install`, `npx playwright install chromium`. The performance test uses synthetic records and a local mock; it does not contact Supabase.

## Docker
Create `.env`, then run:

    docker compose up --build

The app listens on port 3000. Supabase remains an external managed database; do not expose its service-role key in any browser file or Docker build argument.

## Going live (for example behind Cloudflare)
- In `.env`, remove the `#` from the three lines at the bottom (`NODE_ENV`, `SITE_URL`, `TRUST_PROXY`) and put your real address in `SITE_URL`.
- Add the same address in Supabase > Authentication > URL configuration.
- Fill in every [BRACKETED] item in `public/privacy.html` and `public/terms.html`.

## Phase 2 account and record recovery
- The versioned migration is `supabase/migrations/20261212214128_phase2_data_safety.sql`; `supabase-setup.sql` includes its manual SQL Editor copy and the Phase 5 schema. Back up first, apply the database changes, then deploy the matching server and front-end code.
- Record deletion is recoverable for 30 days. Use **Recently deleted** to restore individual records; Undo restores the original record IDs.
- Audit history keeps actor, timestamp, action and changed field names (not prior field contents) for up to one year, including after account deletion. Prior *values* live in the separate, owner-only `record_versions` table (see *Phase 7*).
- Account deletion is scheduled for 30 days. Sign in and choose **Restore my account** before the recovery period ends.
- Admins must be explicitly assigned the `admin` profile role after the migration is applied and the account exists. In the Supabase SQL Editor, replace the placeholder and run `UPDATE public.profiles AS p SET role = 'admin' FROM auth.users AS u WHERE p.id = u.id AND lower(u.email) = lower('ACCOUNT_EMAIL_HERE');`; confirm exactly one row changed. There is no route in the app that creates the first admin.
- Admin sign-in uses an authenticator app (TOTP), not email: password, then a 6-digit code. Admins are asked to enrol the first time they sign in; after that the code is required on every sign-in. Sensitive actions ask for a fresh code within a 5-minute window. See *Phase 6* below.
- The retention worker is disabled unless `ENABLE_DATA_RETENTION=true` is set in the server environment. It sweeps expired record and audit data. Account deletion is purged separately by `purge_expired_private_data()`, which runs at startup and at most once a day, so a sleeping host still catches up.
- The bundled UKSI list is a 2025-09-26 snapshot. A newer NHM resource (`UKSI 20260811a`) was identified, but its file could not be downloaded from this workspace (HTTP 403); no newer taxonomy has been substituted.
- The dashboard site map uses a locally served MapLibre GL JS library and loads OpenFreeMap tiles when the dashboard opens. Tile requests reveal the approximate viewed area; provider privacy and terms are linked beside the map, and the same note appears under it.

## Phase 5 account-owned sites
- `supabase/migrations/20261212231500_account_sites_and_atomic_records.sql` adds owner-scoped sites, record links, a nearby-site lookup (100 m by default; set `NEARBY_SITE_RADIUS_M`, 5–5000, to change it) and an atomic record/site creation function. It also exposes a server-side aggregated site summary for the dashboard map. `supabase-setup.sql` contains the same SQL for the Supabase SQL Editor.
- Browser-saved sites are merged into the signed-in account without replacing server values. Conflicts are kept as separate browser-only entries; local copies remain available in the browser until resolved.
- **Use my location** requests geolocation only after a click. Location is converted to an OS grid reference; approximate device accuracy is shown, and poor accuracy requires confirmation before saving. New site and record creation share one database transaction. A record can still be saved without a site.
- The Phase 5 migration and its SQL Editor copy passed an isolated PostgreSQL fixture, including atomic creation/retry, aggregation, cross-account site ownership, and admin RPC checks. It was then applied transactionally to production after a verified private database backup.
- The Admin workspace is available only to admins with a verified authenticator code for the current session. It can search accounts, view and export active records (including site coordinates and grid references), suspend/reactivate accounts, promote/demote, send a password reset, revoke sessions, and schedule deletion. Every admin action is server-authorized and logged as metadata (actor, target, action, field names/IDs or counts — never record contents or credentials). There is no admin route that edits or deletes a user's records. Admin deletion uses the existing 30-day recovery window, and the last admin cannot be demoted or deleted.

## Colour themes saved to accounts (15 Dec 2026)
- Migration: `supabase/migrations/20261215200000_account_themes.sql` (rollback in `supabase/migrations/down/`); the same statements are appended to `supabase-setup.sql` as Phase 10 and mirrored in `supabase/schema.sql`.
- **Saved themes.** `public.themes` holds up to 20 named themes per account (name 1-40 characters, unique per account ignoring capitals, four strict `#rrggbb` seed colours). RLS is on with no browser grants; only the server's `service_role` reads and writes it, always filtered by the session account.
- **Active look.** `profiles` gains `theme_mode` (`auto`/`light`/`dark`), `theme_preset` (the six presets or `custom`) and `theme_id` pointing at one of the account's own themes. Existing accounts stay on auto + Fern.
- **API.** `GET/POST /api/themes`, `PATCH/DELETE /api/themes/:themeId`, `PUT /api/theme`. The account always comes from the bearer token; another account's theme id answers 404, a duplicate name 409. Deleting the active theme drops the profile back to Fern.
- **Browser.** The shared `mothmate.theme` and `mothmate.palette` keys are gone. The server is the store; the browser keeps only a first-paint copy under `mothmate.u.<userId>.themeCache`, read only while that account is signed in, so signing out or signing in as another account in the same tab shows the defaults. Account export includes saved themes.

## Lockdown of the migration log and public function execute (15 Dec 2026)
- Migration: `supabase/migrations/20261215190000_lock_down_public_execute.sql` (rollback in `supabase/migrations/down/`); same statements appended to `supabase-setup.sql` as Phase 9. Applied to the live database on 15 Dec 2026.
- **Migration log.** `public.schema_migrations` now has RLS on with no policies and all privileges revoked from `PUBLIC`, `anon` and `authenticated`. The anon key previously could read and change the log over the REST API.
- **Functions.** PostgreSQL grants `EXECUTE` on new functions to `PUBLIC` by default, so the earlier `REVOKE ... FROM anon, authenticated` on `import_records()` and `snapshot_record_version()` left both callable with the anon key. `import_records(uuid, uuid, jsonb)` is `SECURITY DEFINER`, so an anon RPC call could write records for any account id. Execute is now revoked from `PUBLIC`, `anon` and `authenticated` and kept for `service_role` only.
- **Checked.** Anon REST calls to the log and the RPC now return 401; every public table has RLS on; a throwaway account could still sign in, import, edit (version trigger fired), delete and load the dashboard.

## Phase 6 multi-user isolation, authenticator MFA and admin controls
- Migration: `supabase/migrations/20261213190000_totp_admin_sessions_and_purge.sql`; the same statements are appended to `supabase-setup.sql`. Re-running is safe.
- **Ownership.** Every record, site, bulk update, export, cache key and background query is scoped to the account in the bearer token. The server uses its service-role client with an explicit `user_id` filter, and row-level security is kept as defence in depth. Account IDs sent by a browser are never trusted. Shared taxonomic data lives in `data/` and is never touched by account deletion.
- **Account controls.** Users can change their password, export everything they own (records and sites), enable/disable an authenticator app, list active sessions (browser, last seen, whether a code was used) and sign out other devices, and start or cancel their own deletion.
- **Deletion and retention.** Deleting an account soft-deletes its records immediately and blocks sign-in, while keeping everything recoverable for 30 days; the owner can reverse it by signing in. `purge_expired_private_data()` then removes the auth user and, by cascade, the profile, sites and records. Audit rows keep actor, target, action and field names only — no contents or credentials — and survive account deletion so the record of admin action remains.
- **Backups.** Take a verified `pg_dump` before schema or data changes (see `backups/`). Backups contain private data, so they are stored outside the public repository and copies older than the retention period should be destroyed; a deleted account can otherwise persist inside an old dump. The 30-day window is therefore applied to the live database, and old backups must not be restored after a purge except to recover from a wider failure.
- **Admin limits.** Admins cannot see passwords, tokens or MFA secrets; cannot edit or delete individual records; cannot change their own role; and cannot demote or delete the last remaining admin (enforced by a deferred constraint trigger, so two simultaneous demotions cannot leave zero admins).
- **Email.** Admin sign-in does not use email. Admin-triggered password resets do: they go through Supabase's built-in sender, which is rate-limited and currently returns `sent=false` for ordinary addresses. Connect a custom SMTP provider in Supabase Auth before relying on reset mail; every attempt is logged either way.
- **Bulk delete.** Deleting a selection asks you to type the number of records before the button enables, so a mis-click cannot clear a large selection.
- **Tests.** `test/security.js` creates throwaway accounts and exercises the real HTTP routes: cross-account reads/edits/deletes, bulk updates, cache isolation, privilege escalation, admin view/export logging, re-confirmation, suspension, promotion/demotion, the last-admin race, session revocation, password-reset logging, and the 30-day deletion/recovery/purge. `npm test` covers unit tests. `npm run test:e2e` runs the full front end against a mock API and covers the authenticator sign-in and enrolment screens. `npm run test:features` and `npm run test:browser` use the real server and database with throwaway accounts.

## Phase 7 version history, atomic imports and migrations
- Migration: `supabase/migrations/20261213210000_version_history_and_migration_tracking.sql` (rollback in `supabase/migrations/down/`). Also appended to `supabase-setup.sql`; safe to re-run.
- **Version history.** Every edit, soft delete and restore stores the *previous* row in `record_versions` (values, not just field names). Only the owning account can read it, through `GET /api/records/:recordUuid/versions`; restoring one writes a new version, so the restore itself can be undone. History is kept for one year and is removed when the record is purged or the account is deleted. In the app: **History** on a record row (or under *More details* on a phone) shows earlier versions with a **Restore these values** button.
- **Safe edits.** The edit form sends the version it was opened with. If the record changed in another tab or device first, the save is refused with a clear message instead of overwriting (`409`). A new record still needs a recorder and a determiner; an imported record that never had one can be edited and saved without inventing a name.
- **Atomic imports.** One import request is now written by `import_records()` in a single transaction: every new row lands or none does. A retry is safe because `record_uuid` is unique and clashes are skipped. The browser still sends large files in chunks of 25,000, so a failure at chunk 3 leaves the first two chunks saved and reports the error — the import can be repeated and only the missing rows are added.
- **Migration tracking.** `public.schema_migrations` lists applied versions. `supabase/schema.sql` is a full public-schema dump for a fresh database, and `supabase-setup.sql` remains the SQL Editor copy that can be pasted onto an existing project.
- **Backups and restore.** `bash backups/backup.sh` writes a verified `pg_dump`; `bash backups/restore-test.sh` rebuilds it in a throwaway PostgreSQL 17 cluster and checks row counts, orphaned records, duplicate IDs and foreign keys. A daily GitHub Actions job is in `.github/workflows/backup.yml` (needs a `SUPABASE_DB_URL` repository secret; not yet run on GitHub).
- **Monitoring.** Requests slower than 1.5 s (`SLOW_REQUEST_MS`) and any 5xx response log one line with method, path, status, duration and account id — never bodies, tokens or coordinates.

## Baseline measurements (13 Dec 2026)
Run `node test/benchmark.js` with `BENCH_RECORDS=125000`. It creates a throwaway account with a realistic spread of records, measures the real routes and the real page, writes `benchmark/baseline.json`, then deletes the account. Results from this machine (local server, remote Supabase database):

| Measure | Result |
|---|---|
| `/api/load` cold, first request for a 125,000-record account | 14.2 s, 68.5 MB JSON |
| `/api/load` warm (server cache) | 1.4 s, still 68.5 MB |
| Sign-in to a usable page | 0.9 s |
| Records visible after sign-in | 3.2 s (about 78 MB of JS heap) |
| Species lookup API (`/api/species-search?q=noc`) | 0.7–1.5 s |
| Autocomplete first suggestions in the page | 0.8 s, 1 request, 12 items |
| Filtering within loaded records | 0.4 s for 125,000 rows |
| Recently-deleted list | 0.6 s |
| Dashboard totals | instant once records are loaded (computed in the browser) |

The dominant cost is the single `/api/load` response that ships every record to the browser on every sign-in. The page then keeps all of them in memory and renders only a slice.

## What is where
- `server.js` the server. `public/` the pages (`index.html`, `app.js`, `theme.js`, `dark.css` ...). `data/` the moth checklist.
- `supabase/schema.sql` the full public schema (no data), `supabase/restore-stubs.sql` the Supabase-managed objects a plain PostgreSQL restore needs, `supabase/migrations/` the versioned changes with `down/` rollbacks.
- `CLAUDE.md` notes for working on the project. `AUDIT_REPORT.md` what was checked and changed.
- `test/` and `tools/` are optional (checks and the dark-theme generator).
