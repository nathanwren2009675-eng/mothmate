// Baseline benchmark for MothMate: a throwaway account holding a large record set,
// measured through the real HTTP routes and the real page in Chromium.
//
//   node test/benchmark.js                 # 125,000 records, expects http://127.0.0.1:3000
//   BASE=https://... node test/benchmark.js
//   BENCH_RECORDS=25000 node test/benchmark.js
//
// Needs .env (Supabase keys + SUPABASE_DB_URL) and Chromium for Playwright. The account
// and every record it holds are removed at the end, including after a failure. Never
// prints keys, emails or passwords. Writes benchmark/baseline.json.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');
const { chromium } = require('playwright');

const BASE = (process.env.BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const N = Number(process.env.BENCH_RECORDS || 125000);
const PASSWORD = 'Benchmark!2026';
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const anon = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });

const TAG = 'bench_' + crypto.randomBytes(4).toString('hex');
const EMAIL = TAG + '@example.invalid';
let userId = null;
const results = { when: new Date().toISOString(), base: BASE, records: N, metrics: {}, notes: [] };

const now = () => Number(process.hrtime.bigint() / 1000n) / 1000;   // ms, monotonic
const round = (ms) => Math.round(ms * 10) / 10;

async function timed(label, fn) {
  const t = now();
  const value = await fn();
  results.metrics[label] = round(now() - t);
  return value;
}

async function cleanup() {
  try {
    if (userId) {
      await pg.query('delete from public.records where user_id = $1', [userId]);
      await pg.query('delete from public.profiles where id = $1', [userId]);
      await admin.auth.admin.deleteUser(userId).catch(() => {});
    }
  } catch (err) { console.error('Cleanup problem:', err.message); }
}

