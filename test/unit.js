const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');   // works whether the file has Windows or Unix line endings
const grab = (startRe, endMarker) => { const i = src.search(startRe); if (i < 0) throw new Error('missing ' + startRe); const j = src.indexOf(endMarker, i); return src.slice(i, j + endMarker.length); };
const wildSrc = grab(/function wildMatch/, '\n}\n');
const amrSrc = grab(/const RESET_METHODS/, 'return methods.length > 0 && methods.every(m => RESET_METHODS.has(m));\n}\n');
const cntSrc = grab(/function makeCounter/, '\n}\n');
const cleanSrc = src.slice(src.indexOf('const TEXT_FIELDS'), src.indexOf('const validIds'));
const recordIdSrc = grab(/function normalizeRecordId/, '\n}\n');
const csvSrc = grab(/function parseCsv/, '\n}\n');
const recorderSrc = grab(/function parseRecorderFormat/, '\n}\n');
const searchAbhSrc = grab(/function searchAbh/, '\n}\n');
const sharedLoadSrc = grab(/function getSharedLoad/, '\n}\n');
const mod = new Function(wildSrc + amrSrc + cntSrc + cleanSrc + recordIdSrc + csvSrc + recorderSrc + searchAbhSrc +
  '; return { wildMatch, signInMethods, isResetToken, makeCounter, cleanRecord, normalizeRecordId, parseCsv, parseRecorderFormat };')();
const pwSrc = src.slice(src.indexOf('const COMMON_PASSWORDS'), src.indexOf('const USERNAME_RE'));
const pw = new Function(pwSrc + '; return passwordProblem;')();
const getSharedLoad = new Function('loadInFlight', sharedLoadSrc + '; return getSharedLoad;')(new Map());
const mapGuardStart = src.indexOf('const MAP_GOOGLE_DOMAINS');
const mapGuardEnd = src.indexOf("\n\napp.get('/api/resolve-map'", mapGuardStart);
if (mapGuardStart < 0 || mapGuardEnd < 0) throw new Error('missing Google Maps URL guard');
const isAllowedGoogleMapsUrl = new Function(src.slice(mapGuardStart, mapGuardEnd) + '; return isAllowedGoogleMapsUrl;')();
let fail = 0; const ok = (c, m) => { if (!c) { fail++; console.log('FAIL', m); } };

