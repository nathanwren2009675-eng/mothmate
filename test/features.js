// Integration checks against a running MothMate: real HTTP routes, real tokens,
// throwaway accounts that are deleted afterwards. Covers the import, optimistic
// concurrency and version-history paths, plus cross-account isolation of them.
//
//   node test/features.js                 # expects http://127.0.0.1:3000
//   BASE=https://... node test/features.js
//
// Needs SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY and SUPABASE_DB_URL
// in .env. Never prints keys, emails or passwords.
require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');
const crypto = require('crypto');

const BASE = (process.env.BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const anon = () => createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });
const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });

let pass = 0, fail = 0;
function ok(condition, label, extra = '') {
  if (condition) { pass++; console.log('  PASS', label); }
  else { fail++; console.log('  FAIL', label, extra); }
}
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

const made = [];              // auth user ids to remove at the end
async function makeUser(label) {
  const stamp = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
  const email = `probe-${label}-${stamp}@example.invalid`;
  const password = crypto.randomBytes(18).toString('base64url');
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error('createUser failed: ' + error.message);
  const id = data.user.id;
  made.push(id);
  const username = `probe_${label}_${stamp}`.slice(0, 40);
  await pg.query('INSERT INTO public.profiles (id, username, username_lower) VALUES ($1, $2, lower($2)) ON CONFLICT DO NOTHING',
    [id, username]);
  const client = anon();
  const signIn = await client.auth.signInWithPassword({ email, password });
  if (signIn.error) throw new Error('signIn failed: ' + signIn.error.message);
  return { id, token: signIn.data.session.access_token, email, password };
}

function record(uuid, taxon) {
  return {
    record_uuid: uuid, taxon, common: 'Probe', location: 'Probe site',
    grid_reference: 'TL1234', vice_county: 'Probe', quantity: 1, stage: 'Adult',
    date: '01/06/2026', recorder: 'Probe', determiner: '', method: '', comment: '',
    source: 'integration probe', sex: '', status: '', reference: '', record_group: 'Moths'
  };
}

