// Exports all public-table rows to a timestamped SQL file (INSERT statements).
// Read-only against Supabase. No secrets are printed.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

// [table, stable sort column] — page through each table in a fixed order.
// admin_mfa_sessions has no "id" column, and later phases remove the table, so the
// exporter tolerates a missing table instead of failing a whole backup.
const TABLES = [
  ['profiles', 'id'],
  ['records', 'id'],
  ['sites', 'id'],
  ['record_audit', 'id'],
  ['admin_audit', 'id'],
  ['admin_mfa_sessions', 'session_id']
];
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });

function val(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return "'" + v.replace(/'/g, "''") + "'";
  return "'" + JSON.stringify(v).replace(/'/g, "''") + "'::jsonb";
}

(async () => {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const file = path.join(__dirname, `mothmate-${stamp}.sql.gz`);
  const gz = zlib.createGzip();
  const stream = fs.createWriteStream(file, { mode: 0o600 });
  gz.pipe(stream);
  const line = s => gz.write(s + '\n');
  line(`-- MothMate data export ${new Date().toISOString()}`);
  line(`-- Schema: apply supabase/migrations/* then supabase-setup.sql first.`);
  line(`-- WARNING: contains all records and account data. Keep private.`);
  // gzip output: restore with  gunzip -c file.sql.gz | psql <db>
  line('BEGIN;');
  let total = 0;
  for (const [t, orderBy] of TABLES) {
    let rows = [], from = 0;
    for (;;) {
      const { data, error } = await db.from(t).select('*').order(orderBy).range(from, from + 999);
      if (error) {
        const missing = error.code === '42P01' || /does not exist|schema cache/i.test(error.message);
        if (missing) { console.log(`${t}: table not present, skipped`); break; }
        console.error(`export ${t} failed:`, error.message);
        process.exit(1);
      }
      rows = rows.concat(data || []);
      if (!data || data.length < 1000) break;
      from += 1000;
    }
    line(`-- ${t}: ${rows.length} rows`);
    for (const r of rows) {
      const cols = Object.keys(r);
      line(`INSERT INTO public.${t} (${cols.map(c => `"${c}"`).join(',')}) VALUES (${cols.map(c => val(r[c])).join(',')}) ON CONFLICT DO NOTHING;`);
    }
    total += rows.length;
    console.log(`${t}: ${rows.length} rows`);
  }
  line('COMMIT;');
  gz.end();
  await new Promise((res, rej) => { stream.on('finish', res); stream.on('error', rej); });
  console.log(`Backup written: backups/${path.basename(file)} (${total} rows)`);
})().catch(e => { console.error(e.message); process.exit(1); });