// 1. wildcard matcher must give the same answers as the old regular-expression version
const oldTest = q => { const re = new RegExp('^' + q.split('*').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'); return s => re.test(s); };
const alpha = 'ab c'; const rnd = (n, chars) => Array.from({ length: Math.floor(Math.random() * n) }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
let cmp = 0;
for (let i = 0; i < 200000; i++) {
  const q = rnd(8, alpha + '**'), s = rnd(12, alpha);
  if (q.length < 1) continue;
  const a = oldTest(q)(s), b = mod.wildMatch(q.split('*'), s);
  cmp++; if (a !== b) { ok(false, `wild mismatch q=${JSON.stringify(q)} s=${JSON.stringify(s)} old=${a} new=${b}`); break; }
}
console.log('wildMatch compared with old regex on', cmp, 'random cases');
// worst case that used to be risky: many wildcards against a long name
const t0 = Date.now(); const parts = ('a*'.repeat(38) + 'z').split('*'); for (let i = 0; i < 10000; i++) mod.wildMatch(parts, 'a'.repeat(60)); 
console.log('10,000 worst-case wildcard matches took', Date.now() - t0, 'ms'); ok(Date.now() - t0 < 500, 'wildMatch too slow');

// 2. reset-token check
const jwt = claims => 'x.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.y';
ok(!mod.isResetToken(jwt({ amr: [{ method: 'password', timestamp: 1 }] })), 'password token must be refused');
ok(!mod.isResetToken(jwt({ amr: [{ method: 'otp' }, { method: 'password' }] })), 'mixed token must be refused');
ok(!mod.isResetToken(jwt({})), 'token with no amr must be refused');
ok(!mod.isResetToken('garbage'), 'garbage refused');
ok(!mod.isResetToken(jwt({ amr: [{ method: 'oauth' }] })), 'oauth refused');
ok(mod.isResetToken(jwt({ amr: [{ method: 'recovery' }] })), 'recovery accepted');
ok(mod.isResetToken(jwt({ amr: [{ method: 'otp' }] })), 'otp accepted');
ok(mod.isResetToken(jwt({ amr: ['magiclink'] })), 'plain-string amr accepted');

// 3. Google Maps SSRF guard accepts only known Google Maps hosts over HTTPS.
ok(isAllowedGoogleMapsUrl(new URL('https://maps.google.co.uk/maps?q=London')), 'Google UK Maps host accepted');
ok(isAllowedGoogleMapsUrl(new URL('https://www.google.com/maps?q=London')), 'Google Maps host accepted');
ok(isAllowedGoogleMapsUrl(new URL('https://maps.app.goo.gl/example')), 'Google Maps short link accepted');
ok(!isAllowedGoogleMapsUrl(new URL('https://google.x.co/maps')), 'attacker-owned google.x.co host refused');
ok(!isAllowedGoogleMapsUrl(new URL('https://maps.google.com.attacker.test/maps')), 'Google hostname suffix spoof refused');
ok(!isAllowedGoogleMapsUrl(new URL('https://google.com:8443/maps')), 'non-standard HTTPS port refused');
ok(!isAllowedGoogleMapsUrl(new URL('http://google.com/maps')), 'plain HTTP Google link refused');

// 4. per-email counter
const c = mod.makeCounter(3, 60000); const r = [1, 2, 3, 4, 5].map(() => c('a@b.c')); 
ok(JSON.stringify(r) === '[true,true,true,false,false]', 'counter limit'); ok(c('other@b.c') === true, 'counter is per key');

// 5. bigint record IDs arrive as either numbers or decimal strings.
ok(mod.normalizeRecordId(123) === '123', 'safe numeric record id is normalized');
ok(mod.normalizeRecordId('12345678901234567890') === '12345678901234567890', 'large bigint string stays exact');
ok(mod.normalizeRecordId(Number.MAX_SAFE_INTEGER + 1) === null, 'unsafe numeric record id is refused');
ok(mod.normalizeRecordId('1;delete') === null, 'non-decimal record id is refused');

// 6. UKSI accepted names retain source identifiers and resolve Latin synonyms to canonical names.
const taxonHeaders = ['taxon_list_item_key', 'item_name', 'long_name', 'language', 'preferred_name', 'parent', 'lst_itm_code', 'attribute', 'taxon_version_key'];
const taxonRows = [
  ['100', 'Noctua pronuba', '', 'la', '100', '', '73.342', '', 'NBNSYS0001'],
  ['101', 'Noctua oldname', '', 'la', '100', '', '', '', 'NBNSYS0002'],
  ['102', 'Large Yellow Underwing', '', 'en', '100', '100', '', '', 'NBNSYS0003']
];
const taxa = mod.parseRecorderFormat(taxonRows.map(row => {
  const aligned = new Array(13).fill('');
  const indexes = { taxon_list_item_key: 11, item_name: 3, long_name: 5, language: 4, preferred_name: 9, parent: 8, lst_itm_code: 6, attribute: 1, taxon_version_key: 12 };
  taxonHeaders.forEach((header, i) => { aligned[indexes[header]] = row[i]; });
  return aligned;
}), ['_id','attribute','authority','item_name','language','long_name','lst_itm_code','note','parent','preferred_name','sort_code','taxon_list_item_key','taxon_version_key']);
ok(taxa.length === 1 && taxa[0].taxon === 'Noctua pronuba', 'synonym is linked to the accepted taxon');
ok(taxa[0].taxonId === 'NBNSYS0001' && taxa[0].taxonListItemKey === '100', 'UKSI and NBN taxon identifiers are retained');
ok(taxa[0].synonyms.includes('Noctua oldname') && taxa[0].vernacular === 'Large Yellow Underwing',
  'canonical entry retains Latin synonyms and linked vernacular');
const searchTaxa = new Function('abhList', searchAbhSrc + '; return q => searchAbh(q, 20);')(taxa);
const synonymHit = searchTaxa('Noctua oldname')[0];
ok(synonymHit && synonymHit.taxon === 'Noctua pronuba' && synonymHit.matchedSynonym === 'Noctua oldname',
  'synonym search suggests the accepted name and discloses the matched synonym');
const catalogRows = mod.parseCsv(fs.readFileSync(require('path').join(__dirname, '..', 'data', 'abh_moth_list.csv'), 'utf8'));
const catalog = mod.parseRecorderFormat(catalogRows.slice(1), catalogRows[0].map(cell => cell.trim().toLowerCase()));
const catalogSearch = new Function('abhList', searchAbhSrc + '; return q => searchAbh(q, 20);')(catalog);
const realSynonymHit = catalogSearch('Antispila pfeifferella')[0];
ok(catalog.length > 2000 && catalog.every(entry => entry.taxonId && entry.taxonListItemKey),
  'bundled UKSI catalog parses accepted names with stable identifiers');
ok(realSynonymHit && realSynonymHit.taxon === 'Antispila metallella' &&
  realSynonymHit.matchedSynonym === 'Antispila pfeifferella',
  'bundled UKSI synonym resolves to its accepted name');

// 7. record cleaning is allowlisted, scoped to the verified user, and strips unsafe control characters.
const cleaned = mod.cleanRecord({
  id: 'browser-id',
  user_id: 'attacker-id',
  taxon: 'Noctua\u0000 pronuba',
  quantity: '-20',
  record_group: 'administrator',
  comment: 'x'.repeat(5000)
}, 'verified-user-id');
ok(cleaned.user_id === 'verified-user-id', 'server owns user_id');
ok(cleaned.id === undefined, 'browser id is ignored');
ok(cleaned.taxon === 'Noctua pronuba', 'control characters are removed');
ok(cleaned.quantity === 0, 'invalid or negative quantity stays 0');
ok(cleaned.record_group === 'Moths', 'invalid record group is rejected');
ok(cleaned.comment.length === 4000, 'long text is bounded');
ok(mod.cleanRecord({ quantity: '1,234' }, 'verified-user-id').quantity === 1234, 'thousands commas in quantity are stripped');
ok(mod.cleanRecord({ quantity: ' 2,000 ' }, 'verified-user-id').quantity === 2000, 'spaces and commas in quantity are stripped');

// 7b. password rules: length, common passwords, and your own email or username.
ok(pw('short') !== null, 'password under 8 characters refused');
ok(pw('x'.repeat(201)) !== null, 'password over 200 characters refused');
ok(pw('password') !== null && pw('Password123') !== null && pw('PASSWORD') !== null, 'common passwords refused whatever the case');
ok(pw('aaaaaaaa') !== null, 'one repeated character refused');
ok(pw('secret123') === null, 'an ordinary password is accepted');
ok(pw('my-address-9', { email: 'my.address@example.com' }) === null, 'dots in an email address are fine');
ok(pw('happy-my.address-9', { email: 'my.address@example.com' }) !== null, 'password containing the email local part refused');
ok(pw('xx-moth-tester-9', { username: 'moth-tester' }) !== null, 'password containing the username refused');
ok(pw('happy-my_address-9') === null, 'email check only applies when an email is given');

// 9. NBN Exchange export: fixed column order, ISO dates, quoting, no invented values
const appSrc = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
const nbnStart = appSrc.indexOf('const NBN_COLUMNS');
const nbnEnd = appSrc.indexOf('function exportFile()', nbnStart);
if (nbnStart < 0 || nbnEnd < 0) throw new Error('missing NBN export block in public/app.js');
const nbn = new Function('parseDateParts', 'pad2', 'qtyOf',
  appSrc.slice(nbnStart, nbnEnd) + '; return { NBN_COLUMNS, nbnHead, nbnLine, nbnRow };')(
  v => (/^\d{2}\/\d{2}\/\d{4}$/.test(String(v)) ? { d: 3, m: 3, y: 2025 } : null),
  n => String(n).padStart(2, '0'),
  r => (parseInt(r.quantity, 10) > 0 ? parseInt(r.quantity, 10) : 0));
ok(nbn.nbnHead() === 'RecordKey,Taxon,Common_Name,Taxon_Group,Site_Name,Grid_Reference,Vice_County,Latitude,Longitude,' +
  'Date,Recorded_By,Determiner,Life_Stage,Sex,Quantity,Comment,Record_Source', 'NBN header has the expected columns in order');
const full = { record_uuid: 'u1', taxon: 'Abraxas grossulariata', common: 'Mottled Beauty', location: 'Garden',
  grid_reference: 'SU1234', vice_county: 'Hampshire', site_latitude: 51.05, site_longitude: -1.3,
  date: '03/03/2025', recorder: 'A Recorder', stage: 'Adult', sex: 'Female', quantity: '2', method: 'MV light trap' };
ok(nbn.nbnLine(full) === 'u1,Abraxas grossulariata,Mottled Beauty,Moths,Garden,SU1234,Hampshire,51.05,-1.3,' +
  '2025-03-03,A Recorder,,Adult,Female,2,Method: MV light trap,MothMate',
  'NBN row maps fields, writes an ISO date and puts method in the notes');
const odd = nbn.nbnRow({ record_uuid: 'u2', taxon: 'A "quoted", taxon', date: '', stage: 'Not recorded',
  sex: 'Not Recorded', quantity: '', comment: 'line one\r\nline two' });
ok(odd[9] === '' && odd[12] === '' && odd[13] === '' && odd[14] === 0,
  'NBN leaves an unknown date, stage, sex and quantity empty rather than inventing values');
const oddLine = nbn.nbnLine({ taxon: 'A "quoted", taxon', comment: 'line one\r\nline two' });
ok(oddLine.includes('"A ""quoted"", taxon"') && oddLine.includes('"line one\r\nline two"'),
  'NBN quotes commas, quotes and line breaks');

// settings validator: the real /api/settings checking code, pulled out of server.js
// GROUPS is declared once, further down server.js than the settings validators that use it, so
// the line is lifted from the real source and put in front of the slice.
const settingsSrc = src.match(/^const GROUPS = .*$/m)[0] + '\n' +
  src.slice(src.indexOf('const SETTINGS_SORT_FIELDS'), src.indexOf('async function accountSettings'));
if (!settingsSrc) throw new Error('missing settings validator');
const settingsMod = new Function(settingsSrc + '; return { cleanSettings, cleanPresetSettings };')();
{
  const good = settingsMod.cleanSettings({
    methods: [' MV ', 'MV', '', 7, 'Actinic'],
    references: ['Book', 'Book', 'Guide'],
    presets: [
      { id: 'p1', name: ' Night ', method: 'MV', site: 'Wood', recorder: 'A', determiner: 'B', sex: 'Female',
        stage: 'Adult', status: 'Confirmed', date: 'yesterday', extra: 'drop' },
      { id: 'bad id!', name: 'Bad' },
      { id: 'p2', name: 'Day', date: 'whenever' }
    ],
    prefs: { group: 'Plants', recorder: ' A ', determiner: 'B', method: 'MV', density: 'compact', size: 'xlarge', idle: 60 },
    sort: { field: 'taxon', dir: 'asc' },
    siteSort: { field: 'count', dir: 'desc' },
    analysisGroup: 'Plants', dashGroup: 'Other wildlife', dashMetric: 'species', dashSpeciesMetric: 'records',
    mapMode: 'first', exportFormat: 'csv', exactNames: false,
    unknownKey: 'ignored'
  });
  const v = good.value || {};
  ok(!good.error && v.methods.join(',') === 'MV,Actinic' && v.references.join(',') === 'Book,Guide',
    'settings: lists trim, drop non-strings and remove duplicates');
  ok(v.presets && v.presets.length === 2 && v.presets[0].name === 'Night' && v.presets[0].date === 'yesterday' &&
    !('extra' in v.presets[0]) && v.presets[1].date === 'today',
    'settings: presets are cleaned, unknown fields dropped and a bad date falls back to today');
  ok(v.prefs && v.prefs.group === 'Plants' && v.prefs.recorder === 'A' && v.prefs.density === 'compact' &&
    v.prefs.size === 'xlarge' && !('idle' in v.prefs),
    'settings: defaults are normalised and the old per-device idle choice is dropped');
  ok(v.sort && v.sort.field === 'taxon' && v.sort.dir === 'asc' && v.siteSort && v.siteSort.field === 'count' &&
    v.siteSort.dir === 'desc', 'settings: sort choices are kept when valid');
  ok(v.analysisGroup === 'Plants' && v.dashGroup === 'Other wildlife' && v.dashMetric === 'species' &&
    v.dashSpeciesMetric === 'records' && v.mapMode === 'first' && v.exportFormat === 'csv' && v.exactNames === false,
    'settings: every view choice is accepted when valid');
  ok(!('unknownKey' in v), 'settings: unknown keys are dropped');

  const badInputs = [
    ['null', null], ['an array', []], ['a non-array methods list', { methods: 'MV' }],
    ['a non-array references list', { references: {} }], ['a non-array presets list', { presets: {} }],
    ['non-object defaults', { prefs: [] }], ['a bad sort field', { sort: { field: 'password', dir: 'asc' } }],
    ['a bad sort direction', { sort: { field: 'date', dir: 'up' } }],
    ['a bad site sort', { siteSort: { field: 'date', dir: 'asc' } }],
    ['a bad analysis group', { analysisGroup: 'Birds' }], ['a non-string dashboard group', { dashGroup: 3 }],
    ['a bad dashboard metric', { dashMetric: 'nope' }],
    ['a bad species metric', { dashSpeciesMetric: 'species' }], ['a bad map mode', { mapMode: 'heat' }],
    ['a bad export format', { exportFormat: 'xlsx' }], ['a non-boolean exact-name choice', { exactNames: 'yes' }]
  ];
  for (const [label, input] of badInputs) ok(Boolean(settingsMod.cleanSettings(input).error), 'settings: rejects ' + label);

  const fb = settingsMod.cleanSettings({ prefs: { group: 'Birds', density: 'tight', size: 'giant', idle: 3600 } }).value;
  ok(fb.prefs.group === 'Moths' && fb.prefs.density === 'comfortable' && fb.prefs.size === 'normal' && !('idle' in fb.prefs),
    'settings: invalid preference values fall back to defaults');
  ok(!('idle' in settingsMod.cleanSettings({ prefs: { idle: '0' } }).value.prefs),
    'settings: an idle choice is never stored, so a stale "never" cannot survive a save');
  ok(settingsSrc.includes("id, username, role, deletion_requested_at, suspended_at, last_seen_at") === false &&
    src.includes("const PROFILE_COLS = 'id, username, role, deletion_requested_at, suspended_at, last_seen_at';"),
    'server: the profile column list is defined once');
  ok(settingsMod.cleanSettings({}).value && Object.keys(settingsMod.cleanSettings({}).value).length === 0,
    'settings: an empty payload is valid and changes nothing');

  const big = settingsMod.cleanSettings({
    methods: Array.from({ length: 600 }, (_, i) => 'm' + i + 'x'.repeat(400)),
    presets: Array.from({ length: 300 }, (_, i) => ({ id: 'p' + i, name: 'n'.repeat(150) }))
  }).value;
  ok(big.methods.length === 500 && big.methods[0].length === 300 && big.presets.length === 200 &&
    big.presets[0].name.length === 120, 'settings: long lists, long strings and many presets are capped');
  ok(settingsMod.cleanSettings({ methods: ['A\u0000B\nC', ' fine '] }).value.methods.join('|') === 'ABC|fine',
    'settings: control characters are stripped from list entries');

  const polluted = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}},"exactNames":true}');
  const cleanedPolluted = settingsMod.cleanSettings(polluted);
  ok(!cleanedPolluted.error && cleanedPolluted.value.exactNames === true && ({}).polluted === undefined &&
    Object.keys(cleanedPolluted.value).join(',') === 'exactNames',
    'settings: prototype-polluting keys are ignored');
  ok(settingsMod.cleanPresetSettings({ id: 'p1', name: 'x' }) !== null &&
    settingsMod.cleanPresetSettings({ id: 'bad id', name: 'x' }) === null &&
    settingsMod.cleanPresetSettings({ id: 'p1', name: '   ' }) === null &&
    settingsMod.cleanPresetSettings(null) === null,
    'settings: presets need a safe id and a name');
}

