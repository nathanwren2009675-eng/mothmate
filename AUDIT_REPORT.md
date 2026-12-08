# MothMate: audit, implementation and checklist report

Scope: the project files you uploaded (server, page, privacy/terms/404, SQL, package files, `_env`, checklist CSV). Not available to me: your live site, Supabase project, git history, DNS, hosting and any internet access from my workspace. Anything that needed those is marked BLOCKED, never guessed.

## 1. Condition when received
Already good: every record query is limited to the signed-in user (the user id comes from the verified token, never from the browser); forgot-password gives one answer for every address; the Google-link lookup only follows Google hosts; security headers and `no-store` on `/api` were set; record text is escaped before it is shown; there is a confirm window for deletes, an optimistic save with rollback, duplicate warnings, password show/hide, text size, idle sign-out, lists backup, data download and account deletion.

## 2. Findings and what happened to each
| Ref | Sev | Finding | Result |
|---|---|---|---|
| F-01 | HIGH | `/api/auth/reset` accepted any valid session token, so a stolen token could change the password | Fixed: only tokens from a reset email are accepted. Unit-tested; **needs one real reset-email test** (see 6) |
| F-02 | HIGH | Row-level security unknown | `records` already protected (RLS on, no policies). `profiles` fixed in `supabase-setup.sql`, **you must run it** |
| F-03 | HIGH | Live-looking keys were in the uploaded `_env` | **You must rotate** the Supabase service-role and anon keys. `.gitignore` does ignore `.env`. Git history not seen (BLOCKED) |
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
- Browser (`test/e2e.js`, headless Chromium, mock API, same CSP as the server): all checks pass. Coverage includes sign-in, CSP, loading and retry, record operations, Add Record field styling, Settings layout and password form, dashboard labels, offline behavior, responsive widths, and light/dark theme consistency.
- Screens (`test/shots.js`): every screen, the delete window, notifications, a padlocked form and the sign-in page captured in light and dark and checked by eye; the automatic contrast scan of all visible text finds none below 4.5:1 (3:1 for large text) in either theme.
- The local server starts successfully. Not rechecked in this pass: `npm audit`, live header scan, Lighthouse, load tests (13.9), real Supabase checks (cross-user access, logout invalidation, RLS), screen-reader testing, link previews on real platforms.

## 5. Performance (measured, not claimed)
Original page 205,571 bytes (54,339 gzipped). Now `index.html` 72 KB (16,248 gzipped) + `app.js` 141 KB (40,976 gzipped) = 57,224 gzipped in total: no saving in size, but the script is now a separate file that can be revalidated (304) and the CSP is stricter. Existing: compression, `records_user_id_idx`, batch inserts, 5-minute load cache. Not measured: query times, Core Web Vitals, concurrency.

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

**Part 4 Authentication.** Audit by code read: AIV. Reset-token fix: IT (unit) / INT (live). Secure cookies: DF (tokens in localStorage; moving to HttpOnly cookies is a redesign). Logout invalidates the real session (global sign-out in code): AIV by read, live replay test BL. Password hashing and reset tokens: Supabase's. No passwords or tokens logged: AIV (all console calls read). Enumeration: AIV (forgot generic; sign-up shows username taken by design). MFA: NA for admins (no admin area); optional user MFA DF.

**Part 5 Authorisation/IDOR.** Every records endpoint filters on the verified user: AIV by code read. Live cross-user tests BL. No admin routes.

**Part 6 Database.** `records` RLS: AIV; `profiles` RLS: INT (run SQL). Service-role key never in browser files: AIV (searched). Least privilege: INT.

**Part 7 Input/injection.** Server validation, parameterised Supabase calls, escaping: AIV by code read; CSP blocks injected scripts: IT. SSRF allow-list: AIV. File uploads: NA (imports are parsed in the browser and sent as JSON). Redirects: AIV (only Google hosts, re-checked each hop).

**Part 8 Abuse.** Global, sign-in, refresh, map and now per-email and per-import limits: INT (unit-tested pieces; not load-tested). Risk scoring/fingerprinting: not built on purpose (spoofable, privacy cost). Duplicate imports are skipped when the database rejects a repeat (handled in the server code; that rule itself is not in the SQL you sent): AIV by read.

**Part 9 Hardening.** Secrets: BL (history), rotate keys. Headers: INT (set; no live scan). CORS: AIV (same-origin only). Caching: AIV (`/api` `no-store`, legal pages `no-cache`). DNS, CI/CD, webhooks, source maps, third-party scripts, SRI, admin: NA/BL as no such parts were supplied (no build step, no external scripts; iNaturalist is a data request only). Non-sequential ids: BL (table definition not supplied). Logging: AIV.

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
- Live Supabase cross-user/RLS tests require a deployed Supabase project and credentials.
- Forgot-password/reset replay and session invalidation require real email/session testing.
- DNS, HTTPS, proxy headers, certificate renewal, backups and uptime require hosting access.
- Docker validation was not possible because Docker is unavailable in this environment.
- Privacy and terms content remains a draft and requires real owner details and legal review.
- Search Console, social-link previews and live platform checks require deployment.
