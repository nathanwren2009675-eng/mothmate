> **Historical.** This report describes the audit done when Phase 2 and Phase 5 were current.
> Later phases (multi-user isolation, authenticator MFA, version history) are described in
> `README.md`, which is the authoritative record. Commit and record-count figures below are
> from that time and are no longer accurate.

# MothMate: audit, implementation and checklist report

Scope: project code and available production rollout checks. The Phase 2 and Phase 5 migrations are applied to production. Phase 5 was backed up, applied transactionally, and its schema/grants were verified. Render now serves commit `2ad2e14`; exact app asset, map library, health endpoint, CSP, and unauthenticated admin-route checks passed. Git history, complete hosting configuration, and live email delivery remain unverified.

## 1. Condition when received
Already good: every record query is limited to the signed-in user (the user id comes from the verified token, never from the browser); forgot-password gives one answer for every address; the Google-link lookup only follows Google hosts; security headers and `no-store` on `/api` were set; record text is escaped before it is shown; there is a confirm window for deletes, an optimistic save with rollback, duplicate warnings, password show/hide, text size, idle sign-out, lists backup, data download and account deletion.

## 2. Findings and what happened to each
| Ref | Sev | Finding | Result |
|---|---|---|---|
| F-01 | HIGH | `/api/auth/reset` accepted any valid session token, so a stolen token could change the password | Fixed: only tokens from a reset email are accepted. Unit-tested; **needs one real reset-email test** (see 6) |
| F-02 | HIGH | `records` RLS was bypassed by the permissive `Allow all access` policy in the captured schema | `supabase-setup.sql` drops that policy. The Phase 2 production migration removed it; production checks confirmed RLS enabled, the permissive policy absent, and unique UUIDs assigned to all 238,452 records. Separate restored-DB checks confirmed owner isolation. |
| F-03 | HIGH | Live-looking Supabase configuration was present in the uploaded `_env` | The exposed database password was rotated. Service-role/anon key rotation and complete Git-history scanning remain unverified; `.gitignore` ignores `.env`. |
| F-04 | MED | Tokens in localStorage + CSP allowed inline scripts | Mitigated: page script moved to `app.js`, CSP now `script-src 'self'`; an injected inline script is blocked (browser-tested). Tokens still in localStorage (DEFERRED, see 5) |
| F-05 | MED | Huge imports could fill server memory | One import at a time per user. Size limits kept so your big imports still work |
| F-06 | MED | Wildcard name search built a regex from user input | Replaced by a linear matcher (same answers on 175,033 random cases; 10,000 worst cases in 2 ms) plus its own rate limit |
| F-07 | MED | Reset emails could be flooded at one address | Max 3 an hour per address, same reply either way. Username timing difference accepted: sign-up already shows "username taken" |
| F-08 | MED | Privacy policy missed iNaturalist/UKMoths, no provider table | Fixed in draft (placeholders remain for you) |
| F-09 | MED | No retention, breach or children wording | Wording added with placeholders. Automatic deletion of inactive accounts NOT built (policy decision for you) |
| F-10 | LOW | No `start` script; two API routes the page never calls | Added `npm start`/`npm test`; unused routes removed |
| F-11 | LOW | No toasts, undo, loading placeholders, offline use, shortcuts | Added and browser-tested |
| F-12 | LOW | If the first load failed, opening All Records replaced the error with "no records" | Fixed: error stays with a Try again button |
| F-13 | LOW | Two form boxes had no accessible name | Fixed |
| F-15 | LOW | Placeholder text and some small text were below the 4.5:1 contrast minimum (as low as 2.5:1); legal-page links 3.5:1 | Fixed: slightly darker placeholder/small-text colours and link colour; the automatic scan now finds none in either theme |
| F-14 | LOW | Chrome notes the Settings password boxes are not inside a `<form>` | Fixed: password-change fields now use a named form with current/new-password autocomplete; browser-tested |