// theme builder: the real public/theme.js run with a tiny stub for the page it normally sits in.
const themeStub = (() => {
  const noop = () => {};
  const el = () => ({ style: { setProperty: noop }, setAttribute: noop });
  const win = { addEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }) };
  new Function('window', 'document', 'localStorage', fs.readFileSync(require('path').join(__dirname, '..', 'public', 'theme.js'), 'utf8'))(
    win, { documentElement: el(), querySelector: () => el() }, { getItem: () => null, setItem: noop });
  return win.mmTheme._math;
})();
{
  const hex = /^#[0-9a-f]{6}$/;
  const built = themeStub.buildFromPrimary('#7a1f1f');
  ok(built && ['primary', 'secondary', 'tertiary', 'accent'].every(k => hex.test(built[k])) && built.primary === '#7a1f1f',
    'theme builder: returns four hex colours and keeps the main colour as picked');
  const hueGap = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  const spread = ['#123456', '#7a1f1f', '#f2c200', '#3b7d23', '#6a3d9a', '#ff0000', '#0000ff', '#00a0a0',
    '#2f1f42', '#e7dcf4', '#dff55a', '#5c3a1e'];
  const offAngle = spread.filter(h => {
    const b = themeStub.buildFromPrimary(h);
    const P = themeStub.hexToOklch(b.primary), S = themeStub.hexToOklch(b.secondary), A = themeStub.hexToOklch(b.accent);
    return hueGap(S.h, P.h + 137.5) > 5 || hueGap(A.h, P.h + 2 * 137.5) > 5;
  });
  ok(offAngle.length === 0, 'theme builder: background and accent sit one and two golden angles (137.5 degrees) from the main hue ' + JSON.stringify(offAngle));
  const weak = spread.filter(h => {
    const pal = { preset: 'custom', ...themeStub.buildFromPrimary(h) };
    return !themeStub.audit(pal, false).ok || !themeStub.audit(pal, true).ok;
  });
  ok(weak.length === 0, 'theme builder: every built palette from a spread of main colours passes the readability audit in light and dark ' + JSON.stringify(weak));
  const greys = ['#000000', '#ffffff', '#808080', '#e8e8e8'].map(h => themeStub.buildFromPrimary(h));
  ok(greys.every(b => ['secondary', 'tertiary', 'accent'].every(k => themeStub.hexToOklch(b[k]).c < 0.01)),
    'theme builder: a grey, black or white main colour stays neutral instead of inventing a hue');
  ok(themeStub.buildFromPrimary('red') === null && themeStub.buildFromPrimary(null) === null && themeStub.buildFromPrimary('#12345') === null,
    'theme builder: anything that is not a six-digit hex colour is refused');
}

