# MothMate pre-launch checklist

Built from the website building, security and design research on 16 December 2026, limited to what applies to MothMate (Express server, Supabase auth and database, one-page app with service worker and MapLibre).

Ticks mean the item was done and checked in the code, with unit tests, or in headless Chromium on 16 December 2026. Unticked items are open, need a production environment, a human check, or a browser test that hasn't been run.

## Build, dependencies and deploy

- [x] Lockfile committed, Node version pinned in `engines`.
- [x] Dependabot alerts configured in `.github/dependabot.yml` (weekly, npm and GitHub Actions).
- [x] Browser libraries are self-hosted, and script CSP is `'self'` only.
- [x] Backup actions pinned to full commit SHAs (`checkout` v4.4.0, `upload-artifact` v4.6.2) and the job limited to `contents: read`.
- [ ] Confirm `TRUST_PROXY` and `SITE_URL` are set in production. Rate limits, the HTTPS redirect, reset links and the origin check all depend on them.
- [ ] Confirm preview builds are access-controlled and don't expose live account data.
- [x] HTTPS redirect, HSTS, nosniff, referrer policy, CSP and frame denial are set.
- [x] Backup retention matches the 30-day account purge: workflow artifacts now kept 30 days (`retention-days: 30`), README and `backup.sh` comments updated. The workflow notes its last run was green on 15 Dec 2026.
- [ ] Dumps are not encrypted; they rely on the repository staying private. Add encryption before upload if that isn't acceptable. Also fill `[NUMBER OF DAYS, from your Supabase plan]` in `privacy.html`.

## Security for MothMate's features

- [x] Accounts and data are scoped by the bearer token, with RLS as defence in depth.
- [x] Admin routes need a verified authenticator code and recent re-verification. Last-admin protection is enforced in the database.
- [x] Origin check on browser write requests, plus per-IP limits on sign-in, admin and general API traffic.
- [ ] The rate limiter is in memory, so it only works per server process. That's fine while MothMate runs as one process; if it ever runs more than one instance, move limits to a shared store or the host's edge.
- [x] Batch import is one-at-a-time per account, now limited to 6 requests per 15 minutes per account, with a 5-minute timeout (`IMPORT_TIMEOUT_MS`) that answers 503 and frees the slot. Retrying is safe because `record_uuid` clashes are skipped. Checked with a logic test and `npm test`.
- [x] Decided: `style-src 'unsafe-inline'` stays. Inline style attributes are used in `index.html` and generated in `app.js` (bar widths, map legend swatches, saved-theme colours), so removing it would break the page. `script-src` remains `'self'` only.
- [x] Slow requests and 5xx responses log method, path, status, duration and account ID, with no bodies, tokens or coordinates.
- [x] The service worker never caches `/api/` and its cache version moves with the app version.
- [x] Signing out and switching accounts clears memory as well as storage: `clearAuth()` removes the user's `mothmate.u.<id>.*` keys (including the theme first-paint copy), then `location.reload()` drops records and map objects. Saved lists and display choices now live on the account (`account_settings` via `/api/settings`), so signing back in restores them from the server. Checked by the browser tests (sign-out keys cleared, other account untouched, second device adopts).
- [x] No site names, grid references or searches go to OpenFreeMap or iNaturalist. Checked in the code: iNaturalist receives only the scientific name, and OpenFreeMap gets style and tile requests from MapLibre.
- [ ] Fill the `[BRACKETED]` placeholders in `public/privacy.html` (7) and `public/terms.html` (4). Signup consent points at drafts.

## Accessibility and usability

- [x] `lang="en-GB"`, zoom allowed, skip link present, focus styles defined, labels on the sign-in and record fields, autocomplete tokens on sign-in and MFA, reduced-motion rules in CSS and JS.
- [x] The theme engine corrects generated colours to 4.5:1, and `test/shots.js` flags low-contrast text. Keep that test for saved custom palettes and dark mode.
- [x] Do a keyboard pass on the record form, dialogs, map and theme editor. Fixed the custom Tab handler in `app.js`, which skipped the calendar button, sent focus onto the hidden `#datePicker`, and trapped Tab on the last field by trying to reach the closed site dialog. Checked in Chromium: Tab walks the visible fields, the hidden picker is skipped, Tab leaves Save and Clear correctly, and Shift+Tab stops at the first field. Modals close on Escape, keep Tab inside and return focus to the opener. The theme editor tabs in visual order with a 3px ring, nothing covered, and Enter applies a preset. A human pass with a real keyboard and screen reader still recommended before launch.
- [x] Check error handling on the record form. The form uses `novalidate` and checks fields itself: missing taxon, date, recorder or determiner, and a quantity that isn't a whole number of 0 or more, give a message beside the field tied with `aria-invalid` and `aria-describedby`, plus a summary at the top that takes focus. Summary links move focus to the field without changing the URL hash, typing clears that field's error, and the Today/Yesterday chips and date picker clear the date error. Entered answers are kept and Save isn't disabled. Checked in Chromium and `test/e2e.js`.
- [x] Give the map a non-visual route to the same information. The map is a named region with its legend described, and the site or first-record summary now lists every entry behind a Show all toggle, with buttons that open the matching records. Checked in Chromium and `test/e2e.js`.
- [x] Test 200% text and 320px width on the record form, records list and dashboard, and check text-spacing overrides don't clip. Fixed the sort bar not wrapping, which caused sideways scrolling on All Records at 320px with the overrides. Checked in headless Chromium at 320px and 640px (200% of 1280px), plain and with the 1.5 line-height, 0.12em letter-spacing and 0.16em word-spacing overrides: no sideways scroll or clipped text on Dashboard, Add Record, All Records, Settings or the sign-in gate.
- [x] Keep touch targets at 44px on row actions, map controls and icon-only buttons. On touch devices (`pointer: coarse`), standard buttons (`btn-primary`, `btn-secondary`, `btn-danger`, `btn-ghost`, `.seg`), chips, toolbar buttons, theme-save and saved-theme buttons, summary rows and top-site rows now have a 44px minimum height, along with the earlier row actions and map controls. Checked in touch-emulated Chromium at 390px on Dashboard, Add Record, All Records, Analysis and Settings: only inline links inside sentences remain under 44px, and WCAG 2.5.8 exempts those. Inputs and native dropdowns stay at 38px to keep the e2e style contract.
- [x] Bulk delete asks for the record count first, and account deletion has a 30-day recovery window.
- [ ] Run `test/shots.js`, then do one screen-reader check of sign-in, adding a record and browsing the list before launch. `test/shots.js` ran in headless Chromium on 16 Dec: 0 low-contrast text items on every light and dark screen. The screen-reader check still needs a person.

## Performance and mobile

- [ ] Measure Core Web Vitals on a mid-range phone: LCP at 2.5s or less, INP at 200ms or less, CLS at 0.1 or less, at the 75th percentile. The baseline shows a 125,000-record account pulling 68.5 MB, with a 14.2s cold load. Fix the single `/api/load` response or set a clear limit on account size before mobile users hit it. Suggested first step: have `/api/load` return only the newest 10,000 to 20,000 records and page older ones through the existing `/api/records` route, rather than sending every record on sign-in.

## Doesn't apply to MothMate

Static host choice, static site generator versus framework, form-handling services, file-upload storage (Excel parsing is in the browser), marketing tags, CAPTCHA accessibility, carousels, hamburger menus and infinite scroll.
