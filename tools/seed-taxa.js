// Fill the shared taxonomy tables from the UK Species Inventory snapshot in data/.
//
//   node tools/seed-taxa.js            # upsert the reference list and refresh names
//   node tools/seed-taxa.js --dry-run  # parse and report, write nothing
//
// The snapshot is the NHM simplified UKSI export (CC BY 4.0) recorded in
// data/taxonomy-source.json. Re-run this after replacing that file with a newer export.
// Idempotent: species are matched on their stable taxon key, so a re-run updates rather
// than duplicates, and nothing is deleted.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const ROOT = path.join(__dirname, '..');
const CSV = path.join(ROOT, 'data', 'abh_moth_list.csv');
const META = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'taxonomy-source.json'), 'utf8'));
const DRY = process.argv.includes('--dry-run');

function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQuotes = false;
      else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}

// One row per name (Latin, English, synonym), folded into one entry per accepted species.
function fold(rows) {
  const header = rows.shift().map((h) => h.trim().toLowerCase());
  const col = (n) => header.indexOf(n);
  const iKey = col('taxon_list_item_key'), iName = col('item_name'), iLong = col('long_name'),
    iLang = col('language'), iPref = col('preferred_name'), iParent = col('parent'),
    iCode = col('lst_itm_code'), iVersion = col('taxon_version_key'), iAuthority = col('authority');
  const cell = (r, i) => (i === -1 ? '' : String(r[i] || '').trim());
  const recs = rows.map((r) => ({
    key: cell(r, iKey), name: cell(r, iName) || cell(r, iLong), lang: cell(r, iLang).toLowerCase(),
    pref: cell(r, iPref), parent: cell(r, iParent), code: cell(r, iCode),
    version: cell(r, iVersion), authority: cell(r, iAuthority)
  })).filter((r) => r.name && r.key);

  const byKey = new Map(recs.map((r) => [r.key, r]));
  const isLatin = (r) => r.lang.startsWith('l');
  const isEnglish = (r) => r.lang.startsWith('en');
  const species = new Map();      // accepted taxon-list key -> entry
  const synonyms = new Map();     // lower-case synonym -> accepted taxon key

  for (const r of recs) {
    if (!isLatin(r) || r.name.split(/\s+/).length < 2) continue;
    if (r.pref && r.pref !== r.key) {                 // a synonym points at its accepted name
      const accepted = byKey.get(r.pref);
      if (accepted && (!accepted.pref || accepted.pref === accepted.key)) {
        const low = r.name.toLowerCase();
        if (!synonyms.has(low)) synonyms.set(low, accepted.key);
      }
      continue;
    }
    if (species.has(r.key)) continue;
    species.set(r.key, {
      key: r.key,
      taxonKey: r.version || r.key,                   // NBN key when present, else the list key
      scientific: r.name,
      vernacular: '',
      code: r.code,
      authority: r.authority,
      rank: (/subspecies/i.test(r.name) ? 'Subspecies' : 'Species')
    });
  }

  // English names attach to the species they point at, via PREFERRED_NAME or PARENT.
  for (const r of recs) {
    if (!isEnglish(r)) continue;
    const targetKey = r.pref || r.parent;
    const entry = species.get(targetKey) || (byKey.get(targetKey) && species.get(byKey.get(targetKey).key));
    if (entry && !entry.vernacular) entry.vernacular = r.name;
  }

  return { list: [...species.values()], synonyms };
}