(async () => {
  // workbook reader: the real parseWorkbook from public/app.js with the reader and row parser stubbed.
  const parseWorkbook = new Function('loadXlsx', 'recordsFromRows', (() => {
    const s = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const i = s.indexOf('async function parseWorkbook');
    return s.slice(i, s.indexOf('\n}\n', i) + 3) + '; return parseWorkbook;';
  })())(() => async () => parseWorkbook.next,
    rows => rows.filter(r => String(r[0]) !== 'empty').map(r => String(r[0])));
  {
    const run = async result => { parseWorkbook.next = result; return parseWorkbook(); };
    const v9 = await run([{ sheet: 'Notes', data: [['empty'], ['heading only']] }, { sheet: 'Moths', data: [['M1'], ['M2']] }]);
    ok(v9.sheet === 'Moths' && v9.records.join(',') === 'M1,M2' && v9.sheetNames.join(',') === 'Notes,Moths',
      'workbook: read-excel-file 9 sheet objects are unpacked and the sheet with the most records is used');
    const plain = await run([['P1'], ['P2']]);
    ok(plain.records.join(',') === 'P1,P2' && plain.sheet === '' && plain.sheetNames.length === 0,
      'workbook: plain rows are still accepted');
    const none = await run([]);
    ok(none.records.length === 0 && none.sheet === '', 'workbook: an empty result reads as no records');
  }

  // importer near matches: the real recordFields, recordKey and splitNewAndExisting from public/app.js.
  {
    const s = fs.readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const a = s.indexOf('function recordFields(r) {');
    const b = s.indexOf('function splitNewAndExisting(records) {');
    const src = s.slice(a, s.indexOf('\n}\n', b) + 3);
    const load = library => new Function('allRecords', 'parseDate', 'qtyOf', src +
      '; return { recordFields, recordKey, splitNewAndExisting };')(library, v => String(v ?? '').trim(), r => Number(r.quantity) || 0);
    const saved = { date: '11/06/2026', taxon: 'Cucullia umbratica', location: 'Garden', grid_reference: 'TM534913', quantity: 1,
      stage: 'Adult', method: 'MV', sex: '', recorder: 'Wren, Antony', determiner: 'Wren, Antony' };
    const exact = load([saved]).splitNewAndExisting([{ ...saved }]);
    ok(exact.existing.length === 1 && !exact.near.length && !exact.fresh.length,
      'importer: an identical row is still an exact duplicate');
    const byRecorder = load([{ ...saved, recorder: '', determiner: '' }]).splitNewAndExisting([{ ...saved }]);
    ok(byRecorder.near.length === 1 && !byRecorder.existing.length && !byRecorder.fresh.length && byRecorder.near[0].recorder === 'Wren, Antony',
      'importer: a row differing only in recorder is a near match, not an exact duplicate');
    const byDeterminer = load([{ ...saved, determiner: '' }]).splitNewAndExisting([{ ...saved }]);
    ok(byDeterminer.near.length === 1 && !byDeterminer.existing.length && !byDeterminer.fresh.length,
      'importer: a row differing only in determiner is a near match, not an exact duplicate');
    const apart = load([saved]).splitNewAndExisting([{ ...saved, quantity: 2 }, { ...saved, date: '12/06/2026' }, { ...saved, grid_reference: 'TG534913' }]);
    ok(apart.fresh.length === 3 && !apart.near.length && !apart.existing.length,
      'importer: a different quantity, date or grid reference is a new record, not a near match');
    const nearFirst = load([{ ...saved, recorder: 'Recorder A' }]).splitNewAndExisting([{ ...saved, recorder: 'Recorder B' }, { ...saved, recorder: 'Recorder A' }]);
    ok(nearFirst.near.length === 1 && nearFirst.existing.length === 1 && !nearFirst.fresh.length,
      'importer: an exact duplicate still matches after a near match has been set aside');
    const exactFirst = load([{ ...saved, recorder: 'Recorder B' }]).splitNewAndExisting([{ ...saved, recorder: 'Recorder B' }, { ...saved, recorder: 'Recorder A' }]);
    ok(exactFirst.existing.length === 1 && exactFirst.fresh.length === 1 && !exactFirst.near.length,
      'importer: once the saved record is matched exactly, the same sighting with another recorder counts as new');
    const api = load([]);
    ok(api.recordKey({ ...saved, determiner: '' }) === api.recordKey(saved),
      'importer: the Add form nudge key still ignores the determiner, as before');
  }

  let releaseFirst, loaderCalls = 0;
  const first = getSharedLoad('user-a', 0, () => {
    loaderCalls++;
    return new Promise(resolve => { releaseFirst = resolve; });
  });
  const shared = getSharedLoad('user-a', 0, () => { loaderCalls++; return Promise.resolve('duplicate'); });
  const newer = getSharedLoad('user-a', 1, () => { loaderCalls++; return Promise.resolve('new version'); });
  const otherUser = getSharedLoad('user-b', 0, () => { loaderCalls++; return Promise.resolve('other user'); });
  await Promise.resolve();
  releaseFirst('shared result');
  const results = await Promise.all([first, shared, newer, otherUser]);
  ok(first === shared && results[0] === 'shared result' && results[1] === 'shared result',
    'simultaneous cold loads for one account share the same result');
  ok(results[2] === 'new version' && results[3] === 'other user' && loaderCalls === 3,
    'different versions and accounts use separate load operations');
  await getSharedLoad('retry-user', 0, () => Promise.reject(new Error('expected failure'))).catch(() => {});
  const retryResult = await getSharedLoad('retry-user', 0, () => Promise.resolve('retried'));
  ok(retryResult === 'retried', 'failed shared load is cleared so a later request can retry');
  console.log(fail ? fail + ' FAILED' : 'ALL BATCH 1 UNIT TESTS PASSED');
  process.exit(fail ? 1 : 0);
})().catch(err => {
  console.error('Unit test setup failed:', err);
  process.exit(1);
});
