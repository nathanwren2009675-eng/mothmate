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
    npm test
    npm run test:e2e
    npm run test:shots
    npm run test:performance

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
- Audit history keeps actor, timestamp, action and changed field names (not prior field contents) for up to one year, including after account deletion.
- Account deletion is scheduled for 30 days. Sign in and choose **Restore my account** before the recovery period ends.
- Admins must be explicitly assigned the `admin` profile role after the migration is applied and the account exists. In the Supabase SQL Editor, replace the placeholder and run `UPDATE public.profiles AS p SET role = 'admin' FROM auth.users AS u WHERE p.id = u.id AND lower(u.email) = lower('ACCOUNT_EMAIL_HERE');`; confirm exactly one row changed. There is no route in the app that creates the first admin.
- Admin sign-in uses an authenticator app (TOTP), not email: password, then a 6-digit code. Admins are asked to enrol the first time they sign in; after that the code is required on every sign-in. Sensitive actions ask for a fresh code within a 5-minute window. See *Phase 6* below.
- The retention worker is disabled unless `ENABLE_DATA_RETENTION=true` is set in the server environment. It sweeps expired record and audit data. Account deletion is purged separately by `purge_expired_private_data()`, which runs at startup and at most once a day, so a sleeping host still catches up.
- The bundled UKSI list is a 2025-09-26 snapshot. A newer NHM resource (`UKSI 20260811a`) was identified, but its file could not be downloaded from this workspace (HTTP 403); no newer taxonomy has been substituted.
- The dashboard site map uses a locally served MapLibre GL JS library and loads OpenFreeMap tiles only after the user chooses **Load site map**. Tile requests reveal the approximate viewed area; provider privacy and terms are linked beside the map.

## Phase 5 account-owned sites
- `supabase/migrations/20261212231500_account_sites_and_atomic_records.sql` adds owner-scoped sites, record links, a 100 m nearby-site lookup and an atomic record/site creation function. It also exposes a server-side aggregated site summary for the dashboard map. `supabase-setup.sql` contains the same SQL for the Supabase SQL Editor.
- Browser-saved sites are merged into the signed-in account without replacing server values. Conflicts are kept as separate browser-only entries; local copies remain available in the browser until resolved.
- **Use my location** requests geolocation only after a click. Location is converted to an OS grid reference; approximate device accuracy is shown, and poor accuracy requires confirmation before saving. New site and record creation share one database transaction. A record can still be saved without a site.
- The Phase 5 migration and its SQL Editor copy passed an isolated PostgreSQL fixture, including atomic creation/retry, aggregation, cross-account site ownership, and admin RPC checks. It was then applied transactionally to production after a verified private database backup; the production record count remained 238,452.
- The Admin workspace is available only to admins with a verified authenticator code for the current session. It can search accounts, view and export active records (including site coordinates and grid references), suspend/reactivate accounts, promote/demote, send a password reset, revoke sessions, and schedule deletion. Every admin action is server-authorized and logged as metadata (actor, target, action, field names/IDs or counts — never record contents or credentials). There is no admin route that edits or deletes a user's records. Admin deletion uses the existing 30-day recovery window, and the last admin cannot be demoted or deleted.

## Phase 6 multi-user isolation, authenticator MFA and admin controls
- Migration: `supabase/migrations/20261213190000_totp_admin_sessions_and_purge.sql`; the same statements are appended to `supabase-setup.sql`. Re-running is safe.
- **Ownership.** Every record, site, bulk update, export, cache key and background query is scoped to the account in the bearer token. The server uses its service-role client with an explicit `user_id` filter, and row-level security is kept as defence in depth. Account IDs sent by a browser are never trusted. Shared taxonomic data lives in `data/` and is never touched by account deletion.
- **Account controls.** Users can change their password, export everything they own (records and sites), enable/disable an authenticator app, list active sessions (browser, last seen, whether a code was used) and sign out other devices, and start or cancel their own deletion.
- **Deletion and retention.** Deleting an account soft-deletes its records immediately and blocks sign-in, while keeping everything recoverable for 30 days; the owner can reverse it by signing in. `purge_expired_private_data()` then removes the auth user and, by cascade, the profile, sites and records. Audit rows keep actor, target, action and field names only — no contents or credentials — and survive account deletion so the record of admin action remains.
- **Backups.** Take a verified `pg_dump` before schema or data changes (see `backups/`). Backups contain private data, so they are stored outside the public repository and copies older than the retention period should be destroyed; a deleted account can otherwise persist inside an old dump. The 30-day window is therefore applied to the live database, and old backups must not be restored after a purge except to recover from a wider failure.
- **Admin limits.** Admins cannot see passwords, tokens or MFA secrets; cannot edit or delete individual records; cannot change their own role; and cannot demote or delete the last remaining admin (enforced by a deferred constraint trigger, so two simultaneous demotions cannot leave zero admins).
- **Email.** Admin sign-in does not use email. Admin-triggered password resets do: they go through Supabase's built-in sender, which is rate-limited and currently returns `sent=false` for ordinary addresses. Connect a custom SMTP provider in Supabase Auth before relying on reset mail; every attempt is logged either way.
- **Tests.** `test/security.js` creates throwaway accounts and exercises the real HTTP routes: cross-account reads/edits/deletes, bulk updates, cache isolation, privilege escalation, admin view/export logging, re-confirmation, suspension, promotion/demotion, the last-admin race, session revocation, password-reset logging, and the 30-day deletion/recovery/purge. `npm test` covers unit tests. `npm run test:e2e` predates the authenticator flow and has not been updated.

## What is where
- `server.js` the server. `public/` the pages (`index.html`, `app.js`, `theme.js`, `dark.css` ...). `data/` the moth checklist.
- `CLAUDE.md` notes for working on the project. `AUDIT_REPORT.md` what was checked and changed.
- `test/` and `tools/` are optional (checks and the dark-theme generator).