## 3. Changes by file
- `server.js`: items F-01, F-05, F-06, F-07; CSP without inline scripts (+ worker/manifest); privacy and terms served with canonical and share-image tags; `/healthz`; two unused routes removed; `no-cache` for `app.js`, `sw.js`, manifest.
- `public/index.html`: script moved out, Colour theme setting, dark.css and theme.js linked, manifest and icons linked, toast and loading styles, Alt+1..5 hints, help text, two labels.
- `public/app.js` (new): the page's script, plus toasts, Undo, connection warnings, shortcuts, loading placeholders, retry, service-worker registration.
- `public/sw.js`, `manifest.webmanifest`, `icon-180/192/512.png` (new): offline shell and installability; the shell cache version was bumped so updated assets replace stale cached files.
- `public/theme.js`, `dark.css`, `dark-legal.css` (new) and `tools/make-dark.py`: dark mode. The light styles were left as they were (apart from the F-15 colour tweaks); the dark file is generated from them and applies only when the theme is dark.
- `public/privacy.html`, `terms.html`, `404.html`: see F-08/F-09, share tags.
- `package.json`, `supabase-setup.sql`, `CLAUDE.md`, `test/unit.js`, `test/e2e.js`, `test/shots.js`.
No dependency was added to the app. Playwright is only for running `test/e2e.js`.

## 4. Test results (what really ran)
- Unit (`npm test`): wildcard matcher vs old regex (175,033 cases), reset-token rules (8), per-email counter: all pass.
- Browser (`test/e2e.js`, headless Chromium, mock API, same CSP as the server): all checks pass. Coverage includes admin email verification by code or magic link, mobile hamburger navigation, account search/record viewing/export/suspend/reactivate/deletion scheduling, pending-account recovery, deleted-record restore/Undo, CSP, loading and retry, record operations, Settings layout, dashboard labels, offline behavior, responsive widths, and light/dark theme consistency.
- Screens (`test/shots.js`): every screen, including the Admin workspace, delete window, notifications, padlocked form and sign-in page captured in light and dark. The automated visible-text contrast scan enforces 4.5:1 (3:1 for large text) and now passes in both themes.
- The local server starts successfully. Production Phase 2 RLS and UUID invariants were checked; the additive Phase 5 schema is not production-applied. Not rechecked in this pass: live header scan, Lighthouse, controlled load tests, email delivery, logout replay, screen-reader testing, link previews on real platforms.

## 5. Performance (measured, not claimed)
Original page 205,571 bytes (54,339 gzipped). Now `index.html` 72 KB (16,248 gzipped) + `app.js` 141 KB (40,976 gzipped) = 57,224 gzipped in total: no saving in size, but the script is now a separate file that can be revalidated (304) and the CSP is stricter. Existing: compression, `records_user_id_idx`, batch inserts, 5-minute load cache. Controlled synthetic load measurements are recorded in section 12; production database query plans, Core Web Vitals and large-scale concurrency remain unmeasured.

## 6. Remaining work: needs you
1. Rotate Supabase keys (F-03; deferred by you). 2. Test **Forgot password** end to end after deploying (F-01). If a real link is refused, send me the server log line starting "Reset refused". 3. Fill every [BRACKETED] item in privacy/terms; have them reviewed (legal advice). 4. Set `SITE_URL`, `NODE_ENV=production`, `TRUST_PROXY=1` on the host. 5. After deploying, load the site once and hard-refresh (service worker). 6. Search Console, link-preview checks (Facebook/WhatsApp validators), uptime check on `/healthz`. 7. Check git history for keys (`git log -p -S SUPABASE`). 8. Decide inactive-account policy and backup length. 9. Have a second reviewer or tool check the changes (I cannot independently review my own work).

## 7. Checklist: every part of the master prompt
Statuses: IT = implemented and tested; INT = implemented, not fully tested; AIV = already implemented and verified (browser test or code read, stated); NA = not applicable; BL = blocked; DF = deferred.

**Part 1 Method.** Inspect everything: AIV for what was supplied; BL for git history, deployment, DNS, CI, live DB. Assumptions listed in chat. Minimal code and protect existing behaviour: followed (edits patched in place, existing logic kept). Reproducible bug tests: IT for F-06/F-12 (matcher compared with old version; load-failure test). Show your work: yes.

**Part 2 UX.**
| Item | Status |
|---|---|
| Dark/light mode, persistent theme | IT: Settings > Colour theme (Match my device / Light / Dark), remembered, applied before the page draws, covers the sign-in, privacy, terms and 404 pages |
| Language switcher | NA: single-language UK app |
| Back-to-top, reading progress, reading time, table of contents, FAQ, comparison tables, save-for-later, recently viewed, share page, copy buttons | NA: reading-site features; this is a private records tool |
| Keyboard shortcuts | IT (Alt+1..5, announced via `aria-keyshortcuts`) |
| Adjustable text size | AIV (browser test) |
| Password visibility | AIV (browser test) |
| Filters, sorting, search | AIV for per-column search (browser test); sorting AIV by code read |
| Command palette | NA: five tabs |
| Automatic form-progress saving | NA: refresh deliberately clears the form and locks |
| Success notifications, undo | IT |
| Offline access | IT for opening the app offline; saving offline is deliberately not queued, and a warning says so |
| Navigation, active-tab indicator | AIV (browser test) |
| Immediate feedback, duplicate-submit guard | IT for delete; AIV by code read for save (clears at once, rolls back on failure), import and password buttons |
| Skeleton loaders, retry, empty/error states | IT; BlurHash NA (no images) |
| Animation, reduced motion | AIV by code read (global reduced-motion rule covers toasts and placeholders); view transitions, swipe sheets NA |
| Responsive, touch targets, safe areas | IT at 375px (no sideways scroll, buttons at least 32px); toast respects safe-area; other safe areas INT |