(async () => {
  await pg.connect();
  const before = await pg.query('select count(*)::int n from public.records');

  // ---- throwaway account with a realistic spread of records -------------------
  const { data: created, error: userErr } = await admin.auth.admin.createUser({
    email: EMAIL, password: PASSWORD, email_confirm: true
  });
  if (userErr) throw userErr;
  userId = created.user.id;
  await pg.query(
    'insert into public.profiles (id, username, username_lower, role) values ($1,$2,$3,$4)',
    [userId, TAG, TAG.toLowerCase(), 'user']
  );

  await timed('seed_ms', async () => {
    await pg.query(`
      insert into public.records
        (taxon, common, code, location, grid_reference, vice_county, quantity, stage, date,
         recorder, determiner, method, comment, source, sex, status, reference, record_group,
         user_id, record_uuid, version)
      select t.taxon, t.common, t.code,
             'Site ' || (1 + i % 60),
             'TQ' || lpad(((i * 37) % 90)::text, 2, '0') || lpad(((i * 11) % 90)::text, 2, '0'),
             'VC ' || (1 + i % 30),
             1 + i % 12, 'Adult',
             to_char(date '2016-01-01' + (i % 3300), 'YYYY-MM-DD'),
             'Recorder ' || (1 + i % 8), 'Determiner ' || (1 + i % 5), 'MV light',
             case when i % 50 = 0 then 'Benchmark note ' || i else '' end,
             'Benchmark dataset', 'Not Recorded',
             case when i % 3 = 0 then 'Confirmed' else 'Not recorded' end,
             '', 'Moths',
             $1::uuid, md5(i::text || ($1::uuid)::text)::uuid, 1
      from generate_series(1, $2) i
      join (values
        ${['Noctua pronuba', 'Noctua comes', 'Agrotis exclamationis', 'Agrotis segetum',
           'Autographa gamma', 'Xestia c-nigrum', 'Xestia xanthographa', 'Hoplodrina octogenaria',
           'Mythimna impura', 'Mythimna pallens', 'Cucullia umbratica', 'Eilema lurideola',
           'Opisthograptis luteolata', 'Epirrhoe alternata', 'Ptilodon capucina',
           'Phalera bucephala', 'Smerinthus ocellata', 'Deilephila elpenor'].map((taxon, k) =>
             `(${k}, '${taxon}', '${taxon.split(' ')[0]} common ${k}', '73.${String(k + 1).padStart(3, '0')}')`
           ).join(',\n        ')}
      ) as t(k, taxon, common, code) on (t.k = i % 18)
    `, [userId, N]);
  });

  const seeded = await pg.query('select count(*)::int n from public.records where user_id = $1', [userId]);
  results.records = seeded.rows[0].n;

  // ---- API timings (same routes the page calls) ------------------------------
  const session = await anon().auth.signInWithPassword({ email: EMAIL, password: PASSWORD });
  if (session.error) throw session.error;
  const token = session.data.session.access_token;
  const api = async (p) => {
    const t = now();
    const res = await fetch(BASE + p, { headers: { Authorization: 'Bearer ' + token } });
    const text = await res.text();
    return { ms: round(now() - t), status: res.status, bytes: Buffer.byteLength(text), text };
  };

  const cold = await timed('api_load_cold_ms', () => api('/api/load'));
  results.metrics.api_load_cold_bytes = cold.bytes;
  results.metrics.api_load_cold_status = cold.status;
  const warm = await timed('api_load_warm_ms', () => api('/api/load'));
  results.metrics.api_load_warm_bytes = warm.bytes;

  for (const q of ['noc', 'agrot', 'cucullia']) {
    const r = await timed('api_species_search_ms_' + q, () => api('/api/species-search?q=' + encodeURIComponent(q)));
    results.metrics['api_species_search_hits_' + q] = JSON.parse(r.text || '[]').length;
  }
  await timed('api_deleted_ms', () => api('/api/records/deleted?offset=0'));
  await timed('api_dashboard_sites_ms', () => api('/api/dashboard/sites'));

  // ---- page timings in Chromium ---------------------------------------------
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ viewport: { width: 1365, height: 860 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    const t0 = now();
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#authGate');
    results.metrics.page_signin_screen_ms = round(now() - t0);

    const t1 = now();
    await page.fill('#auth-email', EMAIL);
    await page.fill('#auth-password', PASSWORD);
    await page.click('#authSubmit');
    await page.waitForSelector('#btnAll', { state: 'visible', timeout: 120000 });
    results.metrics.signin_to_usable_ms = round(now() - t1);

    // Records arrive as skeleton rows first; wait for real rows and a settled count.
    const t2 = now();
    await page.waitForFunction((n) =>
      document.querySelectorAll('#allList tr:not(.skel-row)').length > 0 &&
      document.getElementById('matchCount').textContent === String(n),
      N, { timeout: 300000 });
    results.metrics.records_rendered_ms = round(now() - t2);
    results.metrics.records_rendered_from_signin_ms = round(now() - t1);
    results.metrics.rows_in_dom = await page.locator('#allList tr').count();
    results.metrics.heap_mb = await page.evaluate(() =>
      performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null);

    const loadEntry = await page.evaluate(() => {
      const e = performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/load')).pop();
      return e ? { ms: Math.round(e.duration), bytes: e.transferSize || e.encodedBodySize } : null;
    });
    results.metrics.api_load_in_page_ms = loadEntry ? loadEntry.ms : null;
    results.metrics.api_load_in_page_bytes = loadEntry ? loadEntry.bytes : null;

    // Dashboard must show its totals once records are in.
    await page.click('#btnDashboard');
    results.metrics.dashboard_click_to_render_ms = round(await page.evaluate(() => new Promise((resolve) => {
      const t = performance.now();
      const check = () => Number(document.getElementById('totalRecords').textContent.replace(/\D/g, '')) > 0
        ? resolve(performance.now() - t) : requestAnimationFrame(check);
      requestAnimationFrame(check);
    })));
    results.metrics.dashboard_total = await page.locator('#totalRecords').innerText();

    await page.click('#btnAll');
    await page.waitForTimeout(300);
    const filterMs = await page.evaluate(async () => {
      const input = document.getElementById('s-code');
      const count = document.getElementById('matchCount');
      const before = count.textContent;
      const t = performance.now();
      input.value = '73.001';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // The list re-renders on a 200 ms debounce; wait for the count to settle.
      for (let i = 0; i < 600; i++) {
        await new Promise((r) => setTimeout(r, 50));
        if (count.textContent !== before) break;
      }
      return performance.now() - t;
    });
    results.metrics.filter_code_ms = round(filterMs);
    results.metrics.filter_matches = await page.locator('#matchCount').innerText();
    await page.evaluate(() => {
      const input = document.getElementById('s-code');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.waitForTimeout(800);

    // Autocomplete on Add Record: count the lookups it triggers and time the first result.
    let speciesCalls = 0;
    page.on('request', (r) => { if (r.url().includes('/api/species-search')) speciesCalls++; });
    await page.click('#btnAdd');
    const t3 = now();
    await page.fill('#f-taxon', 'Noc');
    await page.waitForSelector('#suggestList:not([hidden]) .sg-item', { timeout: 60000 }).catch(() => {});
    results.metrics.autocomplete_ui_ms = round(now() - t3);
    results.metrics.autocomplete_items = await page.locator('#suggestList .sg-item').count();
    results.metrics.autocomplete_api_calls = speciesCalls;

    await page.fill('#f-taxon', 'Noctua pronuba');
    await page.waitForTimeout(1500);
    results.metrics.autocomplete_api_calls_after_full_name = speciesCalls;

    results.metrics.page_errors = errors.length;
    await ctx.close();
  } finally {
    await browser.close();
  }

  results.db_records_before = before.rows[0].n;
  const after = await pg.query("select count(*)::int n from public.records where user_id <> $1", [userId]);
  results.db_records_other_accounts = after.rows[0].n;

  await cleanup();
  userId = null;
  const gone = await pg.query('select count(*)::int n from public.profiles where username = $1', [TAG]);
  results.cleanup_probe_accounts_left = gone.rows[0].n;

  fs.mkdirSync(path.join(__dirname, '..', 'benchmark'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, '..', 'benchmark', 'baseline.json'), JSON.stringify(results, null, 2));

  console.log('\nBaseline, ' + results.records + ' records in one account:\n');
  for (const [k, v] of Object.entries(results.metrics)) console.log('  ' + k.padEnd(34) + v);
  console.log('\nWrote benchmark/baseline.json');
  await pg.end();
})().catch(async (err) => {
  console.error('BENCHMARK FAILED:', err.message);
  await cleanup();
  await pg.end().catch(() => {});
  process.exit(1);
});
