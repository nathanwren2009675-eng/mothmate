# MothMate: setup

## First time (or on a new computer)
1. Install Node.js 22 or newer from nodejs.org.
2. Check `.env` (it sits next to `server.js`). It needs your three Supabase lines. If it is missing, copy `.env.example` to `.env` and fill them in.
3. The checklist file is already in `data/abh_moth_list.csv`.
4. In Supabase > SQL Editor, paste and run `supabase-setup.sql` (safe to run again).
5. In a terminal in this folder, run once:  `npm install`   (downloads the packages into `node_modules`, which is not included in the zip)

## Every time
    npm start
Then open http://localhost:3000   (Ctrl+C in the terminal stops it).

## Tests
    npm test
    npm run test:e2e
    npm run test:shots

The browser suites need Playwright: `npm install`, `npx playwright install chromium`.

## Docker
Create `.env`, then run:

    docker compose up --build

The app listens on port 3000. Supabase remains an external managed database; do not expose its service-role key in any browser file or Docker build argument.

## Going live (for example behind Cloudflare)
- In `.env`, remove the `#` from the three lines at the bottom (`NODE_ENV`, `SITE_URL`, `TRUST_PROXY`) and put your real address in `SITE_URL`.
- Add the same address in Supabase > Authentication > URL configuration.
- Fill in every [BRACKETED] item in `public/privacy.html` and `public/terms.html`.

## What is where
- `server.js` the server. `public/` the pages (`index.html`, `app.js`, `theme.js`, `dark.css` ...). `data/` the moth checklist.
- `CLAUDE.md` notes for working on the project. `AUDIT_REPORT.md` what was checked and changed.
- `test/` and `tools/` are optional (checks and the dark-theme generator).
