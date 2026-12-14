// Large-upload check against a real database: creates a throwaway account, posts 60,000 records
// in the same 25,000-row chunks the page uses, then checks counts, repeat-safety, site
// derivation and export. The account and every row it made are removed at the end.
//
//   node test/large-upload.js            # expects http://127.0.0.1:3000
//
// Needs the same .env keys as test/features.js. Never prints keys, emails or passwords.
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');
const crypto = require('crypto');

const BASE = (process.env.BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const ROWS = Number(process.env.ROWS || 60000);
const CHUNK = 25000;
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
// A pooled connection sitting idle while a 25,000-row upload runs can be closed by the pooler,
// so each check opens its own short-lived connection instead.
const q = async (sql, params) => {
  const client = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try { return await client.query(sql, params); } finally { await client.end(); }
};

let pass = 0, fail = 0;
const ok = (condition, label, extra = '') => {
  if (condition) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label, extra); }
};
async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json', Origin: BASE } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, data: data || {} };
}

(async () => {
  const stamp = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const email = `probe-large-${stamp}@example.invalid`;
  const password = crypto.randomBytes(18).toString('base64url');
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error('createUser failed: ' + error.message);
  const uid = created.user.id;
  // The app requires a profile row before it will let an account sign in.
  await q('INSERT INTO public.profiles (id, username, username_lower) VALUES ($1, $2, lower($2)) ON CONFLICT DO NOTHING',
    [uid, ('probe_large_' + stamp).slice(0, 40)]);

  try {
    const signin = await call('/api/auth/signin', { method: 'POST', body: { identifier: email, password } });
    if (signin.status !== 200) throw new Error('signin failed ' + signin.status);
    const token = signin.data.access_token;

    // Rows are generated once, so a retry re-sends exactly the same record_uuid values.
    const rows = Array.from({ length: ROWS }, (_, i) => ({
      record_uuid: crypto.randomUUID(),
      taxon: 'Noctua pronuba', common: 'Large Yellow Underwing',
      location: 'Probe site ' + (i % 250), grid_reference: 'TL 3 1', vice_county: 'Hertfordshire',
      quantity: (i % 4) + 1, stage: 'Adult', status: 'Not recorded', sex: '',
      date: '2026-06-' + String((i % 28) + 1).padStart(2, '0'),
      recorder: 'Probe', determiner: 'Probe', method: 'MV light trap',
      comment: '', source: 'large upload probe', reference: '', record_group: 'Moths'
    }));

    let saved = 0, skipped = 0, slowest = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const chunk = rows.slice(i, i + CHUNK);
      const started = Date.now();
      const r = await call('/api/records/batch', { method: 'POST', token, body: { records: chunk } });
      const took = Date.now() - started;
      slowest = Math.max(slowest, took);
      if (r.status !== 200) throw new Error(`chunk ${i / CHUNK} failed: ${r.status} ${JSON.stringify(r.data).slice(0, 200)}`);
      saved += r.data.saved || 0;
      skipped += r.data.skipped || 0;
      console.log(`  chunk ${i / CHUNK + 1}: ${chunk.length} rows in ${took} ms (saved ${r.data.saved}, skipped ${r.data.skipped})`);
    }
    ok(saved === ROWS && skipped === 0, `${ROWS.toLocaleString()} rows stored in chunks of ${CHUNK.toLocaleString()}`, JSON.stringify({ saved, skipped }));
    ok(slowest < 45000, 'no chunk hit the 45 s statement timeout', slowest + ' ms');

    const count = await q('SELECT count(*)::int n FROM public.records WHERE user_id = $1', [uid]);
    ok(count.rows[0].n === ROWS, 'the database holds exactly the number of rows sent', count.rows[0].n);

    // Sending one chunk again must add nothing.
    const again = await call('/api/records/batch', { method: 'POST', token, body: { records: rows.slice(0, CHUNK) } });
    ok(again.status === 200 && again.data.saved === 0 && again.data.skipped === CHUNK,
      're-sending a chunk stores nothing', JSON.stringify(again.data));

    const dup = await q(
      'SELECT count(*)::int n FROM (SELECT record_uuid FROM public.records WHERE user_id = $1 GROUP BY record_uuid HAVING count(*) > 1) d', [uid]);
    ok(dup.rows[0].n === 0, 'no duplicate record_uuid survived', dup.rows[0].n);

    const load = await call('/api/load', { token });
    ok(load.status === 200 && Array.isArray(load.data) && load.data.length === ROWS,
      'the record list returns every row', load.status + ' ' + (Array.isArray(load.data) ? load.data.length : 'not an array'));

    const sites = await call('/api/sites/from-records', { method: 'POST', token, body: {} });
    ok(sites.status === 200 && sites.data.created === 250,
      'sites are derived from the uploaded records', JSON.stringify(sites.data));
    const sitesAgain = await call('/api/sites/from-records', { method: 'POST', token, body: {} });
    ok(sitesAgain.status === 200 && sitesAgain.data.created === 0 && sitesAgain.data.already === 250,
      'deriving sites a second time adds nothing', JSON.stringify(sitesAgain.data));

    const dash = await call('/api/dashboard/sites', { token });
    ok(dash.status === 200, 'the dashboard site figures answer for a large account', dash.status);

    const exp = await call('/api/account/export', { token });
    ok(exp.status === 200, 'the account export answers for a large account', exp.status);
  } finally {
    await admin.auth.admin.deleteUser(uid);
    const left = await q('SELECT count(*)::int n FROM public.records WHERE user_id = $1', [uid]);
    ok(left.rows[0].n === 0, 'deleting the probe account removed every uploaded row', left.rows[0].n);
  }

  console.log(fail ? `${fail} FAILED, ${pass} passed` : `ALL ${pass} LARGE-UPLOAD CHECKS PASSED`);
  process.exitCode = fail ? 1 : 0;
})().catch(err => { console.error('FAILED:', err.message); process.exitCode = 1; });