(async () => {
  await pg.connect();
  console.log('MothMate feature checks against', BASE);
  const A = await makeUser('a');
  const B = await makeUser('b');
  const uuid = crypto.randomUUID();

  // --- coming back after a long break --------------------------------------
  // Regression: signing in used to leave the idle clock where it was, so the first request
  // after signing in was refused as idle and the page signed the user straight out again.
  {
    await pg.query('UPDATE public.profiles SET last_seen_at = now() - interval \'2 hours\' WHERE id = $1', [A.id]);
    const again = await call('/api/auth/signin', {
      method: 'POST', body: { identifier: A.email, password: A.password }
    });
    ok(again.status === 200 && Boolean(again.data.access_token),
      'sign-in: a password sign-in after a long break is accepted', again.status);
    if (again.data.access_token) {
      const me = await call('/api/auth/me', { token: again.data.access_token });
      ok(me.status === 200, 'sign-in: the first request after signing in is not refused as idle', me.status + ' ' + (me.data.code || ''));
    }
  }

  // --- shared reference list -------------------------------------------------
  // The search now reads taxa/taxon_names, so these prove the app is actually using the
  // seeded reference rather than only the CSV that ships with it.
  let r = await call('/api/species-search?q=' + encodeURIComponent('Noctua pronuba'), { token: A.token });
  const exact = (r.data || [])[0] || {};
  ok(r.status === 200 && String(exact.taxon).toLowerCase() === 'noctua pronuba',
    'species search finds an exact scientific name in the reference list', JSON.stringify(exact));
  ok(exact.taxonId && exact.code, 'the hit carries the stable key and checklist number',
    JSON.stringify({ taxonId: exact.taxonId, code: exact.code }));

  r = await call('/api/species-search?q=' + encodeURIComponent('Large Yellow Underwing'), { token: A.token });
  const byEnglish = (r.data || []).find(x => String(x.taxon).toLowerCase() === 'noctua pronuba');
  ok(r.status === 200 && byEnglish && String(byEnglish.matchedSynonym) === ''
    && String(byEnglish.vernacular).toLowerCase() === 'large yellow underwing',
    'species search finds a species by its English name', JSON.stringify(byEnglish || {}));

  r = await call('/api/species-search?q=' + encodeURIComponent('73.342'), { token: A.token });
  ok(r.status === 200 && (r.data || []).some(x => String(x.taxon).toLowerCase() === 'noctua pronuba'),
    'species search finds a species by its checklist number', JSON.stringify(r.data));

  r = await call('/api/species-search?q=' + encodeURIComponent('%'), { token: A.token });
  ok(r.status === 200 && Array.isArray(r.data) && r.data.length === 0,
    'a wildcard character is searched literally, not as a pattern', JSON.stringify(r.data));

  r = await call('/api/species-search?q=' + encodeURIComponent('zzzz not a moth'), { token: A.token });
  ok(r.status === 200 && Array.isArray(r.data) && r.data.length === 0,
    'species search returns nothing for text that is not a name', JSON.stringify(r.data));

  // --- import ---------------------------------------------------------------
  r = await call('/api/records/batch', { method: 'POST', token: A.token, body: { records: [record(uuid, 'Probe moth')] } });
  ok(r.status === 200 && r.data.saved === 1 && r.data.skipped === 0, 'import stores a new record', JSON.stringify(r.data));

  r = await call('/api/records/batch', { method: 'POST', token: A.token, body: { records: [record(uuid, 'Probe moth')] } });
  ok(r.status === 200 && r.data.saved === 0 && r.data.skipped === 1, 'repeating the same import stores nothing', JSON.stringify(r.data));

  // An invalid client-supplied UUID is replaced with a fresh one (not trusted, not fatal),
  // which is what keeps retries idempotent.
  r = await call('/api/records/batch', { method: 'POST', token: A.token, body: { records: [record('not-a-uuid', 'Replacement probe')] } });
  ok(r.status === 200 && r.data.saved === 1, 'an invalid record UUID is replaced, not trusted', r.status + ' ' + JSON.stringify(r.data));

  // --- load & version -------------------------------------------------------
  r = await call('/api/load', { token: A.token });
  const loaded = (r.data || []).find(x => x.record_uuid === uuid);
  ok(r.status === 200 && loaded && loaded.version === 1, 'record loads with version 1', JSON.stringify(loaded && loaded.version));

  const id = loaded && loaded.id;
  r = await call('/api/records/' + id, { method: 'PATCH', token: A.token, body: { taxon: 'Probe moth edited', expectedVersion: 1 } });
  ok(r.status === 200 && r.data.version === 2, 'edit with the current version succeeds', JSON.stringify(r.data));

  r = await call('/api/records/' + id, { method: 'PATCH', token: A.token, body: { taxon: 'Stale write', expectedVersion: 1 } });
  ok(r.status === 409 && r.data.conflict === true, 'edit with a stale version is refused (409)', r.status + ' ' + JSON.stringify(r.data));

  r = await call('/api/records/' + uuid + '/versions', { token: A.token });
  const versions = r.data.versions || [];
  ok(r.status === 200 && versions.length === 1 && versions[0].values.taxon === 'Probe moth',
    'version history holds the previous value', JSON.stringify(versions.map(v => v.values.taxon)));

  r = await call('/api/records/' + uuid + '/versions/' + versions[0].id + '/revert',
    { method: 'POST', token: A.token, body: { expectedVersion: 2 } });
  ok(r.status === 200 && r.data.version === 3, 'restoring an old version succeeds', JSON.stringify(r.data));

  r = await call('/api/load', { token: A.token });
  const reverted = (r.data || []).find(x => x.record_uuid === uuid);
  ok(reverted && reverted.taxon === 'Probe moth', 'restored values are visible', reverted && reverted.taxon);

  // --- isolation ------------------------------------------------------------
  r = await call('/api/records/' + uuid + '/versions', { token: B.token });
  ok(r.status === 200 && (r.data.versions || []).length === 0, 'another account sees no version history', JSON.stringify(r.data));

  r = await call('/api/records/' + uuid + '/versions/' + versions[0].id + '/revert', { method: 'POST', token: B.token, body: {} });
  ok(r.status === 404, 'another account cannot restore a version', r.status + ' ' + JSON.stringify(r.data));

  r = await call('/api/records/' + id, { method: 'PATCH', token: B.token, body: { taxon: 'Hijack' } });
  ok(r.status === 404, 'another account cannot edit the record', r.status + ' ' + JSON.stringify(r.data));

  r = await call('/api/records/' + uuid + '/versions', { token: 'not-a-token' });
  ok(r.status === 401, 'version history needs a signed-in account', r.status + ' ' + JSON.stringify(r.data));

  // --- cleanup --------------------------------------------------------------
  for (const uid of made) await admin.auth.admin.deleteUser(uid);
  const left = await pg.query('SELECT count(*)::int n FROM public.records WHERE record_uuid = $1', [uuid]);
  ok(left.rows[0].n === 0, 'deleting the probe account removed its records', left.rows[0].n);

  await pg.end();
  console.log(fail ? `${fail} FAILED, ${pass} passed` : `ALL ${pass} FEATURE CHECKS PASSED`);
  process.exit(fail ? 1 : 0);
})().catch(async err => {
  console.error('Feature checks could not run:', err.message);
  try { for (const uid of made) await admin.auth.admin.deleteUser(uid); } catch {}
  try { await pg.end(); } catch {}
  process.exit(1);
});