**Part 3 Usability.** INT: followed by keeping existing patterns; no formal usability test.

**Part 4 Authentication.** Audit by code read: AIV. Reset-token fix: IT (unit) / INT (live). Secure cookies: DF (tokens in localStorage; moving to HttpOnly cookies is a redesign). Logout invalidates the real session (global sign-out in code): AIV by read, live replay test BL. Password hashing and reset tokens: Supabase's. No passwords or tokens logged: AIV (all console calls read). Enumeration: AIV (forgot generic; sign-up shows username taken by design). The Admin workspace requires stored email-verification proof for each request; code and magic-link paths pass mocked browser tests, while live email delivery and production privilege testing remain unverified. Optional user MFA DF.

**Part 5 Authorisation/IDOR.** Records and site endpoints derive the account from the verified session and apply owner filters: AIV by code read. The Phase 2 production migration removed the permissive records policy; production RLS/UUID invariants were verified, and the isolated restored-DB test passed for anonymous, owner, and different-user claims. Admin routes require role plus MFA proof; SQL RPCs recheck role and refuse self/admin targets. UI/API mocks and isolated SQL checks pass; production privilege testing remains pending.

**Part 6 Database.** Phase 2 `records` RLS and UUID invariants: production-verified. Phase 5 `sites`/RPC changes: production-applied after a verified backup; records count remained 238,452, new `sites` table is empty, RLS is enabled, required RPCs exist, and admin RPC execution is limited to `service_role`. `profiles` RLS and other grants remain migration-defined; no full production policy audit was run in this pass. Service-role key never in browser files: AIV (searched). Least privilege: INT.

**Part 7 Input/injection.** Server validation, parameterised Supabase calls, escaping: AIV by code read; CSP blocks injected scripts: IT. SSRF allow-list: AIV. File uploads: NA (imports are parsed in the browser and sent as JSON). Redirects: AIV (only Google hosts, re-checked each hop).

**Part 8 Abuse.** Global, sign-in, refresh, map and now per-email and per-import limits: INT (unit-tested pieces; not load-tested). Risk scoring/fingerprinting: not built on purpose (spoofable, privacy cost). Duplicate imports are skipped when the database rejects a repeat (handled in the server code; that rule itself is not in the SQL you sent): AIV by read.

**Part 9 Hardening.** Secrets: BL (full Git history and service/anon key rotation not verified; the exposed database password was rotated). Headers: INT (set; no live scan). CORS: AIV (same-origin only). Caching: AIV (`/api` `no-store`, legal pages `no-cache`). DNS, CI/CD, webhooks and source maps: not fully verified. Third-party scripts: none required for the app shell; iNaturalist is a user-triggered data request. Admin controls are MFA-gated, limited to standard accounts, and audited; production email/privilege behavior remains unverified. Non-sequential record UUIDs are production-verified alongside legacy bigint IDs. Logging: AIV.

**Part 10 Privacy.** No analytics or trackers: AIV (CSP, no external scripts), so no consent banner is needed; revisit if you add any. Policy updated, owner details still placeholders: INT. Data minimisation: AIV. Access/export/erasure: AIV (download all records; delete account). Retention: DF (inactive accounts, backups need your decision). Sub-processors: listed. Encryption: TLS (HSTS) AIV; at-rest is Supabase's, BL to confirm. Breach and children wording: drafted, owner to confirm.

