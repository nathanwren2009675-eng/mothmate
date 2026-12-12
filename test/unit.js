const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');   // works whether the file has Windows or Unix line endings
const grab = (startRe, endMarker) => { const i = src.search(startRe); if (i < 0) throw new Error('missing ' + startRe); const j = src.indexOf(endMarker, i); return src.slice(i, j + endMarker.length); };
const wildSrc = grab(/function wildMatch/, '\n}\n');
const amrSrc = grab(/const RESET_METHODS/, 'return methods.length > 0 && methods.every(m => RESET_METHODS.has(m));\n}\n');
const cntSrc = grab(/function makeCounter/, '\n}\n');
const cleanSrc = src.slice(src.indexOf('const TEXT_FIELDS'), src.indexOf('const validIds'));
const recordIdSrc = grab(/function normalizeRecordId/, '\n}\n');
const mod = new Function(wildSrc + amrSrc + cntSrc + cleanSrc + recordIdSrc + '; return { wildMatch, signInMethods, isResetToken, makeCounter, cleanRecord, serverRecordKey, normalizeRecordId };')();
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

// 6. record cleaning is allowlisted, scoped to the verified user, and strips unsafe control characters.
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
const duplicateKeyA = mod.serverRecordKey(mod.cleanRecord({
  taxon: 'NOCTUA  PRONUBA',
  quantity: 0,
  sex: 'Not recorded'
}, 'verified-user-id'));
const duplicateKeyB = mod.serverRecordKey(mod.cleanRecord({
  taxon: 'noctua pronuba',
  quantity: 0,
  sex: ''
}, 'verified-user-id'));
ok(duplicateKeyA === duplicateKeyB, 'duplicate record keys normalize whitespace and sex');

console.log(fail ? fail + ' FAILED' : 'ALL BATCH 1 UNIT TESTS PASSED');
process.exit(fail ? 1 : 0);
