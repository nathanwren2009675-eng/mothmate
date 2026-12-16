# MothMate: notes for the next session

Private biological recording app (moths, plants, other wildlife). Node/Express server + one-page app, Supabase for sign-in and data.

## Run and test
- `npm install`, then `node server.js` (http://localhost:3000). Needs `.env` with `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `data/abh_moth_list.csv`. `.env` is never committed; there is no `.env.example`.
- `node test/benchmark.js` measures a 125,000-record throwaway account end to end and writes `benchmark/baseline.json`. Use it before and after any performance change; never quote numbers it did not produce.
- `npm test` runs the unit tests (wildcard matcher, reset-token check, per-email counter, shared-load cache).
- `node test/security.js` and `node test/features.js` create throwaway accounts in the configured project and exercise real routes (isolation, admin controls, versioning, imports). `node test/browser.js` clicks through sign-in, import, edit and version restore in Chromium. All three need `.env` and remove their probe accounts afterwards.
- `test/e2e.js` drives the page in headless Chromium against a mock API (needs `npm i -D playwright` and `npx playwright install chromium`; set `CHROME_PATH` to use a browser you already have). It covers TOTP sign-in/enrolment, records, styling, Settings, themes, and offline behavior.
- `test/shots.js` screenshots every screen in light and dark and lists any text with too little contrast (target: none).

## Layout
- `server.js`: all routes. Records and account-owned sites live in Supabase tables `records` and `sites`; the server uses the service-role key and always filters by `req.user.id`. Usernames in `profiles`.
- `public/index.html` (markup + CSS) and `public/app.js` (all page code). The page has NO inline script: the CSP allows only `script-src 'self'`. New code goes in `app.js`; never add inline `<script>` or `onclick=`.
- Page layout: every page opens with `<header class="page-head">` (title, optional `.page-lede`, optional `.page-tools` for that page's own controls) and a rule. One `h1` in the header holds the product name; page titles are `h2`. Settings uses divider-separated sections, not cards. Keep new pages to this pattern.
- Colour: `public/theme.js` owns every colour. Four seeds (primary, secondary, tertiary, accent) are turned into all the inks, lines, washes and fills in OKLCH, corrected to 4.5:1, and written onto `:root` before paint. Settings > Colour theme chooses a preset or a custom palette. Do not add a colour literal to a rule; add a token in `theme.js` (both modes) and a fallback in `:root`. The fallbacks in `:root` must be literals, never `var()` pointing at the same name, or the page loses its colours when the script fails.
- Type: `--font-ui` / `--font-code` and the `--step-*` golden-ratio scale in `:root`. Controls keep `--tap-min` (44px) regardless of the ratio.
- Dark theme: `public/theme.js` (tiny file in `<head>` that sets `data-theme` before the page draws; remembers Match my device / Light / Dark) and `public/dark.css` / `dark-legal.css`. **The dark CSS is generated**: after changing any colour in the page's `<style>`, run `python3 tools/make-dark.py public/index.html public/dark.css` (and `... public/privacy.html public/dark-legal.css` for the legal pages). Never edit the dark files by hand; special cases go in `EXTRA` inside `tools/make-dark.py`. Then run `test/shots.js` and look at the screens.
- `public/sw.js`: offline shell only. It must never cache `/api/` (records are private). When the shell changes, bump `CACHE` here **and** `app.js?v=` in `index.html` together, or browsers keep the old script.
- `public/privacy.html`, `terms.html`: drafts with [BRACKETED] placeholders the owner must fill in.
- `CHECKLIST.md`: pre-launch build, security, accessibility and performance checklist, limited to what applies to MothMate. Ticked items were seen in the code on 16 Dec 2026, not tested there.
- `supabase/schema.sql`: full public schema for a fresh database; `supabase/restore-stubs.sql` adds the Supabase-managed `auth` objects a plain restore needs; `supabase/migrations/` holds the versioned changes with matching `down/` rollbacks. `supabase-setup.sql` is the SQL Editor copy of every phase and is safe to re-run.
- `supabase/migrations/20261212231500_account_sites_and_atomic_records.sql`: Phase 5 schema for account-owned sites, 100 m nearby lookup, aggregated dashboard map data, and atomic site + record creation. Scratch-tested; do not assume production has it until explicitly applied.

## Rules that matter
- Never trust ids or user ids from the browser; derive the user from the verified token.
- `/api/auth/reset` only accepts tokens that came from a reset email (checks the token's `amr` sign-in methods). If genuine reset links are refused, read the server log line "Reset refused" and adjust `RESET_METHODS`.
- Rate limits are in memory per process; with more than one server instance they need a shared store.
- Imports: one at a time per user; up to 500,000 rows / 100 MB; each request is written atomically by `import_records()`. The page sends 25,000-row chunks, so a large file can be partly saved if a later chunk fails — say so rather than reporting success.
- Browser sites are merged into account-owned sites at sign-in. Keep local-only conflict copies visible and do not overwrite server values during migration.
- Geolocation is user initiated, uses the browser permission prompt, and must not be sent to a third-party geocoder. Preserve the 100 m nearby-site threshold and atomic record/site save flow.
- Admin routes require a verified admin role in an authenticator (aal2) session. Sensitive actions (promote, demote, suspend, delete, password reset) also need a code confirmed within `ADMIN_RECONFIRM_TTL_MS` (5 minutes). Keep cross-account record viewing/export, suspension, reactivation and scheduled deletion behind that check; the SQL admin RPCs also reject self/admin targets and write metadata-only audit events.
- Record edits send `expectedVersion`; a mismatch returns `409` rather than overwriting. Keep that check on any new write path.
- `recorder` and `determiner` are required on a new record but stay optional when editing a record (often imported) that has neither. Do not tighten that, or a save would need a made-up name.
- `record_versions` holds prior values, readable by the owner only. Never expose it to admins or include values in `record_audit`.
- Keep privacy.html in step with every outside service the app talks to.

## Deferred (decided not to do yet)
Cookie-based sessions (tokens are in localStorage, CSP mitigates), inactive-account deletion (owner policy decision), moving remaining inline `style=` to classes so `style-src` can drop `'unsafe-inline'`.

## Before ending a session
List what was changed and tested, what failed, what is unfinished, and the next task. Remove nothing without asking.

## NBN Exchange export (Dec 2026)
- Settings > Your data > File format now has a third option: NBN Exchange (.csv). The column list is `NBN_COLUMNS` in `public/app.js`; change it there if a recorder's import rejects the file. Method, reference and status are folded into Comment, since the format has no columns for them. Dates are ISO; `record_uuid` is the RecordKey, so a resent file updates rather than duplicates. Covered by `npm test`.

## Per-account settings (Dec 2026)
- Saved lists and view choices (`SYNCED_SETTINGS` in `public/app.js`: prefs, methods, references, presets, sorts, analysis group, dashboard and map choices, exact names, export format) live on the account in `public.account_settings` (service-role only, one JSON row per account) through `GET/PUT /api/settings`. The server validates and clips every field in `cleanSettings`; add new keys there before adding them to `SYNCED_SETTINGS`.
- The per-account browser copy under `mothmate.u.<id>.*` is only a cache. On load `syncSettingsFromAccount()` uploads local settings if the account has none, otherwise adopts the account copy and reloads once (guarded by a fingerprint in `sessionStorage`); edits push with a 500 ms debounce, retry after 15 s or on `online`, and sign-out flushes a pending save before `clearAuth()` clears all `mothmate.u.<id>.*` keys.
- Sites and themes keep their own account stores; padlocks are never saved.