**Part 11 Email/SMS/copyright/AI.** NA: no marketing email or SMS (only Supabase's account emails), no shared user content, no AI features.

**Part 12 Link previews.** Home page tags: AIV by read; privacy/terms now have title, description, image, canonical: INT; real-platform previews BL until deployed.

**Part 13 Performance.** Compression, index, batch inserts, caching: AIV. Measured sizes in 5. Query plans, CWV, concurrency and 1,000-user test: BL.

**Part 14 Offline.** IT (see above). Sensitive data is not cached (tested).

**Part 15 Code quality.** Dead routes removed. Linters, Fallow, dependency scans: BL (no internet). Design tokens: AIV (CSS variables exist). Remaining inline `style=` (layout only, no colours): DF.

**Part 16 Tools.** I did not install or run any named tool (no internet; cannot verify they exist or are safe). DF: you decide which to try, and give none of them your keys or production access.

**Part 17 Sessions.** `CLAUDE.md` written: IT (n/a to test). Session close: see section 6.

**Part 18 Launch/SEO.** Titles, descriptions, sitemap, robots, canonical: AIV by read. Search Console, analytics, business profile (NA, not a local business): yours to do. Maintenance plan: patch dependencies monthly, review Supabase access and backups quarterly, re-read privacy.html whenever a service is added.

**Part 19 Testing.** Functional and responsive: see 4. Accessibility: labels, keyboard shortcuts, skip link, alert/status roles INT; automatic text-contrast scan of every screen in both themes IT (none below the minimum); screen-reader and full WCAG audit BL. Security and performance live testing BL.

**Part 20 Errors.** Server never returns stack traces (AIV); page shows errors plainly; failed loads can be retried; non-idempotent actions are never auto-retried: INT.

**Part 21 Process / final independent review.** Phases 1–9 done to the extent stated; phase 10 (independent reviewer) BL: not possible from inside the same session.

**Parts 22–24.** This file is the report and checklist. Nothing is claimed unhackable.

## 8. Continued audit and implementation

- Replaced the CDN-hosted spreadsheet reader with the pinned `read-excel-file` npm package and served it from `/vendor/`.
- Raised the documented runtime requirement to Node 22, matching the installed Supabase SDK.
- Added npm scripts for unit, browser and screenshot tests.
- Added server-side duplicate detection for submitted record batches.
- Added Docker and Docker Compose deployment files.
- Added a production startup warning for unresolved bracketed placeholders in the privacy and terms pages.
- Added unit coverage for allowlisted record fields, user-id ownership, control-character removal, quantity limits, record-group validation and duplicate-key normalization.

Verified locally:
- Unit tests pass.
- Full browser end-to-end suite passes.
- `npm audit --omit=dev` reports zero vulnerabilities.
- The app serves the local spreadsheet reader and `/healthz`.

Still blocked or manual:
- Local restored-DB cross-user/RLS test passed after removing the permissive policy. A live production test still requires deployment and must follow an approved production change.
- Forgot-password/reset replay and session invalidation require real email/session testing.
- DNS, HTTPS, proxy headers, certificate renewal and uptime checks require hosting access. Automated production backup scheduling and retention still need a user decision; a manual logical backup/restore test is recorded below.
- Docker deployment validation remains untested. Docker Desktop was installed and used for an isolated local Supabase PostgreSQL recovery test; the local database was stopped afterward and its data volume retained. The temporary unauthenticated Docker TCP socket was disabled after use.
- Privacy and terms content remains a draft and requires real owner details and legal review.
- Search Console, social-link previews and live platform checks require deployment.

## 9. Phase 1 inspection and performance baseline

Phase 1 baseline: Node.js/Express serves a single-page app; Supabase Auth and Postgres hold accounts and records; the server uses a service-role client and applies verified-user filters to record queries. At baseline, Saved Sites, methods, references, presets and display preferences were stored in per-account browser `localStorage`. Phase 5 migrates sites to account-owned rows while methods, references, presets and display preferences remain browser-local. The bundled taxonomy CSV has 7,166 entries; it is not the user's record dataset.

Lock and Manage behavior inspected:
- Lock All locks eligible non-empty Add Record fields (except quantity); Unlock All unlocks them without clearing values. Locks are memory-only for the current page. Saved-site selection also locks the site, grid reference and vice county.
- The Phase 1 Manage Sites flow edited browser-local entries. The current Phase 5 flow syncs sites to the account, preserves conflicting local copies, and leaves historical record fields intact when a site is renamed or removed. Methods, references and presets remain browser-local.

Timing-only baseline from the user's signed-in local session (125k-record account; no record data was copied into this report):

| Operation | Measured | Notes |
|---|---:|---|
| Cold `/api/load` | 14.47 s | Fresh local Node process; server cache initially empty; fetched the complete account dataset. |
| Warm `/api/load` | 358 ms | Revisit while the server's 5-minute per-account cache was warm. |
| Warm dashboard ready | 1.54 s | From browser navigation to dashboard total becoming available. |
| Open All Records | 38 ms | First view draws 10 rows; the full dataset is already in browser memory. |
| Comment-filter response | 235 ms | Includes the 200 ms debounce; a no-match filter over the loaded records. |
| Dashboard tab re-entry | 52 ms | Warm, in-page navigation. |
| Taxon autocomplete | 1.36 s | From input to suggestion; includes its 250 ms debounce and remote lookup. Exact API-only duration was not captured. |

These are single observations, not statistically repeated benchmarks. Device/network profile was not recorded. No multi-account, concurrent-user, profile, query-plan, or memory measurements were taken. The exact interactive time from submitting login to usable dashboard was not independently timestamped; `/api/load` duration is the defensible cold-start baseline.

Backup/recovery gate: a logical PostgreSQL backup of the production Supabase project was exported as `roles.sql`, `schema.sql` and `data.sql` to a local folder under Documents, outside the repository. These SQL files are plaintext and contain production database data; keep the folder private. The backup was restored successfully to an isolated local Supabase PostgreSQL 17.12 instance. Verification counted 238,452 rows in `public.records` and 1 row in `public.profiles`. Inspection found a permissive `Allow all access` policy on `records`; before removal, an anonymous database role could see all 238,452 rows. After applying the policy drop locally, anonymous visibility was 0, the authenticated owner saw 108,051 rows, and a different user saw 0. The Phase 2 migration was subsequently applied to production and its RLS/UUID invariants were verified. The additive Phase 5 site migration has not been applied to production. The local restore omitted only the `supabase_admin` statement-timeout alteration because Supabase reserves that role; the original backup files were left unchanged. The local stack is stopped and its Docker data volume is retained. The temporary unauthenticated Docker TCP socket was limited to loopback, then disabled and verified closed. This verifies logical database schema and data restoration only; Storage object files and project-level settings are not included.

## 10. Phase 2 account and record safety foundations

- Added a versioned database migration and a matching SQL Editor copy: UUID record identifiers while retaining bigint IDs, record versions, metadata-only audit history, owner-only RLS, recoverable record deletion, account-deletion scheduling/recovery, admin role/MFA-session foundations and an explicit retention RPC.
- Added server endpoints for admin email-code/magic-link sign-in, account deletion recovery, record trash/restore/history, and an opt-in daily retention sweep. Browser tests use a mock API, so they do not prove real Supabase email delivery.
- Added UI for admin email verification, the 30-day account recovery flow, a paginated Recently Deleted view, and UUID-based Undo/restore. The email link callback is challenge-bound and tests cover URL-token cleanup and session storage.
- Unit tests, browser end-to-end tests, and JavaScript syntax checks passed before the Phase 5 work. The Phase 2 migration was applied to production, including the UUID backfill; production checks confirmed RLS, unique UUIDs, required triggers/tables, and valid profile roles. A previously supplied account was provisioned with the admin role after its profile was created. No production retention sweep was run.
- `ENABLE_DATA_RETENTION` remains off unless explicitly set to `true`. Phase 5 was backed up and applied to production on 2026-12-12; no production retention sweep was run.

## 11. Phase 3 taxonomy progress

- The bundled file is a Natural History Museum UK Species Inventory export captured on 2025-09-26 (7,166 name rows). Its source/license/export metadata is recorded in `data/taxonomy-source.json`.
- The existing parser now retains NHM taxon-list keys and NBN taxon-version keys, associates Latin synonyms with accepted names, and displays the matched synonym before the user selects the accepted name. Existing observations are not rewritten.
- Parsing the bundled snapshot yields 2,972 accepted species/taxa with identifiers; 1,098 entries include Latin synonyms. Unit and browser tests cover identifier retention, canonical-name selection and visible synonym matching.
- NHM's dataset metadata identifies `UKSI 20260811a Simplified Copy.xlsx` as a newer resource and lists the dataset as CC BY 4.0. Downloading that workbook returned HTTP 403 in this workspace, so the verified 2025 snapshot remains in use; no external taxonomy was guessed or substituted.
- The user approved proceeding with the existing snapshot and accepting this refresh limitation. Phase 3 search/parser changes are complete against the available dataset; the newer NHM release is not represented.
- The NHM resource is listed at `https://data.nhm.ac.uk/dataset/7b787502-de42-4380-8413-6479a5914301`. Revisit the refresh if the official 20260811a workbook (or an equivalent official export) becomes accessible.

## 12. Phase 4 performance work

- The `/api/load` endpoint now shares an in-progress cold load only among requests for the same account and data version. This prevents simultaneous tabs from multiplying the paginated database reads; cache invalidation after a write makes subsequent requests use a fresh load.
- `npm run test:performance` exercises the real Express/Supabase-client path against an isolated synthetic PostgREST mock with 125,000 rows per account, 1,000-row pages and a simulated 2 ms page delay. One run measured: cold load 1,101 ms / 125 page queries; warm load 481 ms / 0 page queries; three simultaneous cold loads for one account 1,386 ms / 125 page queries total; two simultaneous distinct accounts 1,444 ms / 125 queries each, with up to 9 page queries in flight. The test asserts complete response sizes and that account data is not shared.
- A separate headless Chromium run loaded 125,000 synthetic records (56,882,046-byte JSON response) in 1,465 ms, then filtered to 125 matching records in 271 ms; 125 rows were displayed and there were no JavaScript errors. These are single-run local synthetic measurements, not a production benchmark.
- The previous 14.47-second cold-load figure in section 9 is a one-off measurement from the user's signed-in local session and is not directly comparable to the synthetic mock.
- No production Supabase, restored database contents, or real user records were used. A real database query plan, network/device-controlled repeats, Core Web Vitals, and 1,000-user load test remain unverified and require an appropriate isolated deployment/test environment.

## 13. Dashboard site map

- The map is loaded only after the user chooses **Load site map**. It uses locally served MapLibre GL JS and OpenFreeMap's public Liberty style. The current Phase 5 implementation obtains grouped site counts from an owner-filtered server aggregation, then sends map geometry to the browser; record fields and exact grid references are not sent to the tile provider.
- The map card discloses that tile requests reveal the approximate viewed area and links to OpenFreeMap's privacy policy and terms. OpenFreeMap describes its public service as provided as-is; provider availability and live tile behavior were not tested as production guarantees.
- `npm run test:e2e` uses a mocked style endpoint and verifies no tile requests before opt-in, map rendering and attribution after opt-in, and the hide state. No production data or external map tiles were requested by the test.
- MapLibre GL JS is distributed with its BSD-3-Clause license at `public/licenses/maplibre-gl.txt`.

## 14. Phase 5 account-owned sites and location flow

- Added `supabase/migrations/20261212231500_account_sites_and_atomic_records.sql`, mirrored in `supabase-setup.sql` after normalizing line endings. It adds owner-scoped sites, nullable record links, a 100 m nearby-site function, server-side site aggregation, admin suspension/audit schema, and an atomic/idempotent site-plus-record RPC. Isolated PostgreSQL assertions passed for atomic creation, retry idempotency, aggregation, cross-account site rejection, suspension/reactivation, admin deletion scheduling, audit actor attribution, and self-action rejection. After a fresh private backup, the migration was applied to production in one transaction; table/RPC/RLS/grant checks passed and `records` remained at 238,452 rows.
- Added owner-filtered `/api/sites` CRUD/sync/nearest endpoints, `/api/records/create` atomic creation, and `/api/dashboard/sites` aggregate endpoint. Suspension checks now include `suspended_at`.
- Added a verified-admin workspace for account search, paginated record viewing and active-record export, standard-account suspension/reactivation, and 30-day deletion scheduling. Record reads/exports and account actions are metadata-audited; SQL RPCs reject self/admin targets and record deletion audit entries use the actual admin actor.
- The Add Record flow synchronizes browser-local sites without overwriting server values, retains local conflicts as separate entries, supports user-initiated geolocation and accuracy/error states, and offers add/use-nearby/save-without-site choices. New site and record writes happen in one database transaction.
- The dashboard map now loads grouped site counts from server-side aggregation and presents an accessible text list alongside the map.
- Added responsive hamburger navigation with Settings and list-management actions, removed Settings from the main navigation, and reduced unnecessary example placeholders in Add Record.
- `npm test`, `npm run test:e2e`, and `npm run test:shots` pass after the admin email-link and service-worker cache fixes. Coverage includes Admin workflows, code and magic-link verification, site synchronization, geolocation denial/accuracy warning, atomic create, nearby-site association, save-without-site, map opt-in, desktop and phone menu navigation, and responsive layout. The latest Render release is verified by `/healthz`, the exact deployed `app.js`, and service-worker cache v16. The production Supabase Site URL is `https://mothmate-node.onrender.com`, with an allowed redirect for that domain. Live email delivery and signed-in admin/site workflows remain pending.