(async () => {
  const { list, synonyms } = fold(parseCsv(fs.readFileSync(CSV, 'utf8')));
  const names = [];
  for (const s of list) {
    names.push([s.taxonKey, s.scientific, s.scientific.toLowerCase(), 'scientific']);
    if (s.vernacular) names.push([s.taxonKey, s.vernacular, s.vernacular.toLowerCase(), 'vernacular']);
  }
  const acceptedByListKey = new Map(list.map((s) => [s.key, s.taxonKey]));
  for (const [name, acceptedKey] of synonyms) {
    if (list.some((s) => s.key === acceptedKey)) names.push([acceptedByListKey.get(acceptedKey), name, name, 'synonym']);
  }
  console.log(`${list.length} accepted species, ${names.filter((n) => n[3] === 'vernacular').length} vernacular names, ${names.filter((n) => n[3] === 'synonym').length} synonyms`);
  if (!list.length) throw new Error('The checklist produced no species; refusing to write.');

  if (DRY) { console.log('Dry run: nothing written.'); return; }

  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
  const t = () => Number(process.hrtime.bigint() / 1000000n);
  let phase = t();
  const step = (name) => { console.log(`  ${name}: ${t() - phase} ms`); phase = t(); };

  const tConnect = t();
  await pg.connect();
  console.log(`  connect: ${t() - tConnect} ms`);
  phase = t();
  try {
    await pg.query('BEGIN');
    // A long backfill must fail loudly rather than hang a deploy.
    await pg.query("SET LOCAL statement_timeout = '180s'");
    const source = META.dataset || 'UK Species Inventory';
    const version = (META.localSnapshot && META.localSnapshot.downloadedAt || '').slice(0, 10) || null;
    const url = META.datasetUrl || null;
    const license = META.license || null;
    const attribution = `${source}${version ? ', snapshot ' + version : ''} (${license || 'see source'})`;

    await pg.query(`
      INSERT INTO public.taxa (taxon_key, scientific_name, vernacular, code, rank, group_name,
                               authority, source, source_version, source_url, license, attribution, updated_at)
      SELECT t.taxon_key, t.scientific_name, t.vernacular, t.code, t.rank, 'Moths',
             t.authority, $1, $2, $3, $4, $5, now()
      FROM unnest($6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[]) AS t(taxon_key, scientific_name, vernacular, code, rank, authority)
      ON CONFLICT (taxon_key) DO UPDATE SET
        scientific_name = EXCLUDED.scientific_name,
        vernacular      = COALESCE(NULLIF(EXCLUDED.vernacular, ''), public.taxa.vernacular),
        code            = COALESCE(NULLIF(EXCLUDED.code, ''), public.taxa.code),
        authority       = COALESCE(NULLIF(EXCLUDED.authority, ''), public.taxa.authority),
        source          = EXCLUDED.source,
        source_version  = EXCLUDED.source_version,
        source_url      = EXCLUDED.source_url,
        license         = EXCLUDED.license,
        attribution     = EXCLUDED.attribution,
        updated_at      = now()
    `, [source, version, url, license, attribution,
        list.map((s) => s.taxonKey), list.map((s) => s.scientific), list.map((s) => s.vernacular || ''),
        list.map((s) => s.code || ''), list.map((s) => s.rank), list.map((s) => s.authority || '')]);
    step('taxa upsert');

    // Refresh names for the species just written. Upsert, never delete: an older synonym
    // that has disappeared from a newer export still resolves to the species it belonged to.
    const byTaxonKey = new Map();
    const { rows: idRows } = await pg.query('SELECT id, taxon_key FROM public.taxa');
    for (const row of idRows) byTaxonKey.set(row.taxon_key, row.id);
    step('id lookup');

    const keys = [], kinds = [], values = [], lowers = [];
    for (const [taxonKey, name, lower, kind] of names) {
      const id = byTaxonKey.get(taxonKey);
      if (!id) continue;
      keys.push(id); values.push(name); lowers.push(lower); kinds.push(kind);
    }
    await pg.query(`
      INSERT INTO public.taxon_names (taxon_id, name, name_lower, kind)
      SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[])
      ON CONFLICT (taxon_id, name_lower, kind) DO UPDATE SET name = EXCLUDED.name
    `, [keys, values, lowers, kinds]);
    step(`names insert (${keys.length} rows)`);

    // Link records to the species they name. The function does exact matches only and
    // writes to record_taxa, never to records, so no version or audit row is created.
    const linked = await pg.query('SELECT public.link_record_taxa(NULL) AS n');
    step(`record link (${linked.rows[0].n} rows)`);

    const totals = await pg.query(`SELECT
      (SELECT count(*) FROM public.taxa) taxa,
      (SELECT count(*) FROM public.taxon_names) names,
      (SELECT count(*) FROM public.record_taxa) linked,
      (SELECT count(*) FROM public.records r
        WHERE NOT EXISTS (SELECT 1 FROM public.record_taxa rt WHERE rt.record_id = r.id)) unlinked,
      (SELECT count(*) FROM public.records) records`);
    await pg.query('COMMIT');
    step('commit');
    console.log('Seeded. Totals:', JSON.stringify(totals.rows[0]), 'links written this run:', linked.rows[0].n);
  } catch (err) {
    await pg.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await pg.end();
  }
})().catch((err) => { console.error('SEED FAILED:', err.message); process.exit(1); });
