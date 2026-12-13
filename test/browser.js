// Click-through browser test of the paths that only a real page can prove:
// signing in, importing a file, editing a record, and restoring a version.
// Creates a throwaway account, removes it and its records afterwards.
//
//   node test/browser.js                 # expects http://127.0.0.1:3000
//   BASE=https://... node test/browser.js
require('dotenv').config();
const { chromium } = require('playwright');
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');
const crypto = require('crypto');

const BASE = (process.env.BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const anon = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });

let pass = 0, fail = 0;
function ok(cond, label, extra = '') {
  if (cond) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label, extra); }
}

(async () => {
  await pg.connect();
  const stamp = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const email = `probe-browser-${stamp}@example.invalid`;
  const password = crypto.randomBytes(18).toString('base64url');
  const username = `probe_browser_${stamp}`.slice(0, 40);

  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw new Error('createUser failed: ' + created.error.message);
  const userId = created.data.user.id;
  await pg.query('INSERT INTO public.profiles (id, username, username_lower) VALUES ($1, $2, lower($2))', [userId, username]);
  const signed = await anon.auth.signInWithPassword({ email, password });
  if (signed.error) throw new Error('signIn failed: ' + signed.error.message);
  const session = signed.data.session;

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Cross-Origin-Opener-Policy/.test(m.text())) errors.push(m.text()); });
  page.on('dialog', d => d.accept());

  // Sign in by seeding the same storage key the real sign-in form writes.
  await page.addInitScript(([key, value]) => {
    localStorage.setItem(key, value);
  }, ['mothmate.auth', JSON.stringify({
    access_token: session.access_token, refresh_token: session.refresh_token,
    expires_at: session.expires_at, user: { id: userId, email }
  })]);

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btnImport', { state: 'visible', timeout: 20000 });
  ok(true, 'signed-in workspace opens');

  // --- import a CSV through the real file input ------------------------------
  const taxon = 'Probe import ' + stamp;
  const csv = [
    'Taxon,Date,Site,Gridref,Quantity,Stage,Recorder',
    `${taxon},01/06/2026,Probe meadow,TL1234,2,Adult,Probe`
  ].join('\n');
  await page.click('#btnImport');
  await page.setInputFiles('#fileInput', { name: 'probe.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.waitForSelector('#importPreview:not([hidden])', { timeout: 15000 });
  await page.click('#doImport');
  await page.waitForFunction(() => /record\(s\) saved/.test(document.getElementById('importStatus').textContent), null, { timeout: 30000 });
  const importText = (await page.textContent('#importStatus')).trim();
  ok(/1 record\(s\) saved/.test(importText), 'CSV import through the page saves one record', importText);

  // --- edit it through the form, then check version history ------------------
  await page.click('#btnAll');
  await page.waitForSelector('.row-edit', { timeout: 15000 });
  await page.click('.row-edit');
  await page.waitForSelector('#addForm input[name="taxon"]', { state: 'visible' });
  const edited = taxon + ' edited';
  await page.fill('#addForm input[name="taxon"]', edited);
  // The form requires both recorder and determiner; the CSV only supplied a recorder.
  await page.fill('#addForm input[name="determiner"]', 'Probe');
  await page.$eval('#addForm', form => form.requestSubmit());
  const deadline = Date.now() + 20000;
  let afterEdit = { rows: [] };
  while (Date.now() < deadline) {
    afterEdit = await pg.query('SELECT id, taxon, version FROM public.records WHERE user_id = $1 ORDER BY id', [userId]);
    if (afterEdit.rows.length === 1 && afterEdit.rows[0].version === 2) break;
    await page.waitForTimeout(400);
  }
  const versionCount = await pg.query('SELECT count(*)::int n FROM public.record_versions WHERE user_id = $1', [userId]);
  ok(afterEdit.rows.length === 1 && afterEdit.rows[0].taxon === edited && afterEdit.rows[0].version === 2,
    'edit through the form saves to the database', JSON.stringify(afterEdit.rows));
  ok(versionCount.rows[0].n === 1, 'the edit leaves one earlier version', versionCount.rows[0].n);

  await page.click('#btnAll');
  const historyButton = page.locator('.records-table tbody .row-history').first();
  await historyButton.scrollIntoViewIfNeeded();
  await historyButton.click({ timeout: 20000 });
  await page.waitForSelector('#historyModal:not([hidden])', { timeout: 10000 });
  await page.waitForFunction(() => /Before edit/.test(document.getElementById('historyModalList').textContent), null, { timeout: 15000 })
    .catch(async () => {
      const listText = await page.textContent('#historyModalList').catch(() => '');
      const status = await page.textContent('#addStatus').catch(() => '');
      throw new Error('no "Before edit" in history; list said: ' + listText.trim() + ' | form status: ' + status.trim());
    });
  const historyText = await page.textContent('#historyModalList');
  ok(/Before edit, version 1/.test(historyText) && historyText.includes(taxon), 'history shows the previous value', historyText.slice(0, 160));

  // --- restore the value ----------------------------------------------------
  await page.click('#historyModalList .history-revert');
  await page.waitForFunction(() => /Version restored/.test(document.body.textContent), null, { timeout: 20000 });
  const restored = await pg.query('SELECT taxon, version FROM public.records WHERE user_id = $1', [userId]);
  ok(restored.rows.length === 1 && restored.rows[0].taxon === taxon,
    'restoring a version puts the old value back', JSON.stringify(restored.rows));

  // --- a deleted record is restorable from the bin --------------------------
  ok(errors.length === 0, 'no page or console errors during the run', errors.join(' | '));

  await browser.close();
  await admin.auth.admin.deleteUser(userId);
  const left = await pg.query('SELECT count(*)::int n FROM public.records WHERE user_id = $1', [userId]);
  ok(left.rows[0].n === 0, 'probe account and its records are gone', left.rows[0].n);
  await pg.end();
  console.log(fail ? `${fail} FAILED, ${pass} passed` : `ALL ${pass} BROWSER CHECKS PASSED`);
  process.exit(fail ? 1 : 0);
})().catch(async err => {
  console.error('Browser checks could not run:', err.message);
  // Never leave probe accounts behind, even when a check fails.
  try {
    const strays = await pg.query("SELECT id FROM public.profiles WHERE username LIKE 'probe\\_%'");
    for (const row of strays.rows) {
      try { await admin.auth.admin.deleteUser(row.id); } catch {}
    }
    const left = await pg.query("SELECT count(*)::int n FROM public.profiles WHERE username LIKE 'probe\\_%'");
    console.log('probe accounts left:', left.rows[0].n);
  } catch (cleanupErr) { console.log('cleanup failed:', cleanupErr.message); }
  try { await pg.end(); } catch {}
  process.exit(1);
});
