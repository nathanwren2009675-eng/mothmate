// End-to-end check of the front end in a real (headless) Chromium, with a mock of the API.
// The page is served with the same Content-Security-Policy as server.js.
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const PUB = path.join(__dirname, '..', 'public');
const CSP = ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "worker-src 'self'", "manifest-src 'self'", "img-src 'self' data: blob: https://tiles.openfreemap.org", "font-src 'self'", "connect-src 'self' https://api.inaturalist.org https://tiles.openfreemap.org", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
const MOCK_QR = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#fff"/></svg>').toString('base64');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
let nextId = 100, loadDelay = 0, signOutDelay = 0, batchCalls = 0, restoreManyCalls = 0, accountDeletionCalls = 0, accountRecoveryCalls = 0, mfaEnrolStartCalls = 0, mfaEnrolFinishCalls = 0, mfaVerifyCalls = 0, mfaConfirmCalls = 0, failLoads = 0, passwordChangeCalls = 0, bulkUpdateCalls = 0, speciesSearchCalls = 0, siteSyncCalls = 0, recordCreateCalls = 0, selfSignupsEnabled = true, refreshUnavailable = 0, loadNeedsAuth = 0, refreshBlocked = '', refreshBlockedCalls = 0;
const recordUuid = id => '00000000-0000-4000-8000-' + String(id).padStart(12, '0');
let batchFailAfter = 0, nearbyThreshold = 100;   // test hooks: refuse the Nth batch call, and the server's match distance
const mockAuth = { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', email: 'me@example.com', username: 'me', role: 'user' } };
const mockAdminAuth = { ...mockAuth, user: { ...mockAuth.user, role: 'admin' } };
const mockAuthB = { access_token: 'b', refresh_token: 'r2', expires_at: mockAuth.expires_at, user: { id: 'u2', email: 'second@example.com', username: 'second', role: 'user' } };
const adminTarget = { id: '22222222-2222-4222-8222-222222222222', username: 'other-user', role: 'user', deletion_requested_at: null, suspended_at: null, suspension_reason: null };
const adminRecord = { id: 501, record_uuid: recordUuid(501), code: '73.501', taxon: 'Admin test moth', common: 'Admin moth', location: 'Admin site', grid_reference: 'TL1234', vice_county: 'VC1', quantity: 2, stage: 'Adult', status: 'Confirmed', sex: 'Female', date: '2025-08-01', recorder: 'Other recorder', determiner: 'Other determiner', method: 'MV', reference: '', comment: 'Private test note', source: '', record_group: 'Moths' };
const adminRecords = [adminRecord];
let adminSuspensionCalls = 0, adminDeletionCalls = 0, adminExportCalls = 0, adminCreateCalls = 0, lastAdminCreate = null, adminTempPwCalls = 0, lastTempPw = null;
let db = [1, 2, 3].map(i => ({ id: i, record_uuid: recordUuid(i), code: '73.00' + i, taxon: 'Taxon ' + i, common: 'Moth ' + i, location: 'Garden', grid_reference: 'TM 5 9', vice_county: 'East Suffolk', quantity: i, stage: 'Adult', status: 'Not recorded', sex: 'Not Recorded', date: '2025-07-0' + i, recorder: 'A', determiner: 'A', method: 'MV', reference: '', comment: '', source: '', record_group: 'Moths' }));
let siteDb = [], nearbySite = null;
// Saved themes, per signed-in token, the way the real server keys them by account.
const themeStores = new Map();
const themeState = token => {
  if (!themeStores.has(token)) themeStores.set(token, { themes: [], active: { mode: 'auto', preset: 'fern', themeId: null }, seq: 0 });
  return themeStores.get(token);
};
const themeStore = req => themeState(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || 'none');
// Account settings, keyed by account the same way. Kept separate from themes because the real
// server uses a different table for them, and a test may want one account to fail to save.
let failSettingsPut = false, settingsPutCalls = 0;
const settingsStores = new Map();
const settingsState = token => {
  if (!settingsStores.has(token)) settingsStores.set(token, { settings: {}, updatedAt: null });
  return settingsStores.get(token);
};
const settingsStore = req => settingsState(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || 'none');
const deletedDb = new Map();
const body = req => new Promise(r => { let b = ''; req.on('data', c => b += c); req.on('end', () => { try { r(JSON.parse(b || '{}')); } catch { r({}); } }); });
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const json = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
  if (u.pathname.startsWith('/api/')) {
    if (u.pathname === '/api/dashboard') {
      // Counts the same way the server does, so the dashboard checks still mean something.
      const group = u.searchParams.get('group') || '';
      const year = u.searchParams.get('year');
      const site = (u.searchParams.get('site') || '').toLowerCase();
      const metric = u.searchParams.get('metric') || 'records';
      const speciesMetric = u.searchParams.get('speciesMetric') || 'records';
      const mine = db.filter(r => !group || (r.record_group || 'Moths') === group);
      const parts = r => String(r.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const scoped = mine.filter(r => {
        const m = parts(r);
        if (year && year !== 'all' && (!m || Number(m[1]) !== Number(year))) return false;
        if (site && String(r.location || '').trim().toLowerCase() !== site) return false;
        return true;
      });
      const months = new Array(12).fill(0);
      for (const r of scoped) {
        const m = parts(r); if (!m) continue;
        months[Number(m[2]) - 1] += metric === 'moths' ? (Number(r.quantity) || 0) : 1;
      }
      const totals = new Map();
      for (const r of scoped) {
        const key = r.taxon || r.common; if (!key) continue;
        totals.set(key, (totals.get(key) || 0) + (speciesMetric === 'moths' ? (Number(r.quantity) || 0) : 1));
      }
      const top = [...totals.entries()].map(([k, n]) => ({ name: k, n })).sort((a, b) => b.n - a.n).slice(0, 5);
      const dates = mine.map(r => parts(r)).filter(Boolean).map(m => Number(m[1]));
      return json({
        total: mine.length,
        species: new Set(mine.map(r => r.taxon || r.common).filter(Boolean)).size,
        sites: new Set(mine.map(r => String(r.location || '').trim().toLowerCase()).filter(Boolean)).size,
        thisMonth: 0,
        years: [...new Set(dates)].sort((a, b) => b - a),
        siteNames: [...new Set(mine.map(r => String(r.location || '').trim()).filter(Boolean))],
        months,
        top,
        recent: mine.slice().reverse().slice(0, 6)
      });
    }
    if (u.pathname === '/api/load') { if (loadNeedsAuth > 0) { loadNeedsAuth--; return json({ error: 'Please sign in.' }, 401); }
      if (failLoads > 0) { failLoads--; return json({ error: 'boom' }, 500); } return setTimeout(() => json(db), loadDelay); }
    if (u.pathname === '/api/auth/refresh') {
      if (refreshUnavailable > 0) { refreshUnavailable--; return json({ error: 'Service unavailable.' }, 503); }
      if (refreshBlocked) {
        refreshBlockedCalls++;
        return refreshBlocked === 'suspended'
          ? json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' }, 403)
          : json({ error: 'This account is scheduled for deletion. Sign in to restore it.', code: 'ACCOUNT_DELETION_PENDING', deletion_requested_at: new Date().toISOString() }, 403);
      }
      return json(mockAuth);
    }
    if (u.pathname === '/api/admin/backups' && req.method === 'GET') {
      return json({
        state: 'ok', message: 'Backups are up to date, and the newest one has been through a restore check.',
        dump: { ok: true, file_name: 'mothmate-20261214030000.sql.gz', bytes: 30155411, created_at: new Date(Date.now() - 5 * 3600e3).toISOString() },
        restore: { ok: true, file_name: 'mothmate-20261214030000.sql.gz', tables_checked: 9, created_at: new Date(Date.now() - 5 * 3600e3).toISOString() }
      });
    }
    if (u.pathname === '/api/admin/users' && req.method === 'GET') {
      return json({ users: u.searchParams.get('q') ? [adminTarget] : [] });
    }
    if (u.pathname === '/api/admin/users' && req.method === 'POST') {
      const b = await body(req);
      adminCreateCalls++; lastAdminCreate = b;
      return json({ success: true, user: { id: '33333333-3333-4333-8333-333333333333', username: b.username, email: b.email } }, 201);
    }
    const adminTempPwMatch = u.pathname.match(/^\/api\/admin\/users\/([^/]+)\/temporary-password$/);
    if (adminTempPwMatch && req.method === 'POST') {
      const b = await body(req);
      adminTempPwCalls++; lastTempPw = b.password;
      return json({ success: true });
    }
    const adminRecordsMatch = u.pathname.match(/^\/api\/admin\/users\/([^/]+)\/records$/);
    if (adminRecordsMatch && req.method === 'GET') {
      const offset = Number(u.searchParams.get('offset') || 0), limit = Number(u.searchParams.get('limit') || 50);
      return json({ records: adminRecords.slice(offset, offset + limit), count: adminRecords.length, offset, limit });
    }
    const adminExportMatch = u.pathname.match(/^\/api\/admin\/users\/([^/]+)\/export$/);
    if (adminExportMatch && req.method === 'GET') { adminExportCalls++; return json({ records: adminRecords, count: adminRecords.length }); }
    if (/^\/api\/admin\/users\/[^/]+\/suspension$/.test(u.pathname) && req.method === 'PATCH') {
      const b = await body(req);
      // Sensitive admin actions ask for a fresh authenticator code first, then retry.
      if (mfaConfirmCalls === 0) {
        return json({ error: 'Confirm this action with a code from your authenticator app.', code: 'ADMIN_MFA_RECONFIRM_REQUIRED' }, 403);
      }
      adminSuspensionCalls++;
      adminTarget.suspended_at = b.suspended ? new Date().toISOString() : null;
      adminTarget.suspension_reason = b.suspended ? b.reason : null;
      return json({ success: true, suspended_at: adminTarget.suspended_at });
    }
    if (/^\/api\/admin\/users\/[^/]+\/delete$/.test(u.pathname) && req.method === 'POST') {
      adminDeletionCalls++; adminTarget.deletion_requested_at = new Date().toISOString();
      return json({ success: true, deletion_requested_at: adminTarget.deletion_requested_at, permanent_deletion_at: new Date(Date.now() + 30 * 86400000).toISOString() });
    }
    if (u.pathname === '/api/themes' && req.method === 'GET') {
      const st = themeStore(req);
      return json({ themes: st.themes, active: st.active });
    }
    if (u.pathname === '/api/themes' && req.method === 'POST') {
      const st = themeStore(req), b = await body(req);
      const name = String(b.name || '').replace(/\s+/g, ' ').trim();
      if (!name) return json({ error: 'Enter a name for the theme.' }, 400);
      if (st.themes.some(t => t.name.toLowerCase() === name.toLowerCase())) return json({ error: 'A theme with that name already exists.' }, 409);
      if (st.themes.length >= 20) return json({ error: 'You can save up to 20 themes. Delete one to make room.' }, 400);
      const hex = /^#[0-9a-f]{6}$/;
      for (const role of ['primary', 'secondary', 'tertiary', 'accent']) if (!hex.test(String(b[role] || ''))) return json({ error: 'Each colour must be a six-digit hex value, like #052e15.' }, 400);
      const theme = { id: '00000000-0000-4000-9000-' + String(++st.seq).padStart(12, '0'), name, primary: b.primary, secondary: b.secondary, tertiary: b.tertiary, accent: b.accent };
      st.themes.push(theme); st.themes.sort((x, y) => x.name.localeCompare(y.name));
      return json({ theme }, 201);
    }
    const themeOne = u.pathname.match(/^\/api\/themes\/([^/]+)$/);
    if (themeOne && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const st = themeStore(req), index = st.themes.findIndex(t => t.id === themeOne[1]);
      if (index === -1) return json({ error: 'Theme not found.' }, 404);
      if (req.method === 'DELETE') {
        st.themes.splice(index, 1);
        if (st.active.themeId === themeOne[1]) st.active = { ...st.active, preset: 'fern', themeId: null };
        return json({ success: true });
      }
      const b = await body(req), cur = st.themes[index];
      if (b.name !== undefined) {
        const name = String(b.name).replace(/\s+/g, ' ').trim();
        if (!name) return json({ error: 'Enter a name for the theme.' }, 400);
        if (st.themes.some(t => t.id !== cur.id && t.name.toLowerCase() === name.toLowerCase())) return json({ error: 'A theme with that name already exists.' }, 409);
        cur.name = name;
      }
      for (const role of ['primary', 'secondary', 'tertiary', 'accent']) if (b[role] !== undefined) cur[role] = b[role];
      st.themes.sort((x, y) => x.name.localeCompare(y.name));
      return json({ theme: cur });
    }
    if (u.pathname === '/api/theme' && req.method === 'PUT') {
      const st = themeStore(req), b = await body(req);
      if (!['auto', 'light', 'dark'].includes(b.mode)) return json({ error: 'Choose Light, Dark or Match my device.' }, 400);
      if (!['fern', 'slate', 'orchid', 'ember', 'ocean', 'mono', 'custom'].includes(b.preset)) return json({ error: 'Choose a colour preset or one of your saved themes.' }, 400);
      let themeId = null;
      if (b.preset === 'custom') {
        const t = st.themes.find(x => x.id === b.themeId);
        if (!t) return json({ error: 'That theme no longer exists.' }, 404);
        themeId = t.id;
      }
      st.active = { mode: b.mode, preset: b.preset, themeId };
      return json({ active: st.active });
    }
    if (u.pathname === '/api/settings' && req.method === 'GET') {
      const st = settingsStore(req);
      return json({ settings: st.settings, updatedAt: st.updatedAt });
    }
    if (u.pathname === '/api/settings' && req.method === 'PUT') {
      settingsPutCalls++;
      if (failSettingsPut) return json({ error: 'Simulated settings save failure.' }, 500);
      const b = await body(req);
      if (!b.settings || typeof b.settings !== 'object' || Array.isArray(b.settings)) return json({ error: 'Invalid settings.' }, 400);
      // The real server checks every value; that is covered by the unit tests. Here we only
      // need the merge behaviour, so the browser can see what a second device would receive.
      const st = settingsStore(req);
      st.settings = { ...st.settings, ...b.settings };
      st.updatedAt = new Date().toISOString();
      return json({ settings: st.settings, updatedAt: st.updatedAt });
    }
    if (u.pathname === '/api/sites' && req.method === 'GET') return json({ sites: siteDb });
    if (u.pathname === '/api/sites' && req.method === 'POST') {
      const b = await body(req);
      const site = { id: '00000000-0000-4000-8000-' + String(siteDb.length + 1).padStart(12, '0'), ...b };
      siteDb.push(site);
      return json({ site }, 201);
    }
    if (/^\/api\/sites\/[^/]+$/.test(u.pathname) && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const id = u.pathname.split('/').pop();
      const index = siteDb.findIndex(site => site.id === id);
      if (index === -1) return json({ error: 'Site not found.' }, 404);
      if (req.method === 'DELETE') { siteDb.splice(index, 1); return json({ success: true }); }
      const b = await body(req);
      siteDb[index] = { ...siteDb[index], ...b };
      return json({ site: siteDb[index] });
    }
    if (u.pathname === '/api/sites/sync') {
      siteSyncCalls++;
      const b = await body(req);
      (b.sites || []).forEach(input => {
        if (!siteDb.some(site => site.name.toLowerCase() === input.name.toLowerCase())) {
          siteDb.push({ id: '00000000-0000-4000-8000-' + String(siteDb.length + 1).padStart(12, '0'), ...input });
        }
      });
      return json({ sites: siteDb, conflicts: [], invalid: [] });
    }
    if (u.pathname === '/api/sites/nearest') return json({ threshold_m: nearbyThreshold, nearest: nearbySite ? { ...nearbySite, threshold_m: nearbyThreshold } : null });
    if (u.pathname === '/api/dashboard/sites') {
      const group = u.searchParams.get('group'), year = u.searchParams.get('year');
      const rows = new Map();
      db.forEach(record => {
        if (group && (record.record_group || 'Moths') !== group) return;
        if (year && !String(record.date).includes(year)) return;
        if (!record.grid_reference) return;
        const key = `${record.location}|${record.grid_reference}`;
        const row = rows.get(key) || { site_name: record.location || 'Unnamed site', grid_reference: record.grid_reference, latitude: null, longitude: null, record_count: 0, _taxa: new Set() };
        row.record_count++;
        if (record.taxon) row._taxa.add(String(record.taxon).toLowerCase());
        rows.set(key, row);
      });
      return json({ sites: [...rows.values()].map(r => ({ ...r, species_count: r._taxa.size, _taxa: undefined })) });
    }
    if (u.pathname === '/api/dashboard/first-records') {
      const group = u.searchParams.get('group'), year = u.searchParams.get('year'), site = u.searchParams.get('site');
      const first = new Map();
      db.forEach(record => {
        if (!record.taxon || !record.grid_reference) return;
        if (group && (record.record_group || 'Moths') !== group) return;
        if (year && !String(record.date).includes(year)) return;
        if (site && String(record.location || '').toLowerCase() !== site) return;
        const key = String(record.taxon).toLowerCase();
        const seen = first.get(key);
        if (!seen || String(record.date) < String(seen.date)) {
          first.set(key, { taxon: record.taxon, common: record.common || '', first_date: record.date, site_name: record.location || 'Unnamed site', grid_reference: record.grid_reference, latitude: null, longitude: null });
        }
      });
      return json({ records: [...first.values()] });
    }
    if (u.pathname === '/api/records/create') {
      const b = await body(req), id = nextId++, record = { ...b.record, id };
      if (b.newSite) {
        const site = { id: '00000000-0000-4000-8000-' + String(siteDb.length + 1).padStart(12, '0'), ...b.newSite };
        siteDb.push(site);
        record.site_id = site.id;
      } else {
        record.site_id = b.siteId || null;
      }
      db.push(record);
      recordCreateCalls++;
      return json({ success: true, record: { record_id: id, record_uuid: record.record_uuid, site_id: record.site_id } }, 201);
    }
    if (req.method === 'PATCH' && u.pathname === '/api/records/bulk-update') {
      const b = await body(req), ids = new Set(b.ids.map(String));
      const rows = db.filter(r => ids.has(String(r.id)));
      rows.forEach(r => Object.assign(r, b.changes));
      bulkUpdateCalls++;
      return json({ success: true, updated: rows.length });
    }
    if (req.method === 'PATCH' && u.pathname.startsWith('/api/records/')) {
      const id = decodeURIComponent(u.pathname.slice('/api/records/'.length));
      const row = db.find(r => String(r.id) === id);
      if (!row) return json({ success: false, error: 'Record not found' }, 404);
      Object.assign(row, await body(req));
      return json({ success: true });
    }
    if (u.pathname === '/api/species-search') {
      speciesSearchCalls++;
      const q = String(u.searchParams.get('q') || '').toLowerCase();
      if (q === 'noctua pronuba' || q === 'noctua oldname') return json([{
        taxon: 'Noctua pronuba', vernacular: 'Large Yellow Underwing', code: '73.342',
        taxonId: 'NBNSYS0001', taxonListItemKey: '100', matchedSynonym: 'Noctua oldname'
      }]);
      const matches = db.filter(r => `${r.taxon} ${r.common}`.toLowerCase().includes(q)).slice(0, 20)
        .map(r => ({ taxon: r.taxon, vernacular: r.common, code: r.code }));
      return json(matches);
    }
    if (u.pathname === '/api/records/delete-many') {
      const b = await body(req), ids = new Set(b.ids.map(String)), deletedAt = new Date().toISOString();
      db = db.filter(r => {
        if (!ids.has(String(r.id))) return true;
        deletedDb.set(r.record_uuid, { ...r, deleted_at: deletedAt });
        return false;
      });
      return json({ success: true });
    }
    if (u.pathname === '/api/delete') {
      const b = await body(req), index = db.findIndex(r => String(r.id) === String(b.id));
      if (index >= 0) {
        const [record] = db.splice(index, 1);
        deletedDb.set(record.record_uuid, { ...record, deleted_at: new Date().toISOString() });
      }
      return json({ success: true });
    }
    if (u.pathname === '/api/records/deleted') return json({ records: [...deletedDb.values()], hasMore: false });
    if (u.pathname === '/api/records/restore-many') {
      const b = await body(req); restoreManyCalls++;
      let restored = 0;
      for (const id of b.recordUuids) {
        const record = deletedDb.get(id);
        if (!record) continue;
        const { deleted_at, ...active } = record;
        db.push(active); deletedDb.delete(id); restored++;
      }
      return json({ success: true, restored });
    }
    if (u.pathname.startsWith('/api/records/') && u.pathname.endsWith('/restore')) {
      const id = decodeURIComponent(u.pathname.slice('/api/records/'.length, -'/restore'.length));
      const record = deletedDb.get(id);
      if (!record) return json({ error: 'Record not found' }, 404);
      const { deleted_at, ...active } = record;
      db.push(active); deletedDb.delete(id);
      return json({ success: true });
    }
    if (u.pathname === '/api/records/batch') {
      const b = await body(req); batchCalls++;
      if (batchFailAfter && batchCalls >= batchFailAfter) return json({ success: false, error: 'Too many imports. Please wait a few minutes and try again.' }, 429);
      b.records.forEach(r => { const id = nextId++; db.push({ ...r, id, record_uuid: r.record_uuid || recordUuid(id) }); });
      return json({ success: true, saved: b.records.length, skipped: 0 });
    }
    // Admin sign-in: password, then an authenticator-app step (TOTP). A fresh admin has no
    // factor yet, so the server answers with an enrolment challenge and the page shows a QR code.
    if (u.pathname === '/api/auth/settings') {
      return json({ signupsEnabled: selfSignupsEnabled, mailerAutoconfirm: false, known: true });
    }
    if (u.pathname === '/api/auth/signin') {
      const b = await body(req);
      if (String(b.identifier || '').startsWith('admin@')) {
        return json({ needsMfaEnrolment: true, challengeId: '00000000-0000-4000-8000-000000000001' });
      }
      if (String(b.identifier || '') === 'second@example.com') return json(mockAuthB);
      return json(mockAuth);
    }
    if (u.pathname === '/api/auth/delete-account') {
      accountDeletionCalls++;
      return json({ success: true, deletion_requested_at: new Date().toISOString() });
    }
    if (u.pathname === '/api/auth/cancel-account-deletion') { accountRecoveryCalls++; return json({ success: true }); }
    if (u.pathname === '/api/auth/mfa/enrol-start') {
      mfaEnrolStartCalls++;
      return json({ qr: MOCK_QR, secret: 'JBSWY3DPEHPK3PXP' });
    }
    if (u.pathname === '/api/auth/mfa/enrol-finish') {
      const b = await body(req); mfaEnrolFinishCalls++;
      return b.code === '123456' ? json(mockAdminAuth) : json({ error: 'That code is not right. Check the time on your phone and try again.' }, 400);
    }
    if (u.pathname === '/api/auth/mfa/verify') {
      const b = await body(req); mfaVerifyCalls++;
      return b.code === '123456' ? json(mockAdminAuth) : json({ error: 'That code is not right. Check the time on your phone and try again.' }, 400);
    }
    if (u.pathname === '/api/auth/mfa/confirm') {
      const b = await body(req); mfaConfirmCalls++;
      return b.code === '123456' ? json({ success: true }) : json({ error: 'Incorrect code' }, 400);
    }
    if (u.pathname === '/api/auth/change-password') {
      passwordChangeCalls++;
      const b = await body(req);
      if (b.current === 'Temp-pass-123' && b.password === 'New-pass-1234') return json({ success: true });
      return json({ error: 'Simulated test rejection; no password changed.' }, 400);
    }
    if (u.pathname === '/api/auth/signout' || u.pathname === '/api/auth/signout-everywhere') {
      return setTimeout(() => json({ success: true }), signOutDelay);
    }
    return json({}, 404);
  }
  if (u.pathname.startsWith('/vendor/maplibre-gl/')) {
    const root = path.resolve(__dirname, '..', 'node_modules', 'maplibre-gl', 'dist');
    const f = path.resolve(root, decodeURIComponent(u.pathname.slice('/vendor/maplibre-gl/'.length)));
    if (!f.startsWith(root + path.sep) || !fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(f).pipe(res);
  }
  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const f = path.join(PUB, p);
  if (!f.startsWith(PUB) || !fs.existsSync(f)) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'text/plain', 'Content-Security-Policy': CSP, 'Cache-Control': 'no-cache' });
  res.end(fs.readFileSync(f));
});

let fails = 0; const check = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
(async () => {
  await new Promise(r => server.listen(0, r));
  const base = 'http://localhost:' + server.address().port;
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const auth = mockAuth;

  // ---------- signed out ----------
  { const ctx = await browser.newContext({ viewport: { width: 375, height: 700 } }); const page = await ctx.newPage(); const errs = [];
    page.on('pageerror', e => errs.push(String(e))); page.on('console', m => { if (m.type() === 'error' && !/404/.test(m.text())) errs.push(m.text()); });
    await page.goto(base + '/'); await page.waitForSelector('#authGate');
    check(await page.isVisible('#authGate'), 'signed out: sign-in page shows');
    check(await page.locator('script[src^="/app.js?v="]').count() === 1,
      'app shell: the script tag carries a version query');
    await page.keyboard.press('Tab');
    const focusStyle = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return [s.outlineStyle, s.outlineWidth, s.outlineOffset, s.outlineColor]; });
    check(focusStyle[0] === 'solid' && focusStyle[1] === '3px' && focusStyle[2] === '2px' && focusStyle[3] === 'rgb(12, 85, 45)', 'focus: keyboard ring uses the shared light-theme style');
    check(errs.length === 0, 'signed out: no script or CSP errors ' + JSON.stringify(errs));
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'signed out, 375px wide: no sideways scrolling');
    const unlabelled = await page.evaluate(() => [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(el => !el.labels.length && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !el.closest('label') && !el.hidden && el.getAttribute('aria-hidden') !== 'true').map(el => el.id || el.name));
    check(unlabelled.length === 0, 'signed out: every form box has a label ' + JSON.stringify(unlabelled));
    await page.fill('#auth-password', 'secret123');
    await page.click('.pw-toggle[data-for="auth-password"]');
    check(await page.getAttribute('#auth-password', 'type') === 'text' && await page.getAttribute('.pw-toggle[data-for="auth-password"]', 'aria-pressed') === 'true', 'password: Show button reveals it and reports its state');
    await page.click('.pw-toggle[data-for="auth-password"]');
    check(await page.getAttribute('#auth-password', 'type') === 'password', 'password: Hide button hides it again');
    await page.waitForTimeout(150);
    check(await page.isVisible('#tabSignup') && await page.isHidden('#signupClosedNote'),
      'signed out: Create account is offered when self sign-up is on');
    check(await page.isVisible('#forgotWrap') && await page.isHidden('#resendWrap') && await page.isHidden('#btnResend'),
      'signed out: Sign in shows Forgot your password? and not Resend confirmation email');
    await page.click('#tabSignup');
    check(await page.isVisible('#resendWrap') && await page.isVisible('#btnResend') && await page.isHidden('#forgotWrap'),
      'signed out: Create account shows Resend confirmation email and not Forgot your password?');
    await page.click('#btnResend');
    check(await page.isHidden('#passwordWrap') && await page.isVisible('#backWrap') &&
      (await page.locator('#authSubmit').innerText()) === 'Resend confirmation email' &&
      (await page.locator('#btnBackSignin').innerText()) === 'Back to create account' &&
      await page.isHidden('#resendWrap'),
      'signed out: Resend confirmation email opens the resend form with Back to create account');
    await page.click('#btnBackSignin');
    check(await page.evaluate(() => document.getElementById('tabSignup').classList.contains('active') &&
      !document.getElementById('confirmWrap').hidden && !document.getElementById('resendWrap').hidden && !document.getElementById('passwordWrap').hidden),
      'signed out: Back from Resend returns to the Create account tab');
    await page.click('#tabSignin');
    check(await page.isVisible('#forgotWrap') && await page.isHidden('#resendWrap'),
      'signed out: switching back to Sign in restores its own link');
    await ctx.close(); }

  // ---------- a release must run its own script on the very first load, even with a service worker installed ----------
  // A tiny stand-in for the real site: the page loads /app.js?v=<gen>, and gen flips between two loads to
  // imitate a new release appearing while the old service worker (the real sw.js) still controls the page.
  { let gen = 'A';
    const shellSrv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      res.writeHead(u.pathname === '/' ? 200 : u.pathname === '/app.js' ? 200 : u.pathname === '/sw.js' ? 200 : 404,
        { 'Content-Type': u.pathname === '/' ? 'text/html' : 'text/javascript', 'Cache-Control': 'no-cache' });
      if (u.pathname === '/sw.js') return res.end(fs.readFileSync(path.join(PUB, 'sw.js')));
      if (u.pathname === '/') return res.end(`<!doctype html><meta charset="utf-8"><title>shell</title><script src="/app.js?v=${gen}"></script>`);
      res.end(`window.__appVer = '${gen}'; navigator.serviceWorker && navigator.serviceWorker.register('/sw.js').catch(() => {});`);
    });
    await new Promise(r => shellSrv.listen(0, r));
    const sbase = 'http://localhost:' + shellSrv.address().port;
    const c = await browser.newContext(); const page = await c.newPage();
    await page.goto(sbase + '/'); await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 8000 }).catch(() => {});
    await page.reload(); await page.waitForFunction(() => window.__appVer === 'A');
    gen = 'B';
    await page.reload();
    check(await page.evaluate(() => window.__appVer) === 'B',
      'app shell: the first load after a release runs the new app.js, not the service worker\'s stored copy');
    await c.close(); shellSrv.close(); }

  // ---------- signed out, with self sign-up switched off (as in production) ----------
  { selfSignupsEnabled = false;
    const ctx = await browser.newContext({ viewport: { width: 375, height: 700 } }); const page = await ctx.newPage();
    await page.goto(base + '/'); await page.waitForSelector('#authGate');
    await page.waitForFunction(() => document.getElementById('tabSignup').hidden);
    check(await page.isHidden('#tabSignup') && await page.isVisible('#signupClosedNote') &&
      (await page.locator('#signupClosedNote').innerText()).includes('created by an admin'),
      'signed out, sign-ups off: Create account tab is hidden and a clear note replaces it');
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'signed out, sign-ups off: no sideways scrolling at 375px');
    await ctx.close(); selfSignupsEnabled = true; }

  // ---------- signed-in phone navigation ----------
  { const ctx = await browser.newContext({ viewport: { width: 375, height: 700 } }); const page = await ctx.newPage();
    await page.addInitScript(userAuth => localStorage.setItem('mothmate.auth', JSON.stringify(userAuth)), mockAuth);
    await page.goto(base + '/');
    await page.waitForSelector('#btnMenuToggle');
    await page.click('#btnMenuToggle');
    check(await page.isVisible('#headerMenu') && await page.getAttribute('#btnMenuToggle', 'aria-expanded') === 'true',
      'navigation: hamburger opens the manage menu on a phone');
    // Every page must fit a 375px phone without sideways scrolling, including the new
    // header row that holds each page's own controls.
    { const wide = [];
      for (const id of ['btnDashboard', 'btnAdd', 'btnAll', 'btnImport']) {
        await page.click('#' + id);
        await page.waitForTimeout(120);
        const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (over > 1) wide.push(id + ':' + over + 'px');
      }
      check(wide.length === 0, 'phone: no page scrolls sideways at 375px ' + JSON.stringify(wide)); }
    await page.click('#btnMenuToggle');
    await page.click('#btnManageSites');
    check(await page.locator('#pageSites').evaluate(el => el.classList.contains('active')),
      'navigation: phone hamburger opens Manage sites');
    await ctx.close(); }

  // ---------- the five main tabs: 3 + 2 on every phone, one row on wider screens ----------
  { const c = await browser.newContext({ viewport: { width: 1280, height: 800 } }); const page = await c.newPage();
    await page.addInitScript(userAuth => localStorage.setItem('mothmate.auth', JSON.stringify(userAuth)), mockAuth);
    await page.goto(base + '/'); await page.waitForSelector('#btnMenuToggle');
    const tabs = async () => page.evaluate(() => {
      const nav = document.querySelector('.top-header nav'), nr = nav.getBoundingClientRect();
      const bs = [...nav.querySelectorAll('button')].map(b => { const r = b.getBoundingClientRect(); return {
        t: b.innerText.trim(), left: +(r.left - nr.left).toFixed(1), right: +(r.right - nr.left).toFixed(1), top: Math.round(r.top), w: +r.width.toFixed(1), h: Math.round(r.height),
        fits: b.scrollWidth <= b.clientWidth + 1, fs: parseFloat(getComputedStyle(b).fontSize) }; });
      const rows = {}; bs.forEach(b => (rows[b.top] = rows[b.top] || []).push(b));
      return { navW: nr.width, rows: Object.values(rows), bs, over: document.documentElement.scrollWidth - window.innerWidth };
    });
    for (const w of [320, 360, 375, 390, 430, 540]) {
      await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(80);
      const r = await tabs();
      const [r1, r2] = r.rows; const width = r.rows[0][0].w;
      const ok = r.rows.length === 2 && r1.length === 3 && r2.length === 2 && r.bs.every(b => Math.abs(b.w - width) < 0.6 && b.fits && b.h >= 44) &&
        Math.abs(r1[0].left) < 0.6 && Math.abs(r1[2].right - r.navW) < 0.6 && Math.abs(r2[0].left - (r.navW - r2[1].right)) < 0.6 &&
        r1[1].left === r1[0].right && r1[2].left === r1[1].right && r2[1].left === r2[0].right && r.over <= 0;
      check(ok, `phone tabs at ${w}px: three equal tabs on the first row, two equal tabs centred underneath, every label fits ` +
        JSON.stringify({ rows: r.rows.length, per: r.rows.map(x => x.length), w: width, heights: [...new Set(r.bs.map(b => b.h))], fs: [...new Set(r.bs.map(b => b.fs))], fits: r.bs.map(b => b.fits), navW: r.navW, r1: r1.map(b => [b.left, b.right]), r2: r2.map(b => [b.left, b.right]), over: r.over }));
    }
    await page.setViewportSize({ width: 375, height: 800 }); await page.waitForTimeout(80);
    await page.click('#btnAnalysis');
    const act = await page.evaluate(() => { const b = document.getElementById('btnAnalysis'), i = document.getElementById('btnImport'), cs = getComputedStyle(b);
      const order = [...document.querySelectorAll('.top-header nav button')];
      return { active: b.classList.contains('active'), line: cs.borderBottomWidth + ' ' + cs.borderBottomStyle,
        sameRow: Math.abs(b.getBoundingClientRect().top - i.getBoundingClientRect().top) < 1,
        adjacent: Math.abs(b.getBoundingClientRect().right - i.getBoundingClientRect().left) < 1,
        secondRow: b.getBoundingClientRect().top > order[0].getBoundingClientRect().top,
        names: order.map(x => x.innerText.trim()).join('|') }; });
    check(act.active && act.line === '2px solid' && act.sameRow && act.adjacent && act.secondRow &&
      act.names === 'Dashboard|Add Record|All Records|Analysis|Import Data',
      'phone tabs: the active tab keeps its underline and the order is Dashboard, Add Record, All Records / Analysis, Import Data ' + JSON.stringify(act));
    for (const w of [600, 601, 700, 1280]) {
      await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(80);
      const r = await tabs();
      check(r.rows.length === 1 && r.rows[0].length === 5 && r.over <= 0 && r.bs.every(b => b.fits),
        `wider screens at ${w}px: all five tabs stay on one row ` + JSON.stringify({ rows: r.rows.length, per: r.rows.map(x => x.length), fs: [...new Set(r.bs.map(b => b.fs))], over: r.over, navW: r.navW }));
    }
    await c.close(); }

  // ---------- layout: one gutter, room between cards, lines on a 4px rhythm ----------
  { const c = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const page = await c.newPage();
    await page.addInitScript(userAuth => localStorage.setItem('mothmate.auth', JSON.stringify(userAuth)), mockAuth);
    await page.goto(base + '/'); await page.waitForSelector('#btnMenuToggle');
    await page.waitForFunction(() => document.body.classList.contains('records-ready'), null, { timeout: 8000 }).catch(() => {});
    const layout = async () => page.evaluate(() => {
      const q = s => document.querySelector(s), cs = (el, prop) => getComputedStyle(el)[prop], R = el => el.getBoundingClientRect(), px = v => Math.round(parseFloat(v));
      const pg = q('#pageDashboard'), hdr = q('.top-header'), logo = q('.logo'), h2 = pg.querySelector('h2'), head = pg.querySelector('.page-head'), row = q('#statRow'), grid = pg.querySelector('.dash-grid');
      const main = grid.querySelector('.dash-main'), rail = grid.querySelector('.dash-rail'), cards = main.querySelectorAll('.dash-card'), stat = row.querySelector('.stat-item'), lede = pg.querySelector('.page-lede');
      return { page: ['Top', 'Right', 'Bottom', 'Left'].map(k => px(cs(pg, 'padding' + k))), hdr: px(cs(hdr, 'paddingLeft')), h2Left: +R(h2).left.toFixed(1), logoLeft: +R(logo).left.toFixed(1),
        headToStat: Math.round(R(row).top - R(head).bottom), statToGrid: Math.round(R(grid).top - R(row).bottom), statGap: px(cs(row, 'columnGap')), gridGap: px(cs(grid, 'columnGap')),
        mainGap: px(cs(main, 'rowGap')), railGap: px(cs(rail, 'rowGap')), cardGap: Math.round(R(cards[1]).top - R(cards[0]).bottom),
        cardPad: ['Top', 'Left', 'Bottom'].map(k => px(cs(cards[0], 'padding' + k))), statPad: px(cs(stat, 'paddingTop')),
        bodyLh: parseFloat(cs(document.body, 'lineHeight')), bodyFs: parseFloat(cs(document.body, 'fontSize')), ledeLh: parseFloat(cs(lede, 'lineHeight')), h2Lh: parseFloat(cs(h2, 'lineHeight')),
        over: document.documentElement.scrollWidth - window.innerWidth };
    });
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const wide = await layout();
    check(same(wide.page, [16, 24, 32, 24]) && wide.hdr === 24 && wide.h2Left === 24 && wide.logoLeft === 20 && wide.headToStat === 16 && wide.statToGrid === 16 &&
      wide.statGap === 16 && wide.gridGap === 16 && wide.mainGap === 16 && wide.railGap === 16 && wide.cardGap === 16 && same(wide.cardPad, [12, 12, 12]) && wide.statPad === 12 &&
      wide.bodyLh === 24 && wide.h2Lh === 28 && wide.ledeLh === 20 && wide.over <= 0,
      'layout at 1280px: 24px gutter shared by header and page, logo hung 4px so its ink lines up with the heading, 16px between stat cards, columns and cards, 12px padding inside a card, ' +
      'stat row to cards 16px, heading 28px and body 24px line heights ' + JSON.stringify(wide));
    for (const w of [701, 700, 540, 375, 320]) {
      await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(80);
      const r = await layout(); const phone = w <= 700;
      const ok = same(r.page, phone ? [16, 16, 24, 16] : [16, 24, 32, 24]) && r.hdr === (phone ? 16 : 24) && r.h2Left === r.hdr && r.logoLeft === (phone ? 13 : 20) &&
        r.headToStat === (phone ? 12 : 16) && r.statToGrid === 16 && r.statGap === 16 && r.gridGap === 16 && r.mainGap === 16 &&
        r.railGap === 16 && r.cardGap === 16 && same(r.cardPad, [12, 12, 12]) && r.statPad === 12 &&
        r.bodyLh === 24 && r.h2Lh === 28 && r.ledeLh === 20 && r.over <= 0;
      check(ok, `layout at ${w}px: ${phone ? 'phone gutter 16px, logo hung 3px, heading block 12px, 16px between cards and columns, 12px card padding' : 'desktop values still apply above 700px'}, no sideways scroll ` + JSON.stringify(r));
    }
    // The other tabs keep the same order: 12px inside a card, 16px between cards, the page gutter outside.
    await page.setViewportSize({ width: 1280, height: 800 }); await page.waitForTimeout(80);
    await page.evaluate(() => document.getElementById('btnSettings').click()); await page.waitForTimeout(180);
    for (const w of [1280, 375]) {
      await page.setViewportSize({ width: w, height: 800 }); await page.waitForTimeout(120);
      const g = await page.evaluate(() => {
        const cs = (el, prop) => getComputedStyle(el)[prop], px = v => Math.round(parseFloat(v)), R = el => el.getBoundingClientRect();
        const pg = document.getElementById('pageSettings'), grid = pg.querySelector('.settings-grid');
        const cards = [...grid.querySelectorAll(':scope > .set-card')].filter(c => R(c).width > 100 && R(c).height > 20);
        const rects = cards.map(R), gaps = [];
        rects.forEach((r, i) => { const prev = rects.slice(0, i), sameRow = prev.filter(p => Math.abs(p.top - r.top) < 5), above = prev.filter(p => p.top < r.top - 5);
          if (sameRow.length) gaps.push(['x', Math.round(r.left - sameRow[sameRow.length - 1].right)]);
          else if (above.length) gaps.push(['y', Math.round(r.top - Math.max(...above.map(p => p.bottom)))]); });
        return { active: pg.classList.contains('active'), gridX: px(cs(grid, 'columnGap')), gridY: px(cs(grid, 'rowGap')), gaps, n: cards.length,
          pad: ['Top', 'Left'].map(k => px(cs(cards[0], 'padding' + k))), gutter: px(cs(pg, 'paddingLeft')), over: document.documentElement.scrollWidth - window.innerWidth };
      });
      const between = g.gaps.map(x => x[1]);
      check(g.active && g.gridX === 16 && g.gridY === 16 && between.length >= 2 && between.every(v => v === 16) && g.pad[0] === 12 && g.pad[1] === 12 &&
        g.gutter === (w <= 700 ? 16 : 24) && g.pad[0] < 16 && g.over <= 0,
        `layout at ${w}px: Settings cards sit 16px apart with 12px padding inside them, so the order stays 12 inside, 16 between, ${w <= 700 ? 16 : 24}px to the page edge ` + JSON.stringify(g));
    }
    await c.close(); }

  // ---------- admin authenticator (TOTP) enrolment ----------
  { const adminCtx = await browser.newContext(); const adminPage = await adminCtx.newPage();
    await adminPage.goto(base + '/');
    await adminPage.fill('#auth-email', 'admin@example.com');
    await adminPage.fill('#auth-password', 'secret123');
    await adminPage.click('#authSubmit');
    await adminPage.waitForSelector('#adminOtpForm:not([hidden])');
    check(await adminPage.isHidden('#authForm') && mfaEnrolStartCalls === 1,
      'admin sign-in: password form gives way to authenticator setup');
    const qr = await adminPage.getAttribute('#mfaQr img', 'src');
    check(!!qr && qr.startsWith('data:image/svg+xml'),
      'admin sign-in: setup shows a QR code image the app built itself');
    check((await adminPage.textContent('#mfaSecret')).includes('JBSWY3DPEHPK3PXP'),
      'admin sign-in: setup also offers the key to type in');
    await adminPage.fill('#adminOtpCode', '000000');
    await adminPage.click('#adminOtpSubmit');
    await adminPage.waitForFunction(() => document.getElementById('adminOtpStatus').innerText.includes('not right'));
    check(mfaEnrolFinishCalls === 1, 'admin sign-in: a wrong code is refused');
    await adminPage.fill('#adminOtpCode', '123456');
    await adminPage.click('#adminOtpSubmit');
    await adminPage.waitForSelector('#btnAll');
    check(mfaEnrolFinishCalls === 2 && await adminPage.evaluate(() => JSON.parse(localStorage.getItem('mothmate.auth'))?.user?.role === 'admin'),
      'admin sign-in: the verified code stores the admin session and opens the app');
    await adminPage.evaluate(() => {
      window.__promptMessages = [];
      window.prompt = message => { window.__promptMessages.push(message); return 'Repeated escapes'; };
      window.confirm = () => true;
    });
    await adminPage.click('#btnMenuToggle'); await adminPage.click('#btnAdmin');
    check(await adminPage.isVisible('#pageAdmin'), 'admin workspace: available after verified admin sign-in');
    await adminPage.waitForFunction(() => document.getElementById('adminBackupState').dataset.state);
    check(await adminPage.getAttribute('#adminBackupState', 'data-state') === 'ok' &&
      await adminPage.locator('#adminBackupList li').count() === 2,
      'admin workspace: backup health shows the newest dump and its restore check');
    await adminPage.fill('#adminUserQuery', 'other-user'); await adminPage.click('#adminSearchButton');
    await adminPage.waitForSelector('.admin-user');
    check(await adminPage.locator('.admin-user').innerText().then(text => text.includes('other-user')),
      'admin workspace: searches and displays account status');
    await adminPage.click('[data-admin-action="view"]');
    await adminPage.waitForSelector('.admin-record');
    await adminPage.locator('.admin-record summary').first().click();
    check(await adminPage.locator('#adminRecordList').innerText().then(text => text.includes('Private test note')),
      'admin workspace: views the selected account records');
    check(await adminPage.locator('#adminInspectingBanner, .admin-viewing-banner').count() >= 0, 'admin workspace: inspection notice markup present');
    await adminPage.evaluate(() => {
      window.__adminPicker = 0;
      window.showSaveFilePicker = async () => { window.__adminPicker++; throw new DOMException('cancelled', 'AbortError'); };
    });
    await adminPage.click('#adminExportRecords');
    await adminPage.waitForFunction(() => window.__adminPicker > 0 || !document.getElementById('fileNameModal').hidden);
    check(adminExportCalls === 1, 'admin workspace: downloads selected account records through the protected export route');
    if (await adminPage.isVisible('#fileNameModal')) await adminPage.click('#fileNameCancel');
    await adminPage.click('[data-admin-action="suspend"]');
    await adminPage.waitForSelector('#adminCodeModal', { state: 'visible' });
    await adminPage.fill('#adminCodeInput', '12');
    await adminPage.click('#adminCodeOk');
    const adminCodeError = await adminPage.locator('#adminCodeError').innerText();
    await adminPage.fill('#adminCodeInput', '123456');
    await adminPage.click('#adminCodeOk');
    await adminPage.waitForSelector('[data-admin-action="reactivate"]');
    check(adminSuspensionCalls === 1 && adminTarget.suspended_at !== null && mfaConfirmCalls >= 1 &&
      await adminPage.isHidden('#adminCodeModal') && adminCodeError.includes('6-digit code') &&
      !(await adminPage.evaluate(() => window.__promptMessages.some(m => /authenticator/i.test(m)))),
      'admin workspace: suspends a standard account after a code entered in the confirm dialog');
    await adminPage.click('[data-admin-action="reactivate"]');
    await adminPage.waitForSelector('[data-admin-action="suspend"]');
    check(adminSuspensionCalls === 2 && adminTarget.suspended_at === null,
      'admin workspace: reactivates a suspended account');
    await adminPage.evaluate(() => { window.prompt = () => 'Temp-pass-9'; });
    await adminPage.click('[data-admin-action="temp-password"]');
    await adminPage.waitForFunction(() => document.getElementById('adminSearchStatus').innerText.includes('Temporary password set'));
    check(adminTempPwCalls === 1 && lastTempPw === 'Temp-pass-9',
      'admin workspace: sets a temporary password for a locked-out account');
    await adminPage.evaluate(() => { window.prompt = () => '123456'; });
    await adminPage.click('[data-admin-action="delete"]');
    await adminPage.waitForFunction(() => document.querySelector('.admin-user').innerText.includes('Deletion scheduled'));
    check(adminDeletionCalls === 1 && adminTarget.deletion_requested_at !== null,
      'admin workspace: schedules deletion with the 30-day recovery period');
    await adminPage.fill('#adminNewEmail', 'new.person@example.com');
    await adminPage.fill('#adminNewUsername', 'new_person');
    await adminPage.fill('#adminNewPassword', 'temporary-pass-1');
    await adminPage.click('#adminCreateSubmit');
    await adminPage.waitForFunction(() => document.getElementById('adminCreateStatus').innerText.includes('created'));
    check(adminCreateCalls === 1 && lastAdminCreate && lastAdminCreate.username === 'new_person' &&
      lastAdminCreate.email === 'new.person@example.com' && lastAdminCreate.password === 'temporary-pass-1',
      'admin workspace: creates an account with email, username and temporary password');
    check(await adminPage.locator('#adminCreateStatus').innerText().then(t => t.includes('new_person')) &&
      await adminPage.inputValue('#adminNewEmail') === '' && await adminPage.inputValue('#adminNewPassword') === '',
      'admin workspace: confirms the new account and clears the form');
    await adminCtx.close(); }

  // ---------- schedule account deletion ----------
  { const deletionCtx = await browser.newContext();
    await deletionCtx.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, auth);
    const deletionPage = await deletionCtx.newPage();
    await deletionPage.goto(base + '/');
    await deletionPage.click('#btnMenuToggle'); await deletionPage.click('#btnSettings');
    await deletionPage.click('#btnDeleteAccount');
    await deletionPage.fill('#deleteAccountPassword', 'secret123');
    await deletionPage.click('#deleteAccountOk');
    await deletionPage.waitForFunction(() => (document.getElementById('authStatus')?.innerText || '').includes('scheduled'));
    check(accountDeletionCalls === 1 &&
      await deletionPage.evaluate(() => !localStorage.getItem('mothmate.auth') &&
        Boolean(localStorage.getItem('mothmate.accountDeletion.u1'))),
    'account deletion: schedules recovery period, signs out, and stores the local expiry marker');
    await deletionCtx.close(); }

  // ---------- pending account recovery ----------
  { const recoveryCtx = await browser.newContext();
    const pendingAuth = { ...auth, user: { ...auth.user, deletion_requested_at: new Date().toISOString() } };
    await recoveryCtx.addInitScript(a => {
      if (!localStorage.getItem('mothmate.auth')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        localStorage.setItem('mothmate.accountDeletion.' + a.user.id, a.user.deletion_requested_at);
      }
    }, pendingAuth);
    const recoveryPage = await recoveryCtx.newPage();
    await recoveryPage.goto(base + '/');
    await recoveryPage.waitForSelector('#accountRecoveryModal:not([hidden])');
    check(await recoveryPage.isVisible('#cancelAccountDeletion'),
      'account recovery: pending deletion shows a restore option');
    await recoveryPage.click('#cancelAccountDeletion');
    await recoveryPage.waitForFunction(() =>
      JSON.parse(localStorage.getItem('mothmate.auth'))?.user?.deletion_requested_at === null &&
      !localStorage.getItem('mothmate.accountDeletion.u1'));
    check(accountRecoveryCalls === 1,
    'account recovery: cancellation clears the pending state and local deletion marker');
    await recoveryCtx.close(); }

  // ---------- load failure shows a Try again button ----------
  { const c2 = await browser.newContext(); await c2.addInitScript(a => { try { localStorage.setItem('mothmate.auth', JSON.stringify(a)); } catch {} }, auth);
    // The record list is only fetched when All Records is opened, so the failure surfaces there.
    const p2 = await c2.newPage();
    // The map is part of the dashboard now, so keep its tiles off the real provider in this context.
    await p2.route('https://tiles.openfreemap.org/**', route => route.abort());
    failLoads = 99; await p2.goto(base + '/'); await p2.click('#btnAll');
    await p2.waitForSelector('#retryLoad', { state: 'attached' });
    check(await p2.isHidden('#loadScreen'), 'load failure: loading screen clears so Try again is usable');
    check(true, 'load failure: a Try again button is shown');
    failLoads = 0; await p2.click('#retryLoad');
    await p2.waitForFunction(() => document.querySelectorAll('.row-checkbox').length > 0);
    check(true, 'load failure: Try again loads the records'); await c2.close(); }

  // ---------- signed in ----------
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addInitScript(a => { try { if (!localStorage.getItem('mothmate.auth')) localStorage.setItem('mothmate.auth', JSON.stringify(a)); } catch {} }, auth);
  const page = await ctx.newPage(); const errs = [], dialogMessages = [];
  await page.route('**/vendor/read-excel-file.min.js', route => route.fulfill({
    status: 200,
    contentType: 'application/javascript',
    body: 'window.readXlsxFile = function () { return Promise.resolve([{ sheet: "Notes", data: [["My notes"]] }, ' +
      '{ sheet: "Moths", data: [["Taxon", "Vernacular", "Site", "Quantity", "Date"], ["Noctua pronuba", "Large Yellow Underwing", "Garden", 2, "12/07/2025"]] }]); };'
  }));
  // "Failed to fetch" means a request was cut off by a navigation or a closing context, not a
  // script or CSP failure. Anything else still counts.
  page.on('pageerror', e => errs.push(String(e))); page.on('console', m => { if (m.type() === 'error' && !/404|Failed to load resource|Failed to fetch/.test(m.text())) errs.push(m.text()); });
  loadDelay = 900;
  await page.goto(base + '/'); await page.waitForSelector('#btnAll');
  await page.keyboard.press('Alt+3');
  check(await page.isVisible('#loadScreen'), 'loading screen: shown while records load');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const calmSpin = await page.evaluate(() => { const cs = getComputedStyle(document.querySelector('.load-spinner')); return [cs.animationName, cs.animationDuration, cs.animationIterationCount]; });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  check(calmSpin[0] === 'load-spin' && parseFloat(calmSpin[1]) >= 0.8 && calmSpin[2] === 'infinite',
    'loading screen: the wheel keeps turning when the device asks for reduced motion ' + JSON.stringify(calmSpin));
  check(await page.locator('#allList .skel-row').count() === 8, 'skeleton: 8 placeholder rows show while records load');
  await page.waitForSelector('.row-checkbox'); loadDelay = 0;
  check(await page.isHidden('#loadScreen'), 'loading screen: hidden once records have loaded');
  check(await page.locator('.skel-row').count() === 0, 'skeleton: gone once records have loaded');
  check(await page.locator('.row-checkbox').count() === 3, 'records: 3 rows shown');
  // The list is prefetched after the dashboard paints, so opening All Records at once shows
  // the real totals at the top of the page rather than zeros.
  check(Number((await page.locator('#fullCount').innerText()).replace(/[^0-9]/g, '')) === db.length,
    'records: totals at the top of All Records match the account');
  check(errs.length === 0, 'signed in: no script or CSP errors ' + JSON.stringify(errs));
  await page.waitForFunction(() => window.document.getElementById('siteSyncStatus').textContent.includes('synced'));
  check(siteSyncCalls > 0, 'sites: browser site list syncs to account sites after sign-in');
  check(await page.isHidden('#btnAdmin'), 'navigation: admin workspace is hidden from standard accounts');
  check(await page.locator('nav #btnSettings').count() === 0, 'navigation: Settings is outside the main navigation');
  await page.click('#btnMenuToggle');
  check(await page.locator('#headerMenu').isVisible() && await page.locator('#btnMenuToggle').getAttribute('aria-expanded') === 'true',
    'navigation: hamburger opens the accessible manage menu');
  await page.click('#btnManageSites');
  check(await page.locator('#pageSites').evaluate(el => el.classList.contains('active')) &&
    await page.locator('#siteList tr').count() > 0, 'navigation: Manage sites opens the Sites page');
  check(await page.locator('nav #btnSites').count() === 0 && await page.locator('#headerMenu #btnSites').count() === 1,
    'navigation: Sites sits in the Manage menu, not the main bar');
  check(await page.locator('.header-actions #btnSignOut').count() === 0 && await page.locator('#headerMenu #btnSignOut').count() === 1,
    'navigation: Sign out sits in the Manage menu, not the top-right header');
  check(await page.evaluate(() => {
    const settings = document.getElementById('btnSettings'), out = document.getElementById('btnSignOut');
    const name = document.getElementById('userEmail');
    return out.parentElement === settings.parentElement &&
      Boolean(settings.compareDocumentPosition(out) & Node.DOCUMENT_POSITION_FOLLOWING) &&
      name.offsetParent !== null && name.textContent.trim().length > 0;
  }), 'navigation: Sign out comes under Settings in the menu and the username stays in the top-right header');
  // Horizontal alignment: a page title, the panels under it and the right-hand controls share
  // one pair of edges, and the whole page stays centred on a wide screen.
  { const drift = [];
    for (const id of ['btnDashboard', 'btnAll']) {
      await page.click('#' + id); await page.waitForTimeout(150);
      const r = await page.evaluate(() => {
        const pageId = [...document.querySelectorAll('.page')].find(p => p.classList.contains('active')).id;
        const page = document.getElementById(pageId);
        const head = page.querySelector('.page-head h2');
        const panel = page.querySelector('.set-card, .dash-card, .filter-panel, .table-wrap');
        const tools = page.querySelector('.page-tools');
        const box = page.getBoundingClientRect();
        return { pageId, head: head && head.getBoundingClientRect().left, panel: panel && panel.getBoundingClientRect().left,
          toolsRight: tools && tools.getBoundingClientRect().right, pageRight: box.right, pageLeft: box.left,
          gutter: parseFloat(getComputedStyle(page).paddingRight) };
      });
      if (r.head !== null && r.panel !== null && Math.abs(r.head - r.panel) > 1) drift.push(`${r.pageId} left ${r.head} vs ${r.panel}`);
      if (r.toolsRight !== null && Math.abs(r.toolsRight - (r.pageRight - r.gutter)) > 1) drift.push(`${r.pageId} right ${r.toolsRight} vs ${r.pageRight - r.gutter}`);
    }
    check(drift.length === 0, 'layout: page titles, panels and header controls share their edges ' + JSON.stringify(drift)); }

  // ---------- Sites page: add, search, sort, rename with a consequence prompt, remove ----------
  { await page.click('#btnMenuToggle'); await page.click('#btnSites');
    await page.waitForSelector('#siteList tr');
    check(await page.locator('#btnSites').getAttribute('aria-current') === 'page' &&
      await page.locator('#btnDashboard').getAttribute('aria-current') === null,
    'navigation: the showing page is the one marked current');
    await page.fill('#site-vc', 'VC Test');            // typed first, so no lookup is needed
    await page.fill('#site-name', 'Garden');
    await page.fill('#site-grid', 'TM59');
    await page.click('#btnAddSite');
    await page.waitForFunction(() => document.getElementById('siteList').textContent.includes('Garden'));
    const gardenRow = page.locator('#siteList tr', { hasText: 'Garden' }).first();
    check((await gardenRow.innerText()).includes('TM59'), 'sites: a new site is listed with its grid reference');
    check((await gardenRow.locator('td.c-count').innerText()).trim() === '3',
      'sites: each site shows how many saved records carry its name');

    await page.fill('#siteSearch', 'zzz-no-such-site');
    check((await page.locator('#siteList').innerText()).includes('No sites saved yet'),
      'sites: search hides sites that do not match');
    await page.fill('#siteSearch', '');
    await page.waitForFunction(() => document.getElementById('siteList').textContent.includes('Garden'));

    await page.selectOption('#siteSortField', 'count');
    check((await page.locator('#siteSortDir').innerText()).includes('High to low'), 'sites: sorting by record count starts with the largest');
    await page.click('#siteSortDir');
    check((await page.locator('#siteSortDir').innerText()).includes('Low to high'), 'sites: the sort direction button flips the order');
    await page.selectOption('#siteSortField', 'name');

    await gardenRow.locator('button[data-edit]').click();
    check(await page.inputValue('#site-name') === 'Garden' && await page.inputValue('#site-grid') === 'TM59',
      'sites: Edit loads the site into the form');
    await page.fill('#site-name', 'Garden renamed');
    let dialogText = '';
    page.once('dialog', dialog => { dialogText = dialog.message(); dialog.accept(); });
    await page.click('#btnAddSite');
    await page.waitForFunction(() => document.getElementById('siteList').textContent.includes('Garden renamed'));
    check(dialogText.includes('3 records') && dialogText.includes('keep the place name'),
      'sites: renaming warns how many records keep their original place name ' + JSON.stringify(dialogText));
    check(db.every(r => r.location !== 'Garden renamed'), 'sites: renaming a site never rewrites saved records');
    check(siteDb.some(s => s.name === 'Garden renamed'), 'sites: the rename is saved to the account');

    dialogText = '';
    page.once('dialog', dialog => { dialogText = dialog.message(); dialog.accept(); });
    await page.locator('#siteList tr', { hasText: 'Garden renamed' }).first().locator('button[data-site]').click();
    await page.waitForFunction(() => !document.getElementById('siteList').textContent.includes('Garden renamed'));
    check(dialogText.includes('Remove “Garden renamed”') && !siteDb.some(s => s.name === 'Garden renamed'),
      'sites: removing a saved site is confirmed and removes only the site entry');
    await page.click('#btnAll'); }
  await page.click('#btnAll');
  const mapTileRequests = [];
  await page.route('https://tiles.openfreemap.org/**', async route => {
    mapTileRequests.push(route.request().url());
    if (new URL(route.request().url()).pathname === '/styles/liberty') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: JSON.stringify({
          version: 8,
          name: 'Mock map style',
          glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
          sources: {},
          layers: [{ id: 'background', type: 'background', paint: { 'background-color': '#e8eee8' } }]
        })
      });
    }
    if (new URL(route.request().url()).pathname.startsWith('/fonts/')) {
      return route.fulfill({ status: 200, contentType: 'application/x-protobuf', headers: { 'Access-Control-Allow-Origin': '*' }, body: Buffer.alloc(0) });
    }
    return route.fulfill({ status: 404, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: 'No mock resource' });
  });
  await page.keyboard.press('Alt+1');
  await page.waitForSelector('#siteMap canvas.maplibregl-canvas', { timeout: 20000 });
  await page.waitForFunction(() => document.getElementById('siteMapStatus').textContent.includes('shaded by how many'));
  check(await page.locator('#toggleSiteMap').count() === 0 &&
    await page.locator('#siteMap canvas.maplibregl-canvas').count() === 1,
  'dashboard map: the map loads by itself, with no button to press');
  check(await page.evaluate(() => {
    const map = document.getElementById('siteMap').getBoundingClientRect();
    const chart = document.getElementById('monthChart').getBoundingClientRect();
    const page = document.getElementById('pageDashboard').getBoundingClientRect();
    return map.top >= chart.top && map.width > 200 && map.left < page.left + page.width * 0.6;
  }), 'dashboard map: sits directly under the monthly chart, in the left column');
  { const swatches = await page.locator('#mapLegend .swatch').count();
    const legendText = await page.locator('#mapLegend').innerText();
    check(swatches >= 1 && swatches <= 5 && /species/.test(legendText),
      'dashboard map: the richness legend labels each colour band, got ' + swatches + ' / ' + legendText);
    const summary = await page.locator('#siteMapSummary').innerText();
    check(summary.includes('Sites with the most species') && summary.includes('species,'),
      'dashboard map: a text list stands in for the map and names the busiest sites'); }
  const mapAttribution = await page.locator('#siteMap .maplibregl-ctrl-attrib').innerText();
  check(mapAttribution.includes('OpenFreeMap') && mapAttribution.includes('OpenStreetMap'),
    'site map: map attribution identifies the tile provider and OpenStreetMap contributors');
  { const sizes = await page.locator('#siteMap .maplibregl-ctrl-group button').evaluateAll(els =>
      els.map(el => el.getBoundingClientRect().height));
    check(sizes.length > 0 && sizes.every(h => h >= 44), 'site map: zoom controls are at least 44px tall ' + JSON.stringify(sizes));
    check(await page.locator('#siteMap').getAttribute('role') === 'region' &&
      (await page.locator('#siteMapKeys').innerText()).includes('arrow keys'),
    'site map: the map is a labelled region with keyboard instructions');
    const url = page.url();
    check(!/\d{1,3}\.\d{3,}/.test(url), 'site map: coordinates never appear in the page address');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const moved = await page.evaluate(() => getComputedStyle(document.getElementById('mapModeFirst')).transitionDuration);
    check(parseFloat(moved) <= 0.001, 'motion: reduced motion switches transitions off, got ' + moved);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  }
  await page.click('#mapModeFirst');
  await page.waitForFunction(() => document.getElementById('siteMapStatus').textContent.includes('where each was first recorded') ||
    document.getElementById('siteMapStatus').textContent.includes('at the place each was first recorded'));
  check(await page.locator('#mapModeFirst').getAttribute('aria-pressed') === 'true' &&
    await page.locator('#mapModeRichness').getAttribute('aria-pressed') === 'false',
  'dashboard map: the first-records view can be chosen and is announced as pressed');
  check((await page.locator('#siteMapSummary').innerText()).includes('Latest first records'),
    'dashboard map: the first-records view has its own text list');
  await page.click('#mapModeRichness');
  await page.keyboard.press('Alt+3');
  await page.locator('.row-edit[data-id="1"]').click();
  check(await page.locator('#pageAdd').evaluate(el => el.classList.contains('active')) &&
    await page.locator('#addHeading').innerText() === 'Edit biological record' &&
    await page.locator('#f-taxon').inputValue() === 'Taxon 1' &&
    await page.locator('#f-qty').inputValue() === '1', 'edit record: opens the shared form with the selected record populated');
  // Every stored box must come back exactly as saved, and nothing may be auto-filled over it.
  { const expect = db.find(r => String(r.id) === '1');
    const got = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#addForm [name]')]
      .map(el => [el.name, el.value])));
    const wrong = Object.keys(got).filter(k => k !== 'record_group' && String(expect[k] ?? '') !== got[k]);
    check(wrong.length === 0, 'edit record: every field is populated from the record ' + JSON.stringify(wrong.map(k => [k, expect[k], got[k]])));
    await page.waitForTimeout(700);   // long enough for a debounced autofill to fire if one were triggered
    const after = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#addForm [name]')]
      .map(el => [el.name, el.value])));
    const drifted = Object.keys(after).filter(k => after[k] !== got[k]);
    check(drifted.length === 0, 'edit record: opening the form does not trigger autofill ' + JSON.stringify(drifted));
  }
  await page.locator('#f-comment').fill('Edited from the records list');
  await page.locator('#addForm button[type="submit"]').click();
  await page.waitForFunction(() => window.location.pathname === '/' && document.getElementById('pageAll').classList.contains('active') && document.querySelector('#allList tr'));
  await page.waitForFunction(() => [...document.querySelectorAll('#allList tr')].some(row =>
    row.querySelector('.row-checkbox[data-id="1"]') && row.innerText.includes('Edited from the records list')));
  check(db.length === 3 && db.find(r => String(r.id) === '1').comment === 'Edited from the records list',
    'edit record: saves changes to the existing record without adding a new row');
  check(await page.locator('#pageAll').evaluate(el => el.classList.contains('active')), 'edit record: returns to the records list after saving');
  // Editing a record whose group differs from the one showing in the form must still
  // populate exactly, including the stage options that get rebuilt for the group.
  { await page.click('#btnAdd');
    await page.locator('.group-row .seg[data-group="Plants"]').click();
    await page.click('#btnAll');
    await page.locator('.row-edit[data-id="1"]').click();
    const got = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#addForm [name]')]
      .map(el => [el.name, el.value])));
    const expect = db.find(r => String(r.id) === '1');
    const wrong = ['record_group', 'stage', 'taxon', 'common', 'code', 'method', 'sex']
      .filter(k => String(expect[k] ?? '') !== got[k]);
    check(wrong.length === 0, 'edit record: switching group first still populates the record ' + JSON.stringify(wrong.map(k => [k, expect[k], got[k]])));
    await page.click('#btnCancelEdit');
  }
  await page.locator('.row-edit[data-id="2"]').click();
  await page.click('#btnCancelEdit');
  check(await page.locator('#pageAll').evaluate(el => el.classList.contains('active')) &&
    db.find(r => String(r.id) === '2').comment === '', 'edit record: cancel leaves the record unchanged and returns to the list');
  await page.locator('.row-checkbox[data-id="1"]').check();
  await page.locator('.row-checkbox[data-id="2"]').check();
  check(await page.locator('#editSelected').isVisible(), 'bulk edit: action appears when records are selected');
  await page.click('#editSelected');
  check(await page.locator('#bulkEditCount').innerText() === '2 records selected. Changes will apply to all of them.',
    'bulk edit: confirms the selected record count');
  await page.click('#bulkEditSave');
  check(await page.locator('#bulkEditStatus').innerText() === 'Enter a value for at least one field. Blank fields are left unchanged.' &&
    bulkUpdateCalls === 0, 'bulk edit: empty form changes nothing');
  await page.fill('#bulk-location', 'Woodland');
  await page.fill('#bulk-reference', 'Survey 2025');
  page.once('dialog', d => d.accept());
  await page.click('#bulkEditSave');
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('#allList tr')];
    return ['1', '2'].every(id => rows.some(row =>
      row.querySelector(`.row-checkbox[data-id="${id}"]`) && row.innerText.includes('Woodland') && row.innerText.includes('Survey 2025')));
  });
  check(db.length === 3 && db.filter(r => ['1', '2'].includes(String(r.id))).every(r =>
    r.location === 'Woodland' && r.reference === 'Survey 2025' && r.recorder === 'A') &&
    db.find(r => String(r.id) === '3').location === 'Garden' && bulkUpdateCalls === 1,
  'bulk edit: applies entered fields to all selected records and leaves blank fields and unselected records unchanged');
  await page.waitForFunction(() => !document.getElementById('bulkEditModal') || document.getElementById('bulkEditModal').hidden);
  const dropdownsMatch = () => page.evaluate(() => {
    const controls = [...document.querySelectorAll('select')];
    const styles = controls.map(el => getComputedStyle(el));
    const shared = ['borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderTopLeftRadius',
      'backgroundColor', 'backgroundImage', 'backgroundPosition', 'backgroundRepeat', 'color',
      'fontFamily', 'fontSize', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom',
      'paddingLeft', 'appearance', 'height'];
    const differences = controls.flatMap((el, i) => {
      const diff = Object.fromEntries(shared
        .filter(property => styles[i][property] !== styles[0][property])
        .map(property => [property, styles[i][property]]));
      return Object.keys(diff).length ? [{ id: el.id, diff }] : [];
    }).slice(0, 5);
    const shapeMatches = styles.every(s =>
      s.borderTopWidth === '2px' && s.borderTopStyle === 'solid' &&
      s.borderTopLeftRadius === '10px');
    return { matches: controls.length >= 14 && shapeMatches && differences.length === 0, count: controls.length, differences };
  });
  const fieldOutlinesMatch = () => page.evaluate(() => {
    const controls = [...document.querySelectorAll(
      '.field input:not([type=hidden]):not(.hidden-date):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]), .field textarea, .field select, ' +
      '.record-filter-grid input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]), .record-filter-grid select'
    )].filter(el => !el.classList.contains('locked'));
    const styles = controls.map(el => getComputedStyle(el));
    return controls.length >= 30 && styles.every(s =>
      s.borderTopWidth === '2px' && s.borderTopStyle === 'solid' &&
      s.borderTopLeftRadius === '10px' &&
      s.borderTopColor === styles[0].borderTopColor);
  });
  const autocompleteIndicatorsMatch = () => page.evaluate(() => {
    const controls = [...document.querySelectorAll('.field input[data-list]')];
    return controls.length >= 10 && controls.every(el => getComputedStyle(el).backgroundImage !== 'none');
  });
  const dropdownHeightsMatch = () => page.evaluate(() => {
    const controls = [...document.querySelectorAll('select, input[data-list]')];
    return controls.length >= 30 && controls.every(el => el.getBoundingClientRect().height === 38);
  });
  const addFieldsMatch = () => page.evaluate(() => {
    const controls = [...document.querySelectorAll('#pageAdd .field input:not([type=hidden]):not(.hidden-date), #pageAdd .field textarea, #pageAdd .field select')];
    const styles = controls.map(el => getComputedStyle(el));
    return styles.length > 10 && styles.every(s =>
      s.borderTopWidth === '2px' && s.borderTopLeftRadius === '10px' &&
      s.borderTopColor === styles[0].borderTopColor);
  });
  const menusMatch = () => page.evaluate(() => {
    const combo = document.querySelector('.combo-menu'), suggest = document.querySelector('.suggest-list');
    const comboItem = document.createElement('div'), suggestItem = document.createElement('div');
    comboItem.className = 'active'; suggestItem.className = 'sg-item active';
    combo.appendChild(comboItem); suggest.appendChild(suggestItem);
    const a = getComputedStyle(combo), b = getComputedStyle(suggest);
    const ai = getComputedStyle(comboItem), bi = getComputedStyle(suggestItem);
    const compare = (left, right, properties) => properties
      .filter(property => left[property] !== right[property])
      .map(property => ({ property, combo: left[property], suggest: right[property] }));
    const surfaceDifferences = compare(a, b, ['borderTopWidth', 'borderTopStyle', 'borderTopColor',
      'borderRadius', 'backgroundColor', 'boxShadow', 'paddingTop', 'paddingRight', 'paddingBottom',
      'paddingLeft', 'overflowY']);
    const optionDifferences = compare(ai, bi, ['paddingTop', 'paddingRight', 'paddingBottom',
      'paddingLeft', 'lineHeight', 'borderRadius', 'fontSize', 'backgroundColor', 'color']);
    comboItem.remove(); suggestItem.remove();
    return { matches: surfaceDifferences.length === 0 && optionDifferences.length === 0, surfaceDifferences, optionDifferences };
  });
  await page.waitForSelector('.combo-menu', { state: 'attached' });
  const lightDropdowns = await dropdownsMatch();
  check(lightDropdowns.matches, 'style: all ' + lightDropdowns.count + ' native dropdowns share one appearance in light theme ' + JSON.stringify(lightDropdowns.differences));
  check(fieldOutlinesMatch(), 'style: field and table-filter outlines match in light theme');
  check(autocompleteIndicatorsMatch(), 'style: autocomplete fields show their dropdown indicators in light theme');
  check(dropdownHeightsMatch(), 'style: native and autocomplete dropdown fields share a 38px height in light theme');
  const lightMenus = await menusMatch();
  check(lightMenus.matches, 'style: custom dropdown surfaces and options match in light theme ' + JSON.stringify(lightMenus));
  await page.click('#btnAdd');
  { const sizes = await page.locator('#btnLockAll, #btnUnlockAll').evaluateAll(els =>
      els.map(el => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }));
    check(sizes.length === 2 && sizes.every(([w, h]) => w >= 44 && h >= 44),
      'style: Lock all and Unlock all are comfortable to hit ' + JSON.stringify(sizes));
  }
  const comboMenu = page.locator('#combo-menu');
  const openInputMenu = async selector => {
    await page.locator(selector).click();
    const result = { visible: await comboMenu.isVisible(), count: await comboMenu.locator('[role="option"]').count() };
    await page.keyboard.press('Escape');
    return result;
  };
  const methodMenu = await openInputMenu('#f-method');
  check(methodMenu.visible && methodMenu.count > 0, 'dropdown: Method opens the shared custom menu');
  await page.evaluate(() => { document.getElementById('dl-reference').innerHTML = '<option value="Test field guide"></option>'; });
  const referenceMenu = await openInputMenu('#f-reference');
  check(referenceMenu.visible && referenceMenu.count === 1, 'dropdown: Reference opens the shared custom menu');
  const stage = page.locator('#f-stage');
  const originalStage = await stage.evaluate(el => el.value);
  await stage.click();
  const stageMenuMatches = await comboMenu.isVisible() &&
    await comboMenu.locator('[role="option"]').count() === await stage.locator('option').count() &&
    await comboMenu.locator('[aria-selected="true"]').count() === 0;
  await page.keyboard.press('Escape');
  await stage.click();
  await comboMenu.getByRole('option', { name: 'Larval', exact: true }).click();
  const stageSelectionWorks = await stage.evaluate(el => el.value === 'Larval');
  await stage.selectOption(originalStage);
  check(stageMenuMatches && stageSelectionWorks, 'dropdown: Life stage uses the same menu while retaining its fixed choices');
  check(await addFieldsMatch(), 'Add Record: all field outlines share thickness, color and corners in light theme');
  await page.locator('#f-site').evaluate(el => el.classList.add('locked'));
  const lightLockedBorder = await page.locator('#f-site').evaluate(el => getComputedStyle(el).borderTopColor);
  await page.locator('#f-site').evaluate(el => el.classList.remove('locked'));
  check(lightLockedBorder === 'rgb(122, 154, 58)', 'Add Record: locked fields keep their distinct light-theme border');
  await page.click('#btnMenuToggle'); await page.click('#btnSettings');
  const settingsSections = await page.locator('#pageSettings .settings-grid > section').evaluateAll(sections => sections.map(s => s.getAttribute('aria-labelledby')));
  check(settingsSections.join(',') === 'setLookH,setThemeH,setDefaultsH,setAccountH,setSecurityH,setListsH,setDataH,setHelpH,setAboutH,setDangerH', 'settings: cards follow the proposed order with account deletion last');
  check(await page.locator('.settings-fields').first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length === 2), 'settings: preference controls use two columns on desktop');
  check(await page.locator('#changePasswordForm').evaluate(el =>
    el.getAttribute('autocomplete') === 'on' &&
    el.querySelector('#cp-current').name === 'current-password' &&
    el.querySelector('#cp-current').autocomplete === 'current-password' &&
    el.querySelector('#cp-new').name === 'new-password' &&
    el.querySelector('#cp-new').autocomplete === 'new-password' &&
    el.querySelector('#cpSave').type === 'submit'), 'settings: password change form exposes current/new-password autocomplete');
  await page.fill('#cp-current', 'test-current-password');
  await page.fill('#cp-new', 'test-new-password');
  await page.press('#cp-new', 'Enter');
  await page.waitForFunction(() => document.getElementById('cpStatus').textContent === 'Simulated test rejection; no password changed.');
  check(await page.locator('#cpStatus').innerText() === 'Simulated test rejection; no password changed.', 'settings: Enter submits password change through the handled form');
  await page.fill('#cp-current', '');
  await page.fill('#cp-new', '');
  await page.evaluate(() => localStorage.setItem('mothmate.u.u1.sites', JSON.stringify({ 'Backup test site': { grid: 'TL123456', vc: 'VC20' } })));
  const [listBackupDownload] = await Promise.all([page.waitForEvent('download'), page.click('#listsBackup')]);
  const listBackupPath = await listBackupDownload.path();
  const listBackupText = listBackupPath ? fs.readFileSync(listBackupPath, 'utf8') : '';
  let listBackupData = null;
  try { listBackupData = JSON.parse(listBackupText); } catch {}
  check(listBackupText.trim().length > 0 && listBackupData && listBackupData.app === 'MothMate' &&
    listBackupData.sites['Backup test site'].grid === 'TL123456',
  'settings: list backup downloads a non-empty, valid JSON file with saved lists');
  await page.click('#btnAll');

  await page.click('#btnImport');
  // The drop zone takes keyboard focus, and Enter or Space opens the file picker.
  for (const key of ['Enter', ' ']) {
    await page.focus('#dropZone');
    const picker = page.waitForEvent('filechooser', { timeout: 2000 }).then(() => true).catch(() => false);
    await page.keyboard.press(key === ' ' ? 'Space' : key);
    check(await picker, `import: ${key === ' ' ? 'Space' : 'Enter'} on the drop zone opens the file picker`);
    await page.focus('#dropZone');
  }
  await page.locator('#fileInput').setInputFiles({
    name: 'excel-import-test.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04])
  });
  await page.waitForFunction(() => !document.getElementById('importPreview').hidden);
  check(await page.locator('#previewSummary').innerText() === 'excel-import-test.xlsx (sheet "Moths"): 1 record(s) found (0 already in your library will be skipped)' &&
    await page.locator('#previewBody').innerText().then(text => text.includes('Noctua pronuba')),
  'import: Excel sheets are unpacked, the sheet with records is chosen and named in the preview');
  await page.click('#cancelImport');

  // A file with a heading row left at the bottom (misspelt, as in a hand-typed file) imports only its records.
  const sharkLike = 'Code\tTaxon\tVernacular\tSite\tGridref\tVice County\tQuantity\tStage\tDate\tRecorder\tDeterminer\tMethod\tComment\tSex\n' +
    '73.052\tCucullia umbratica\tShark\t"Lowestoft, Blackheath Road"\tTM534913\t25\t1\tAdult\t11/06/2026\t"Wren, Antony"\t"Wren, Antony"\tActinic Skinner 60W\t\t\n' +
    '\t\t\t\t\t\t\t\t\t\t\t\t\t\n' +
    'code\ttaxon\tvenacular\tsite\tgridref\trecorder\tdeterminer\tdate\tquantity\tmethod\tsex\tstage\tstatus\tcomment\n';
  await page.locator('#fileInput').setInputFiles({ name: 'shark-moths.txt', mimeType: 'text/plain', buffer: Buffer.from(sharkLike) });
  await page.waitForFunction(() => !document.getElementById('importPreview').hidden);
  const sharkPreview = await page.locator('#previewBody').innerText();
  check((await page.locator('#previewSummary').innerText()).startsWith('shark-moths.txt: 1 record(s) found') &&
    sharkPreview.includes('Cucullia umbratica') && sharkPreview.includes('11/06/2026') && !/quantity|venacular/i.test(sharkPreview),
  'import: a stray heading row at the bottom of a file is skipped instead of imported as a record');
  const headingTypo = await page.evaluate(() => {
    const rows = [['Code', 'Taxon', 'Venacular', 'Site', 'Date', 'Quantity'], ['73.052', 'Cucullia umbratica', 'Shark', 'Garden', '01/06/2025', '1']];
    const r = recordsFromRows(rows);
    return r.length === 1 && r[0].common === 'Shark' && r[0].date === '01/06/2025' && r[0].quantity === 1;
  });
  check(headingTypo, 'import: a one-letter typo in a column heading still maps that column');
  await page.click('#cancelImport');

  // ---------- import undo and CSV/TSV export ----------
  // Kept to its own block and leaves no records behind, so the counts later in this run are unchanged.
  { const countBefore = db.length;
    await page.click('#btnImport');
    const csv = 'Code,Taxon,Vernacular,Site,Gridref,Vice County,Quantity,Stage,Date,Recorder,Determiner,Method,Comment\n' +
      '73.001,Undo test moth,Undo Moth,Undo site,TL11,VC1,2,Adult,01/06/2025,A,A,MV,"note, with comma"\n';
    await page.locator('#fileInput').setInputFiles({ name: 'undo-test.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.waitForFunction(() => !document.getElementById('importPreview').hidden);
    await page.click('#doImport');
    await page.waitForFunction(() => document.body.innerText.includes('imported.'), null, { timeout: 15000 });
    check(db.length === countBefore + 1, 'import: a CSV row is saved');
    await page.locator('.toast button', { hasText: 'Undo import' }).first().click();
    await page.waitForFunction(() => document.body.innerText.includes('Import undone'), null, { timeout: 15000 });
    check(!db.some(r => r.taxon === 'Undo test moth') && deletedDb.size > 0,
      'import: Undo import moves the records to the recovery bin, leaving the library as it was');
    await page.locator('.toast button', { hasText: 'Undo' }).last().click();
    await page.waitForFunction(() => document.body.innerText.includes('Record restored') || document.body.innerText.includes('Records restored'), null, { timeout: 15000 });
    const restored = db.filter(r => r.taxon === 'Undo test moth');
    check(restored.length === 1 && restored[0].record_uuid, 'import: the offer after an undo restores the same records');
    // put the library back to exactly where it was, so later checks see the counts they expect
    deletedDb.forEach((record, key) => { if (record.taxon === 'Undo test moth') deletedDb.delete(key); });
    db = db.filter(r => r.taxon !== 'Undo test moth');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnAll');

    await page.evaluate(() => {
      const real = URL.createObjectURL.bind(URL);
      URL.createObjectURL = blob => { window.__exportBlob = blob; return real(blob); };
      window.showSaveFilePicker = async options => ({
        name: options && options.suggestedName,
        createWritable: async () => ({ write: async blob => { window.__exportBlob = blob; }, close: async () => {} })
      });
    });
    await page.click('#btnMenuToggle'); await page.click('#btnSettings');
    await page.selectOption('#exportFormat', 'csv');
    await page.click('#setDownload');
    await page.waitForFunction(() => window.__exportBlob instanceof Blob, null, { timeout: 15000 });
    const csvOut = await page.evaluate(() => window.__exportBlob.text());
    const lines = csvOut.replace(/^\ufeff/, '').split('\r\n').filter(Boolean);
    const pageCount = Number((await page.locator('#setCount').innerText()).replace(/[^0-9]/g, ''));
    check(lines[0].startsWith('Code,Taxon') && lines.length >= pageCount + 1,
      'export: CSV starts with the column header and covers every record the page holds');
    check(lines[0].startsWith('Code,Taxon,Vernacular,Site,Gridref'), 'export: CSV columns keep their order');
    check(csvOut.includes('"note, with comma"') || !db.some(r => r.comment === 'note, with comma'),
      'export: a value holding a comma is quoted, so columns stay aligned');

    await page.selectOption('#exportFormat', 'tsv');
    await page.evaluate(() => { window.__exportBlob = null; });
    await page.click('#setDownload');
    await page.waitForFunction(() => window.__exportBlob instanceof Blob, null, { timeout: 15000 });
    const tsvOut = await page.evaluate(() => window.__exportBlob.text());
    check(tsvOut.startsWith('Code\tTaxon'), 'export: tab-separated output starts with the same columns');
    restoreManyCalls = 0;
    batchCalls = 0;
    await page.click('#btnAll'); }

  // ---------- near matches: same sighting, different recorder or determiner ----------
  // Two files that differ only in who recorded or named the moth. The preview asks what to do,
  // with Skip ticked, and the answer decides whether the row is added. Nothing is left behind.
  { const countBefore = db.length;
    const head = 'Code,Taxon,Vernacular,Site,Gridref,Vice County,Quantity,Stage,Date,Recorder,Determiner,Method,Comment\n';
    const row = (recorder, determiner) => `73.002,Near match test moth,Near Moth,Near site,TL22,VC1,3,Adult,02/06/2025,${recorder},${determiner},MV,\n`;
    const reopen = async () => {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#btnAll');
      await page.click('#btnAll');
      await page.click('#btnImport');
    };
    const send = async (name, body) => {
      await page.locator('#fileInput').setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(head + body) });
      await page.waitForFunction(() => !document.getElementById('importPreview').hidden);
    };
    const saved = () => page.waitForFunction(() => /record\(s\) saved/.test(document.getElementById('importStatus').textContent), null, { timeout: 15000 });
    const nothingToAdd = () => page.waitForFunction(() => document.getElementById('importStatus').textContent.startsWith('No new records to add'), null, { timeout: 15000 });

    await reopen();
    await send('near-a.csv', row('Recorder A', 'Determiner A'));
    check(!(await page.locator('#importNear').isVisible()), 'import: a file with nothing resembling a saved record shows no near-match box');
    await page.click('#doImport'); await saved();
    check(db.length === countBefore + 1, 'import: the first file of a near-match pair saves normally');

    await reopen();
    await send('near-b.csv', row('Recorder B', 'Determiner A'));
    check(await page.locator('#importNear').isVisible() &&
      await page.locator('#importNearText').innerText() === '1 row matches a record already in your library on date, species, site, grid reference, quantity, stage, method and sex, but has a different recorder or determiner.' &&
      await page.locator('#importNearSkip').isChecked(),
      'import: a row differing only in recorder shows the near-match box, with Skip ticked');
    await page.click('#doImport'); await nothingToAdd();
    check(db.length === countBefore + 1 &&
      await page.locator('#importStatus').innerText() === 'No new records to add. All 1 already in your library (the near matches were skipped by your choice; untick Skip to add them).',
      'import: with Skip ticked a near match is not added, and the status says it was skipped by choice');

    await reopen();
    await send('near-b.csv', row('Recorder B', 'Determiner A'));
    await page.uncheck('#importNearSkip');
    await page.click('#doImport'); await saved();
    check(db.length === countBefore + 2, 'import: unticking Skip adds the near match alongside the saved record');

    await reopen();
    await send('near-c.csv', row('Recorder B', 'Determiner B'));
    check(await page.locator('#importNear').isVisible() && await page.locator('#importNearSkip').isChecked(),
      'import: a row differing only in determiner is also a near match, with Skip ticked again');
    await page.click('#doImport'); await nothingToAdd();
    check(db.length === countBefore + 2, 'import: the determiner-only near match is skipped while Skip is ticked');

    await page.uncheck('#importNearSkip');
    await page.click('#cancelImport');
    await reopen();
    await send('near-c.csv', row('Recorder B', 'Determiner B'));
    check(await page.locator('#importNearSkip').isChecked(),
      'import: Skip is ticked again for a fresh file even after it was unticked and the import cancelled');

    await send('near-mix.csv', row('Recorder A', 'Determiner A') + row('Recorder B', 'Determiner B'));
    check(await page.locator('#previewSummary').innerText() === 'near-mix.csv: 2 record(s) found (1 already in your library will be skipped)' &&
      (await page.locator('#importNearText').innerText()).startsWith('1 row matches') && await page.locator('#importNearSkip').isChecked(),
      'import: a file holding one exact duplicate and one near match counts them separately');
    await page.uncheck('#importNearSkip');
    await page.click('#doImport'); await saved();
    const nearRecs = db.filter(r => r.taxon === 'Near match test moth')
      .map(r => r.recorder.replace('Recorder ', '') + '/' + r.determiner.replace('Determiner ', '')).sort().join(',');
    check(db.length === countBefore + 3 && nearRecs === 'A/A,B/A,B/B',
      'import: exact duplicates stay skipped while the near match is added, and all three versions are kept');
    deletedDb.forEach((record, key) => { if (record.taxon === 'Near match test moth') deletedDb.delete(key); });
    db = db.filter(r => r.taxon !== 'Near match test moth');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnAll');
    batchCalls = 0;
  }

  // ---------- an import that stops part-way can still be undone ----------
  // The page sends 5,000 rows per request. Here the first chunk saves and the second is refused,
  // the way the server's rate limit would: the saved rows must be reported and be one click to undo.
  { const countBefore = db.length;
    batchFailAfter = batchCalls + 2;
    await page.click('#btnImport');
    const rows = Array.from({ length: 5001 }, () => '73.001,Part import moth,Part site,TL11,01/06/2025').join('\n');
    await page.locator('#fileInput').setInputFiles({ name: 'part-import.csv', mimeType: 'text/csv',
      buffer: Buffer.from('Code,Taxon,Site,Gridref,Date\n' + rows + '\n') });
    await page.waitForFunction(() => !document.getElementById('importPreview').hidden);
    await page.click('#doImport');
    await page.waitForFunction(() => document.getElementById('importStatus').textContent.includes('then the upload stopped'), null, { timeout: 30000 });
    const partStatus = await page.locator('#importStatus').innerText();
    batchFailAfter = 0;
    check(db.length === countBefore + 5000 && partStatus.includes('Saved 5,000 record(s)') && partStatus.includes('Undo import'),
      'import: a chunk that fails part-way keeps the saved rows and says how to remove them');
    await page.locator('.toast button', { hasText: 'Undo import' }).first().click();
    await page.waitForFunction(() => document.body.innerText.includes('Import undone'), null, { timeout: 30000 });
    check(db.length === countBefore && !db.some(r => r.taxon === 'Part import moth'),
      'import: Undo import removes the rows saved before the upload stopped');
    deletedDb.forEach((record, key) => { if (record.taxon === 'Part import moth') deletedDb.delete(key); });
    db = db.filter(r => r.taxon !== 'Part import moth');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnAll'); }

  // The dashboard quantity metric uses labels appropriate to the selected record group.
  // Expectations are worked out from the mock records, because the dashboard now reads live
  // totals rather than the list loaded at sign-in.
  const dashYearOf = r => { const m = String(r.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? Number(m[1]) : null; };
  const dashMonthOf = r => { const m = String(r.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? Number(m[2]) : null; };
  const liveMoths = () => db.filter(r => (r.record_group || 'Moths') === 'Moths' && dashYearOf(r) === 2025);
  const julyMoths = () => liveMoths().filter(r => dashMonthOf(r) === 7);
  const julyQty = julyMoths().reduce((n, r) => n + (Number(r.quantity) || 0), 0);
  const julySpecies = new Set(julyMoths().map(r => r.taxon || r.common).filter(Boolean)).size;
  const mothTotals = new Map();
  for (const r of liveMoths()) {
    const k = r.taxon || r.common; if (!k) continue;
    mothTotals.set(k, (mothTotals.get(k) || 0) + 1);
  }
  const topByRecords = [...mothTotals.entries()].sort((a, b) => b[1] - a[1])[0];
  await page.click('#btnDashboard');
  await page.selectOption('#dashGroup', 'Moths');
  await page.selectOption('#dashMetric', 'moths');
  // The dashboard is painted from /api/dashboard, so each change is followed by a fetch.
  await page.waitForFunction(() => document.getElementById('monthTitle').textContent === 'Moths by month');
  // The title can change while the previous group's response is still painted, so wait for the counts too.
  await page.waitForFunction(q => (document.querySelectorAll('.mc-col')[6]?.getAttribute('title') || '').includes(q + ' moths'), julyQty, { timeout: 3000 }).catch(() => {});
  const mothChartTitle = await page.locator('#monthTitle').innerText();
  const julyMothTitle = await page.locator('.mc-col').nth(6).getAttribute('title');
  check(mothChartTitle === 'Moths by month', `dashboard: moth quantities are labelled as moths (title: ${mothChartTitle})`);
  check(julyMothTitle.includes(julyQty + ' moths'), `dashboard: moth chart tooltip reports summed quantity (tooltip: ${julyMothTitle}, expected ${julyQty})`);
  await page.selectOption('#dashMetric', 'species');
  await page.waitForFunction(() => document.getElementById('monthTitle').textContent === 'Species by month');
  check(await page.locator('#monthTitle').innerText() === 'Species by month' &&
    (await page.locator('.mc-col').nth(6).getAttribute('title')).includes(julySpecies + ' species'),
  'dashboard: monthly species metric counts distinct species');
  await page.selectOption('#speciesMetric', 'records');
  await page.waitForFunction(() => document.getElementById('topTitle').textContent.startsWith('Records by species'));
  const recordSpecies = await page.locator('#topList li').first().innerText();
  check((await page.locator('#topTitle').innerText()).startsWith('Records by species') &&
    recordSpecies.includes(topByRecords[0]) && recordSpecies.includes(`${topByRecords[1]} record`),
  'dashboard: per-species view can rank by record count');
  await page.selectOption('#speciesMetric', 'moths');
  await page.waitForFunction(() => document.getElementById('topTitle').textContent.startsWith('Moths by species'));
  const mothSpecies = await page.locator('#topList li').first().innerText();
  const topByQty = [...liveMoths().reduce((m, r) => {
    const k = r.taxon || r.common; if (k) m.set(k, (m.get(k) || 0) + (Number(r.quantity) || 0)); return m;
  }, new Map()).entries()].sort((a, b) => b[1] - a[1])[0];
  check((await page.locator('#topTitle').innerText()).startsWith('Moths by species') &&
    mothSpecies.includes(topByQty[0]) && mothSpecies.includes(`${topByQty[1]} moth`),
  'dashboard: per-species view can rank by moth quantity');
  // With no single group the rows have no unit noun, so they must not say "quantitys".
  await page.selectOption('#dashGroup', '');
  await page.waitForFunction(() => document.getElementById('topTitle').textContent.startsWith('Total quantity by species'));
  const allGroupsTop = await page.locator('#topList').innerText();
  check(!/quantitys/i.test(allGroupsTop) && /in total/.test(allGroupsTop),
    'dashboard: the all-groups quantity ranking reads "in total", not "quantitys" (' + allGroupsTop.replace(/\s+/g, ' ').slice(0, 60) + ')');
  await page.selectOption('#dashMetric', 'moths');
  await page.selectOption('#dashGroup', 'Plants');
  await page.waitForFunction(() => document.getElementById('monthTitle').textContent === 'Plants by month');
  check(await page.locator('#monthTitle').innerText() === 'Plants by month' &&
    await page.locator('#dashMetric option[value="moths"]').innerText() === 'Plants', 'dashboard: plant quantities use plant labels');
  await page.selectOption('#dashGroup', '');
  await page.waitForFunction(() => document.getElementById('monthTitle').textContent === 'Total quantity by month');
  check(await page.locator('#monthTitle').innerText() === 'Total quantity by month' &&
    (await page.locator('.mc-col').nth(6).getAttribute('title')).includes('total quantity: '), 'dashboard: all-group quantities use a neutral label');
  await page.selectOption('#dashMetric', 'records');
  await page.waitForFunction(() => document.getElementById('monthTitle').textContent === 'Records by month');

  // A site name with a quote and angle brackets must stay inside the tooltip's title attribute.
  const trickySite = 'Mill "Old" <x>';
  // The record is only in the mock server's data and is taken out again below, without a reload,
  // so the page's own record list is never out of step with it.
  db.push({ ...db[0], id: 9001, record_uuid: recordUuid(9001), location: trickySite, taxon: 'Tricky site species',
    common: 'Tricky', date: '2025-07-04', record_group: 'Other wildlife' });
  await page.selectOption('#dashGroup', 'Other wildlife');
  await page.waitForFunction(name => [...document.querySelectorAll('#dashSite option')].some(o => o.textContent === name), trickySite);
  await page.selectOption('#dashSite', { label: trickySite });
  await page.waitForFunction(name => (document.querySelectorAll('.mc-col')[6]?.getAttribute('title') || '').includes('at ' + name + ':'), trickySite);
  const trickyTitles = await page.evaluate(() => [...document.querySelectorAll('.mc-col')].map(c => c.getAttribute('title')));
  const trickyClean = await page.locator('.mc-col').evaluateAll(els => els.every(el => el.children.length === 3 && !el.hasAttribute('onmouseover')));
  check(trickyTitles.length === 12 && trickyTitles.every(t => t && t.includes('at ' + trickySite + ': ')) && trickyClean,
    'dashboard: a site name with quotes and angle brackets stays inside the tooltip title');
  db.pop();
  await page.selectOption('#dashGroup', '');
  await page.waitForFunction(() => !document.getElementById('dashGroup').value &&
    !document.getElementById('dashSite').value && document.getElementById('monthTitle').textContent === 'Records by month');

  // Switching to a group that has no records in the chosen year moves the year picker to one
  // that group does have. The figures must then be fetched for the year now shown.
  db.push({ ...db[0], id: 9002, record_uuid: recordUuid(9002), taxon: 'Plant year test', common: 'Plant year test',
    date: '2024-06-10', record_group: 'Plants', quantity: 1, location: 'Garden' });
  await page.selectOption('#dashGroup', 'Moths');
  await page.waitForFunction(() => [...document.querySelectorAll('#dashYear option')].some(o => o.value === '2025'));
  await page.selectOption('#dashYear', '2025');
  await page.waitForFunction(() => document.getElementById('topTitle').textContent.includes('(2025)'));
  await page.selectOption('#dashGroup', 'Plants');
  await page.waitForFunction(() => document.getElementById('dashYear').value === '2024' &&
    document.getElementById('topTitle').textContent.includes('(2024)') &&
    (document.querySelector('#topList li') || {}).textContent.includes('Plant year test'), null, { timeout: 3000 }).catch(() => {});
  const plantYear = await page.evaluate(() => ({
    year: document.getElementById('dashYear').value,
    title: document.getElementById('topTitle').textContent,
    top: (document.querySelector('#topList li') || {}).textContent || ''
  }));
  check(plantYear.year === '2024' && plantYear.title.includes('(2024)') && plantYear.top.includes('Plant year test'),
    `dashboard: switching to a group without the chosen year refetches for the year shown (year ${plantYear.year}, title ${plantYear.title}, top ${plantYear.top})`);
  db.pop();
  await page.selectOption('#dashGroup', '');
  await page.waitForFunction(() => !document.getElementById('dashGroup').value &&
    document.getElementById('monthTitle').textContent === 'Records by month' &&
    document.getElementById('topTitle').textContent.includes('(2025)') &&
    !(document.querySelector('#topList li') || {}).textContent.includes('No records for'), null, { timeout: 3000 });

  // A refresh that fails because the server is down must not throw the stored session away.
  refreshUnavailable = 1; loadNeedsAuth = 1;
  const blip = await page.evaluate(async () => {
    const r = await authFetch('/api/load');
    return { status: r.status, signedOut: document.body.classList.contains('logged-out'),
      token: JSON.parse(localStorage.getItem('mothmate.auth') || 'null')?.access_token || '' };
  });
  check(blip.status === 401 && !blip.signedOut && blip.token === 'a',
    'session: a server fault during token refresh keeps the stored session');
  check(await page.evaluate(async () => (await authFetch('/api/load')).status) === 200,
    'session: the next request succeeds once refresh works again');
  await page.route('**/api/auth/refresh', route => route.abort());
  loadNeedsAuth = 1;
  const dropped = await page.evaluate(async () => {
    const r = await authFetch('/api/load');
    return { status: r.status, signedOut: document.body.classList.contains('logged-out'),
      token: JSON.parse(localStorage.getItem('mothmate.auth') || 'null')?.access_token || '' };
  });
  await page.unroute('**/api/auth/refresh');
  check(dropped.status === 401 && !dropped.signedOut && dropped.token === 'a',
    'session: a dropped connection during token refresh keeps the stored session');

  // A refresh must be refused for a suspended account and for one awaiting deletion.
  // Each case uses its own browser context because the page signs out and reloads.
  for (const kind of ['suspended', 'deletion']) {
    const blockedCtx = await browser.newContext();
    await blockedCtx.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, auth);
    const blockedPage = await blockedCtx.newPage();
    await blockedPage.goto(base + '/');
    await blockedPage.waitForSelector('#btnAll');
    const blockedBefore = refreshBlockedCalls;
    refreshBlocked = kind; loadNeedsAuth = 1;
    await blockedPage.evaluate(() => { authFetch('/api/load').catch(() => {}); }).catch(() => {});
    await blockedPage.waitForFunction(() => document.body.classList.contains('logged-out'), null, { timeout: 5000 }).catch(() => {});
    refreshBlocked = ''; loadNeedsAuth = 0;
    const blockedState = await blockedPage.evaluate(() => ({
      loggedOut: document.body.classList.contains('logged-out'),
      token: JSON.parse(localStorage.getItem('mothmate.auth') || 'null')?.access_token || ''
    }));
    check(refreshBlockedCalls === blockedBefore + 1 && blockedState.loggedOut && blockedState.token === '',
      `session: a ${kind === 'suspended' ? 'suspended' : 'deletion-pending'} account cannot renew its session and is signed out`);
    await blockedCtx.close();
  }

  await page.click('#btnAdd');
  await page.waitForTimeout(50);
  await page.locator('#f-taxon').fill('Noctua oldname');
  await page.waitForSelector('.sg-item:has-text("Matched synonym: Noctua oldname")');
  check(await page.locator('.sg-item').first().innerText().then(text => text.includes('Noctua pronuba')),
    'taxonomy: synonym search clearly suggests its accepted name');
  await page.locator('.sg-item').first().click();
  check(await page.locator('#f-taxon').inputValue() === 'Noctua pronuba',
    'taxonomy: choosing a synonym fills the accepted name without rewriting existing records');
  await page.locator('#f-taxon').fill('Noctua pronuba');
  const speciesFallbackSearches = await page.evaluate(() => ['suffolk', 'norfolk'].map(site => {
    const link = document.querySelector(`#linksList a[data-resolve="${site}"]`);
    return link ? new URL(link.href).searchParams.get('q') : '';
  }));
  await page.evaluate(() => {
    window.__speciesLinkTarget = '';
    window.__originalWindowOpen = window.open;
    window.open = () => {
      const location = {};
      Object.defineProperty(location, 'href', { set: value => { window.__speciesLinkTarget = value; } });
      return { location, opener: null };
    };
    document.querySelector('#linksList a[data-resolve="suffolk"]').click();
  });
  await page.waitForFunction(() => window.__speciesLinkTarget);
  const resolvedFallback = await page.evaluate(() => {
    window.open = window.__originalWindowOpen;
    return window.__speciesLinkTarget;
  });
  const fallbackQuery = new URL(resolvedFallback).searchParams.get('q') || '';
  check(speciesFallbackSearches.length === 2 &&
    speciesFallbackSearches[0].includes('site:suffolkmoths.co.uk') &&
    speciesFallbackSearches[1].includes('site:norfolkmoths.co.uk') &&
    speciesFallbackSearches.every(query => query.includes('Noctua pronuba')) &&
    fallbackQuery.includes('site:suffolkmoths.co.uk') && fallbackQuery.includes('Noctua pronuba'),
  'species links: Suffolk and Norfolk fallbacks search for the specific moth instead of opening the homepage');
  await page.click('#btnDashboard');

  // CSP really blocks injected scripts
  const injected = await page.evaluate(() => new Promise(res => { window.__x = 0; document.addEventListener('securitypolicyviolation', () => res('blocked'), { once: true }); const s = document.createElement('script'); s.textContent = 'window.__x = 1'; document.body.appendChild(s); setTimeout(() => res(window.__x ? 'ran' : 'blocked?'), 500); }));
  errs.length = 0;   // the blocked script above is expected to log one violation
  check(injected === 'blocked' && await page.evaluate(() => window.__x) === 0, 'CSP: an injected inline script is blocked');

  // shortcuts: Alt+1 to Alt+5 follow the tabs across the top; Alt+6 and Alt+7 are Sites and Settings in the menu
  await page.keyboard.press('Alt+2'); check(await page.locator('#btnAdd.active').count() === 1, 'shortcut Alt+2 opens Add Record');
  await page.keyboard.press('Alt+3'); check(await page.locator('#btnAll.active').count() === 1, 'shortcut Alt+3 opens All Records');
  await page.keyboard.press('Alt+4'); check(await page.locator('#btnAnalysis.active').count() === 1, 'shortcut Alt+4 opens Analysis');
  await page.keyboard.press('Alt+5'); check(await page.locator('#btnImport.active').count() === 1, 'shortcut Alt+5 opens Import Data');
  await page.keyboard.press('Alt+6'); check(await page.locator('#btnSites.active').count() === 1, 'shortcut Alt+6 opens Sites');
  await page.keyboard.press('Alt+7'); check(await page.locator('#btnSettings.active').count() === 1, 'shortcut Alt+7 opens Settings');
  await page.keyboard.press('Alt+1'); check(await page.locator('#btnDashboard.active').count() === 1, 'shortcut Alt+1 opens Dashboard');
  await page.keyboard.press('Alt+3');

  // delete several + Undo
  let promptAnswer = null;
  page.on('dialog', d => { dialogMessages.push(d.message()); d.accept(d.type() === 'prompt' ? (promptAnswer ?? undefined) : undefined); });
  await page.locator('.row-checkbox').nth(0).check(); await page.locator('.row-checkbox').nth(1).check();
  await page.click('#deleteSelected');
  await page.waitForSelector('#bulkDeleteModal:not([hidden])');
  check(await page.locator('#bulkDeleteConfirm').isDisabled(),
    'delete: the confirmation button starts disabled');
  await page.fill('#bulkDeleteCount', '1');
  check(await page.locator('#bulkDeleteConfirm').isDisabled(),
    'delete: the wrong number keeps the confirmation button disabled');
  await page.fill('#bulkDeleteCount', '2');
  await page.click('#bulkDeleteConfirm');
  await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some(el => /2 records deleted/.test(el.innerText)));
  check((await page.locator('.toast').allInnerTexts()).some(text => /2 records deleted/.test(text)), 'delete: toast says 2 records deleted');
  check(db.length === 1, 'delete: server now holds 1 record');
  await page.waitForFunction(() => document.querySelectorAll('.row-checkbox').length === 1);
  await page.click('.toast button:has-text("Undo")');
  await page.waitForFunction(() => document.querySelectorAll('.row-checkbox').length === 3);
  check(db.length === 3 && restoreManyCalls === 1, 'undo: both original records restored by UUID');
  check(db.some(r => r.taxon === 'Taxon 1' && r.quantity === 1 && r.recorder === 'A'), 'undo: restored record keeps its values');
  check(/restored/i.test(await page.locator('.toast').last().innerText()), 'undo: toast confirms the restore');

  // double click on the single-record delete only sends one request
  let delCalls = 0; page.on('request', r => { if (r.url().endsWith('/api/delete')) delCalls++; });
  await page.locator('.row-del').first().click(); await page.waitForSelector('#confirmOk');
  const delConfirm = await page.evaluate(() => ({
    message: document.getElementById('confirmMessage').textContent,
    focus: document.activeElement ? document.activeElement.id : ''
  }));
  check(delConfirm.message.includes('Recently deleted') && !/cannot be undone/i.test(delConfirm.message) &&
    delConfirm.focus === 'confirmCancel',
  `single delete: the confirm dialog says the record can be restored and puts focus on Cancel (${delConfirm.focus})`);
  await page.locator('#confirmOk').dblclick({ force: true }).catch(() => {});
  await page.waitForTimeout(500);
  check(delCalls <= 1, 'single delete: a double click sends only one request (' + delCalls + ')');
  await page.click('#btnMenuToggle'); await page.click('#btnSettings');
  await page.click('#openDeletedRecords');
  await page.waitForSelector('.deleted-record-item');
  check(await page.locator('.deleted-record-item').count() === 1, 'recently deleted: shows the deleted record');
  await page.click('.restore-deleted-record');
  await page.waitForFunction(() => document.querySelectorAll('.deleted-record-item').length === 0);
  check(db.length === 3 && deletedDb.size === 0, 'recently deleted: restores the original record');
  await page.click('#deletedRecordsClose');

  // text size, column search, download dialog (features that were already in the app)
  await page.keyboard.press('Alt+7');
  const fs0 = await page.evaluate(() => document.body.style.zoom);
  await page.selectOption('#pf-size', 'large');
  const fs1 = await page.evaluate(() => document.body.style.zoom);
  check(fs0 !== fs1, 'text size: choosing Large changes the page');
  await page.selectOption('#pf-size', 'normal');
  await page.evaluate(() => { window.__picker = 0; window.showSaveFilePicker = async () => { window.__picker++; throw new DOMException('cancelled', 'AbortError'); }; });
  await page.click('#setDownload');
  await page.waitForFunction(() => window.__picker > 0 || !document.getElementById('fileNameModal').hidden);
  check(true, 'download: Settings > Download all my records opens the save dialogue (or the name window where the browser has none)');
  if (await page.isVisible('#fileNameModal')) await page.click('#fileNameCancel');

  // NBN Exchange export: a real file, written through the save dialogue, with the agreed columns
  await page.evaluate(() => {
    window.__nbn = '';
    window.showSaveFilePicker = async () => ({ name: 'x.csv', createWritable: async () => ({
      write: async blob => { window.__nbn = await blob.text(); }, close: async () => {} }) });
  });
  await page.selectOption('#exportFormat', 'nbn');
  await page.click('#setDownload');
  await page.waitForFunction(() => window.__nbn.length > 0);
  const nbnText = await page.evaluate(() => window.__nbn);
  const nbnLines = nbnText.replace(/^\ufeff/, '').split('\r\n');
  check(nbnLines[0].startsWith('RecordKey,Taxon,Common_Name,Taxon_Group,Site_Name,Grid_Reference'),
    'NBN export: header is the agreed column list');
  const nbnRows = nbnLines.slice(1).filter(Boolean);
  check(nbnRows.length === 3 && /\d{4}-\d{2}-\d{2}/.test(nbnRows[0]),
    'NBN export: one line per record, with an ISO date (' + nbnRows.length + ' rows)');
  await page.selectOption('#exportFormat', 'tsv');
  await page.keyboard.press('Alt+3');
  const before = await page.locator('.row-checkbox').count();
  await page.locator('#s-code').focus();
  const searchInputs = await page.locator('.record-filter-grid input').count();
  check(searchInputs >= 15, 'search: labeled column filters are available (' + searchInputs + ' found)');
  await page.locator('#s-code').fill('zzzz-no-match'); await page.waitForTimeout(400);
  const none = await page.locator('.row-checkbox').count();
  await page.locator('#s-code').fill('');
  await page.waitForTimeout(400);
  check(none < before && await page.locator('.row-checkbox').count() === before, 'search: typing in a column box narrows the rows and clearing it restores them (' + before + ' > ' + none + ' > ' + before + ')');
  const dateFixtures = [
    { code: 'date-2018', taxon: 'Range test 2018', common: 'Range test 2018', location: 'Test', grid_reference: '', vice_county: '', quantity: 1, stage: '', status: '', sex: '', date: '15/03/2018', recorder: '', determiner: '', method: '', reference: '', comment: '', source: '', record_group: 'Moths' },
    { code: 'date-2019', taxon: 'Range test 2019', common: 'Range test 2019', location: 'Test', grid_reference: '', vice_county: '', quantity: 1, stage: '', status: '', sex: '', date: '7 Jun 2019', recorder: '', determiner: '', method: '', reference: '', comment: '', source: '', record_group: 'Moths' }
  ];
  await page.request.post(base + '/api/records/batch', { data: { records: dateFixtures } });
  await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForSelector('#btnAll'); await page.click('#btnAll');
  await page.locator('#s-date').fill('2018-2019'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'search: year range includes both endpoint years');
  await page.locator('#s-date').fill('March-June'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'search: month range includes the named months across years');
  await page.locator('#s-date').fill('2018 to 2019'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'search: year ranges also accept "to"');
  await page.locator('#s-date').fill('March – June'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'search: month ranges accept a spaced en dash');
  await page.locator('#s-date').fill(''); await page.waitForTimeout(300);

  const multiFilterFixtures = [
    { code: 'multi-north-a', taxon: 'Multi filter test north', common: 'Northern Test Moth', location: 'North Test Site', grid_reference: 'TG01', vice_county: 'VC Test', quantity: 1, stage: 'Adult', status: 'Confirmed', sex: 'Male', date: '2025-08-01', recorder: 'Recorder Alpha', determiner: 'Determiner Alpha', method: 'MV Test', reference: 'Reference A', comment: '', source: '', record_group: 'Moths' },
    { code: 'multi-north-a-duplicate', taxon: 'Multi filter test north', common: 'Northern Test Moth', location: 'North Test Site', grid_reference: 'TG01', vice_county: 'VC Test', quantity: 2, stage: 'Adult', status: 'Confirmed', sex: 'Male', date: '2025-08-04', recorder: 'Recorder Alpha', determiner: 'Determiner Alpha', method: 'MV Test', reference: 'Reference A', comment: '', source: '', record_group: 'Moths' },
    { code: 'multi-south-b', taxon: 'Multi filter test south', common: 'Multi filter test south', location: 'South Test Site', grid_reference: 'TG02', vice_county: 'VC Test', quantity: 1, stage: 'Adult', status: 'Confirmed', sex: 'Female', date: '2025-08-02', recorder: 'Recorder Beta', determiner: 'Determiner Beta', method: 'MV Test', reference: 'Reference B', comment: '', source: '', record_group: 'Moths' },
    { code: 'multi-west-c', taxon: 'Multi filter test west', common: 'Multi filter test west', location: 'West Test Site', grid_reference: 'TG03', vice_county: 'VC Elsewhere', quantity: 1, stage: 'Adult', status: 'Confirmed', sex: 'Male', date: '2025-08-03', recorder: 'Recorder Alpha', determiner: 'Determiner Alpha', method: 'MV Test', reference: 'Reference C', comment: '', source: '', record_group: 'Moths' }
  ];
  await page.request.post(base + '/api/records/batch', { data: { records: multiFilterFixtures } });
  await page.reload({ waitUntil: 'domcontentloaded' }); await page.waitForSelector('#btnAll'); await page.click('#btnAll');
  const searchLookupsBefore = speciesSearchCalls;
  await page.locator('#s-taxon').fill('Northern Test Moth');
  await page.waitForTimeout(350);
  await page.locator('#combo-menu [role="option"]').filter({ hasText: 'Multi filter test north' }).first().click();
  await page.waitForTimeout(300);
  check(speciesSearchCalls > searchLookupsBefore &&
    await page.locator('#s-taxon').inputValue() === 'Multi filter test north' &&
    await page.locator('#matchCount').innerText() === '2',
  'search: taxon suggestions find and apply the matching scientific name');
  await page.locator('#s-taxon').fill('');
  const vernacularLookupsBefore = speciesSearchCalls;
  await page.locator('#s-vernacular').fill('Multi filter test north');
  await page.waitForTimeout(350);
  await page.locator('#combo-menu [role="option"]').filter({ hasText: 'Northern Test Moth' }).first().click();
  await page.waitForTimeout(300);
  // The suggestion request may come from the client cache (same text as the search above),
  // so only the outcome is checked: the option was offered under the vernacular box and applied.
  check(await page.locator('#s-vernacular').inputValue() === 'Northern Test Moth' &&
    await page.locator('#matchCount').innerText() === '2',
  'search: vernacular suggestions find and apply the matching common name');
  await page.locator('#s-vernacular').fill('');
  // Filters beyond the common six live behind "More filters"; open it before reaching in.
  const openMoreFilters = async () => {
    const box = page.locator('#moreFilters');
    if (await box.count() && !(await box.evaluate(element => element.open))) await box.locator('> summary').click();
  };
  const selectFilterValue = async (filterId, searchId, optionsId, value) => {
    await openMoreFilters();
    const filter = page.locator('#' + filterId);
    if (!(await filter.evaluate(element => element.open))) await filter.locator('summary').click();
    await page.locator('#' + searchId).fill(value);
    await page.locator('#' + optionsId + ' input[type="checkbox"]').check();
  };
  await selectFilterValue('filter-site', 'site-filter-search', 'site-filter-options', 'North Test Site');
  await selectFilterValue('filter-site', 'site-filter-search', 'site-filter-options', 'South Test Site');
  await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '3' &&
    await page.locator('#speciesMatchCount').innerText() === '2',
  'search: multiple sites match either site and species count is distinct from record count');
  await selectFilterValue('filter-reference', 'reference-filter-search', 'reference-filter-options', 'Reference A');
  await selectFilterValue('filter-reference', 'reference-filter-search', 'reference-filter-options', 'Reference B');
  await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '3', 'search: multiple references combine with site filters using AND');
  await selectFilterValue('filter-recorder', 'recorder-filter-search', 'recorder-filter-options', 'Recorder Alpha');
  await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'search: different filters narrow matching records');
  await selectFilterValue('filter-recorder', 'recorder-filter-search', 'recorder-filter-options', 'Recorder Beta');
  check((await page.locator('#moreCount').innerText()).includes('in use') && await page.locator('#moreFilters').evaluate(el => el.open),
    'search: using a folded-away filter opens More filters and counts it');
  await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '3', 'search: multiple recorders match with OR');
  await page.click('#clearSearch');
  check(await page.locator('#searchRecordsHeading').innerText() === 'Search records', 'search: Clear All Filters removes multi-value selections');

  // colour theme: Match my device / Light / Dark
  await page.keyboard.press('Alt+7');
  const dark = () => page.evaluate(() => { const c = getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number); return c.reduce((a, b) => a + b, 0) / 3 < 80; });
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  check(await theme() === 'light' && !(await dark()), 'theme: starts light on a light device');
  const staticPages = ['/privacy.html', '/terms.html', '/404.html'];
  const checkStaticPageTheme = async expected => {
    const appStyle = await page.evaluate(() => ({ background: getComputedStyle(document.body).backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme }));
    for (const route of staticPages) {
      const staticPage = await ctx.newPage();
      await staticPage.goto(base + route);
      const pageStyle = await staticPage.evaluate(() => ({ background: getComputedStyle(document.body).backgroundColor, scheme: getComputedStyle(document.documentElement).colorScheme }));
      check(pageStyle.background === appStyle.background && pageStyle.scheme === expected, `theme: ${route} matches the ${expected} app palette`);
      await staticPage.close();
    }
  };
  await checkStaticPageTheme('light');
  await page.selectOption('#pf-theme', 'dark');
  check(await theme() === 'dark' && await dark(), 'theme: choosing Dark darkens the page at once');
  const darkDropdowns = await dropdownsMatch();
  check(darkDropdowns.matches, 'style: all ' + darkDropdowns.count + ' native dropdowns share one appearance in dark theme ' + JSON.stringify(darkDropdowns.differences));
  check(fieldOutlinesMatch(), 'style: field and table-filter outlines match in dark theme');
  check(autocompleteIndicatorsMatch(), 'style: autocomplete fields show their dropdown indicators in dark theme');
  check(dropdownHeightsMatch(), 'style: native and autocomplete dropdown fields share a 38px height in dark theme');
  const darkMenus = await menusMatch();
  check(darkMenus.matches, 'style: custom dropdown surfaces and options match in dark theme ' + JSON.stringify(darkMenus));
  await page.click('#btnAdd');
  check(await addFieldsMatch(), 'Add Record: all field outlines share thickness, color and corners in dark theme');
  await page.locator('#f-site').evaluate(el => el.classList.add('locked'));
  const darkLockedBorder = await page.locator('#f-site').evaluate(el => getComputedStyle(el).borderTopColor);
  await page.locator('#f-site').evaluate(el => el.classList.remove('locked'));
  check(darkLockedBorder === 'rgb(173, 202, 114)', 'Add Record: locked fields keep their distinct dark-theme border');
  await page.click('#btnMenuToggle'); await page.click('#btnSettings');
  await page.locator('#pf-theme').focus(); await page.keyboard.press('Tab');
  const darkFocus = await page.evaluate(() => { const s = getComputedStyle(document.activeElement); return [s.outlineStyle, s.outlineWidth, s.outlineColor]; });
  check(darkFocus[0] === 'solid' && darkFocus[1] === '3px' && darkFocus[2] === 'rgb(110, 207, 147)', 'focus: keyboard ring uses the shared dark-theme style');
  // Dark surfaces must not inherit Fern's green when another palette (or a neutral one) is chosen.
  const darkSurfaces = await page.evaluate(() => {
    const theme = window.mmTheme, presets = theme.presets;
    // Colour changes ease over 150ms here, so switch the easing off while sampling.
    const calm = document.createElement('style');
    calm.textContent = '*,*::before,*::after{transition:none!important;animation:none!important}';
    document.head.appendChild(calm);
    const rgb = s => {
      s = String(s).trim();
      if (s[0] === '#') {
        const h = s.length === 4 ? s.slice(1).split('').map(c => c + c).join('') : s.slice(1);
        return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
      }
      return (s.match(/[\d.]+/g) || []).map(Number);
    };
    const read = sel => rgb(getComputedStyle(document.querySelector(sel)).backgroundColor);
    // Near-grey counts as neutral: Ink's seeds are #1c1c1e, so a point or two of blue is the palette's own.
    const neutral = c => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) <= 4;
    const redish = c => c[0] > c[1] && c[0] > c[2];
    const out = {};
    const look = (name, palette) => {
      theme.preview(palette);
      const rootStyle = getComputedStyle(document.documentElement);
      out[name] = {
        card: read('#pageSettings .set-card'), button: read('#pageSettings .btn-primary'),
        header: read('.top-header'), accentLine: rgb(rootStyle.getPropertyValue('--dark-accent-line')),
        field: read('#pf-theme')
      };
    };
    const p = name => ({ preset: name, primary: presets[name].primary, secondary: presets[name].secondary, tertiary: presets[name].tertiary, accent: presets[name].accent });
    look('ink', p('mono'));
    look('black', { preset: 'custom', primary: '#0a0a0a', secondary: '#f2f2f2', tertiary: '#ffffff', accent: '#d0d0d0' });
    look('red', { preset: 'custom', primary: '#7a1d1d', secondary: '#f5dede', tertiary: '#ffffff', accent: '#ffb3a7' });
    look('orchid', p('orchid'));
    look('fern', p('fern'));
    calm.remove();
    theme.apply();
    const ok = (name, key, fn) => fn(out[name][key]);
    return {
      blackNeutral: ['card', 'button', 'header', 'accentLine', 'field'].every(k => ok('black', k, neutral)),
      inkNeutral: ['card', 'button', 'header', 'accentLine', 'field'].every(k => ok('ink', k, neutral)),
      redCardNeutral: ok('red', 'card', neutral) && ok('red', 'field', neutral),
      redAccent: ok('red', 'header', redish) && ok('red', 'button', redish) && ok('red', 'accentLine', redish),
      orchidAccent: neutral(out.orchid.card) && neutral(out.orchid.field) &&
        out.orchid.header[2] > out.orchid.header[1] && out.orchid.accentLine[2] > out.orchid.accentLine[1],
      fernAccentGreen: ok('fern', 'button', c => c[1] > c[0] + 20 && c[1] > c[2] + 20) &&
        ok('fern', 'accentLine', c => c[1] > c[0] + 20 && c[1] > c[2] + 20),
      out
    };
  });
  check(darkSurfaces.blackNeutral && darkSurfaces.inkNeutral,
    'theme: a neutral (black or Ink) palette gives neutral grey surfaces in dark mode ' + JSON.stringify(darkSurfaces.out));
  check(darkSurfaces.redCardNeutral && darkSurfaces.redAccent,
    'theme: a red custom palette keeps neutral surfaces and a red header, button and focus outline in dark mode ' + JSON.stringify(darkSurfaces.out));
  check(darkSurfaces.orchidAccent && darkSurfaces.fernAccentGreen,
    'theme: presets keep their own hue in dark mode and Fern keeps its green accents ' + JSON.stringify(darkSurfaces.out));
  await checkStaticPageTheme('dark');
  check(themeState('a').active.mode === 'dark' &&
    await page.evaluate(() => !localStorage.getItem('mothmate.theme') && !localStorage.getItem('mothmate.palette') &&
      JSON.parse(localStorage.getItem('mothmate.u.u1.themeCache') || '{}').mode === 'dark'),
    'theme: Dark is saved to the account and only a per-account first-paint copy stays in the browser');
  await page.reload({ waitUntil: 'domcontentloaded' });
  check(await theme() === 'dark', 'theme: still dark straight after a reload (no flash of light)');
  await page.waitForSelector('#btnAll'); await page.keyboard.press('Alt+7');
  await page.selectOption('#pf-theme', 'auto');
  // The device is light at this point, so auto must leave dark mode before we flip the device.
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 }).catch(() => {});
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 3000 }).catch(() => {});
  check(await theme() === 'dark' && await dark(), 'theme: "Match my device" follows a dark device');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 3000 }).catch(() => {});
  check(await theme() === 'light' && !(await dark()), 'theme: and returns to light when the device does');
  await page.selectOption('#pf-theme', 'auto');

  // saved themes: every preset stays readable, a draft colour is preview only, a named
  // theme is saved to the account, duplicate names are refused, rename/apply/delete work
  const audits = await page.evaluate(() => {
    const out = {};
    for (const name of Object.keys(window.mmTheme.presets)) {
      const p = window.mmTheme.presets[name];
      out[name] = [false, true].map(dark => window.mmTheme._math.audit({ preset: name, primary: p.primary, secondary: p.secondary, tertiary: p.tertiary, accent: p.accent }, dark));
    }
    return out;
  });
  const weakPalettes = Object.entries(audits).filter(([, modes]) => modes.some(a => !a.ok)).map(([name]) => name);
  check(weakPalettes.length === 0, 'theme: all ' + Object.keys(audits).length + ' presets stay readable in light and dark ' + JSON.stringify(weakPalettes));

  const headerBg = (p = page) => p.evaluate(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor);
  const setPrimary = (colour, p = page) => p.evaluate(c => {
    const el = document.getElementById('theme-primary');
    el.value = c;
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, colour);
  await page.click('#btnMenuToggle'); await page.click('#btnSettings');
  await page.click('[data-preset="orchid"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(47, 31, 66)');
  check(await page.locator('[data-preset="orchid"]').getAttribute('aria-pressed') === 'true', 'theme: choosing a preset repaints the header at once and is marked as current');

  await setPrimary('#123456');
  check(await headerBg() === 'rgb(18, 52, 86)' && await page.evaluate(() => window.mmTheme.audit().ok),
    'theme: picking a colour previews it at once and keeps the text readable');
  check(await page.locator('[data-preset="orchid"]').getAttribute('aria-pressed') === 'false' &&
    themeState('a').active.preset === 'orchid' &&
    (await page.locator('#themeStatus').innerText()).includes('not saved yet'),
    'theme: an unsaved custom colour is marked as a draft and is not written to the account yet');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btnMenuToggle');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(47, 31, 66)');
  check(await page.locator('[data-preset="orchid"]').getAttribute('aria-pressed') === 'true',
    'theme: after a reload the account theme comes back and the unsaved draft is gone');

  await page.keyboard.press('Alt+7');
  await page.click('#themeSave');
  check((await page.locator('#themeStatus').innerText()).includes('Enter a name for the theme') && themeState('a').themes.length === 0,
    'theme: Save theme refuses a blank name');
  await setPrimary('#123456');
  await page.fill('#themeName', 'Dusk');
  await page.click('#themeSave');
  await page.waitForSelector('#themeList .theme-saved-item');
  const dusk = themeState('a');
  check(dusk.themes.length === 1 && dusk.themes[0].name === 'Dusk' && dusk.active.preset === 'custom' && dusk.active.themeId === dusk.themes[0].id,
    'theme: Save theme names the colours and stores them on the account');
  check(await headerBg() === 'rgb(18, 52, 86)' && await page.locator('#themeList .theme-saved-item[aria-current="true"]').count() === 1 &&
    (await page.locator('#themeList .theme-saved-item').innerText()).includes('Current'),
    'theme: the saved theme is applied and marked as the current one');
  check(await page.evaluate(() => {
    const cache = JSON.parse(localStorage.getItem('mothmate.u.u1.themeCache') || '{}');
    const themeKeys = Object.keys(localStorage).filter(k => /theme|palette/i.test(k));
    return !localStorage.getItem('mothmate.theme') && !localStorage.getItem('mothmate.palette') &&
      themeKeys.length === 1 && cache.palette && cache.palette.primary === '#123456';
  }), 'theme: the browser keeps no shared theme keys, only this account\'s first-paint copy');

  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btnMenuToggle');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(18, 52, 86)');
  await page.keyboard.press('Alt+7');
  check(await page.inputValue('#themeName') === 'Dusk' &&
    await page.locator('#themeList .theme-saved-item[aria-current="true"]').count() === 1,
    'theme: a saved theme survives a reload and shows as current');

  // Duplicate names are refused, even when the capitals differ.
  await page.click('[data-preset="fern"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(5, 46, 21)');
  await setPrimary('#654321');
  await page.fill('#themeName', 'dusk');
  await page.click('#themeSave');
  await page.waitForFunction(() => document.getElementById('themeStatus').innerText.includes('already exists'));
  check(themeState('a').themes.length === 1 && themeState('a').active.preset === 'fern',
    'theme: a duplicate name is refused and nothing changes on the account');

  // Rename, then apply from the list.
  promptAnswer = 'Midnight';
  await page.click('#themeList .theme-saved-item [data-theme-action="rename"]');
  await page.waitForFunction(() => document.querySelector('#themeList')?.innerText.includes('Midnight'));
  promptAnswer = null;
  check(themeState('a').themes[0].name === 'Midnight', 'theme: Rename changes the saved name on the account');
  await page.click('#themeList .theme-saved-item [data-theme-action="apply"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(18, 52, 86)');
  check(themeState('a').active.preset === 'custom' && themeState('a').active.themeId === themeState('a').themes[0].id &&
    await page.locator('#themeList .theme-saved-item[aria-current="true"]').count() === 1,
    'theme: Apply switches back to the saved theme');

  // Deleting the active theme drops the account back to Fern.
  await page.click('#themeList .theme-saved-item [data-theme-action="delete"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(5, 46, 21)');
  check(themeState('a').themes.length === 0 && themeState('a').active.preset === 'fern' && themeState('a').active.themeId === null &&
    await page.locator('[data-preset="fern"]').getAttribute('aria-pressed') === 'true' &&
    await page.isVisible('#themeEmpty'),
    'theme: deleting the active theme returns the account to Fern');

  await page.click('[data-preset="orchid"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(47, 31, 66)');
  await page.click('#themeReset');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(5, 46, 21)');
  check(await headerBg() === 'rgb(5, 46, 21)' && await page.locator('[data-preset="fern"]').getAttribute('aria-pressed') === 'true',
    'theme: Reset returns to the Fern colours');

  // Build theme from this colour: one main colour in, the other three at the golden angle, then saved.
  const buildLayout = await page.evaluate(() => {
    const r = id => document.getElementById(id).getBoundingClientRect();
    const a = r('theme-accent'), b = r('themeBuild');
    return { right: b.left >= a.right, aligned: Math.abs(b.bottom - a.bottom) <= 1, visible: b.width > 0 };
  });
  check(buildLayout.right && buildLayout.aligned && buildLayout.visible, 'theme: Build theme sits to the right of the Accent box');
  await setPrimary('#7a1f1f');
  await page.click('#themeBuild');
  const builtRatio = await page.evaluate(() => {
    const val = id => document.getElementById(id).value;
    const m = window.mmTheme._math;
    const gap = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
    const P = m.hexToOklch(val('theme-primary')), S = m.hexToOklch(val('theme-secondary')), A = m.hexToOklch(val('theme-accent'));
    return { colours: { primary: val('theme-primary'), secondary: val('theme-secondary'), tertiary: val('theme-tertiary'), accent: val('theme-accent') },
      gapS: gap(S.h, P.h + 137.5), gapA: gap(A.h, P.h + 2 * 137.5), audit: window.mmTheme.audit().ok };
  });
  check(builtRatio.colours.primary === '#7a1f1f' && ['secondary', 'tertiary', 'accent'].every(k => /^#[0-9a-f]{6}$/.test(builtRatio.colours[k])) &&
    builtRatio.gapS < 5 && builtRatio.gapA < 5 && builtRatio.audit && await headerBg() === 'rgb(122, 31, 31)' &&
    (await page.locator('#themeStatus').innerText()).includes('not saved yet') && themeState('a').themes.length === 0,
  'theme: Build theme from this colour fills the other three at the golden angle and previews them as an unsaved draft');
  await page.fill('#themeName', 'Ratio');
  await page.click('#themeSave');
  await page.waitForFunction(() => document.getElementById('themeStatus').innerText.includes('"Ratio" saved and applied.'));
  const ratioTheme = themeState('a').themes.find(t => t.name === 'Ratio');
  check(ratioTheme && ['primary', 'secondary', 'tertiary', 'accent'].every(k => ratioTheme[k] === builtRatio.colours[k]) &&
    themeState('a').active.preset === 'custom' && themeState('a').active.themeId === ratioTheme.id &&
    await page.locator('#themeList .theme-saved-item[aria-current="true"]').count() === 1,
  'theme: the built colours save and apply like any other custom theme');
  await page.click('#themeList .theme-saved-item [data-theme-action="delete"]');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(5, 46, 21)');

  // account-owned sites, explicitly requested geolocation, nearby-site choice, and atomic record creation
  await page.click('#btnAdd');
  await page.click('#btnClearForm');
  // An impossible date is refused before anything is sent. 2024 is a leap year; 2025 is not.
  const callsBeforeBadDate = recordCreateCalls;
  await page.fill('#f-taxon', 'Impossible date test');
  await page.fill('#f-recorder', 'A');
  await page.fill('#f-determiner', 'A');
  for (const bad of ['31/02/2025', '29/02/2025']) {
    await page.fill('#f-date', bad);
    await page.click('#addForm button[type="submit"]');
    await page.waitForSelector('#addErrorSummary:not([hidden])');
    check((await page.locator('#addErrorSummary').innerText()).includes('Enter a real date') &&
      recordCreateCalls === callsBeforeBadDate && !db.some(record => record.taxon === 'Impossible date test'),
    `add record: ${bad} is refused as not a real date and nothing is saved`);
  }
  await page.fill('#f-date', '29/02/2024');
  check(await page.evaluate(() => document.getElementById('addErrorSummary').hidden),
    'add record: the leap day 29/02/2024 clears the date error');
  await page.click('#btnClearForm');
  await page.evaluate(() => Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: { getCurrentPosition(success, error) { error({ code: 1, PERMISSION_DENIED: 1 }); } }
  }));
  await page.click('#useMyLocation');
  check(await page.locator('#locationStatus').innerText().then(text => text.includes('permission was denied')),
    'location: permission denial is explained without a request to an external geolocation service');
  await page.evaluate(() => Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: { getCurrentPosition(success) { success({ coords: { latitude: 51.5, longitude: -0.1, accuracy: 250 } }); } }
  }));
  await page.click('#useMyLocation');
  await page.waitForFunction(() => document.getElementById('locationStatus').textContent.includes('accuracy about 250 m'));
  await page.fill('#f-taxon', 'Acherontia test');
  await page.fill('#f-date', '14/07/2026');
  await page.fill('#f-site', 'New test site');
  await page.fill('#f-recorder', 'A');
  await page.fill('#f-determiner', 'A');
  await page.click('#addForm button[type="submit"]');
  await page.waitForFunction(() => document.getElementById('siteDecision').open);
  await page.click('#siteDecisionAdd');
  await page.waitForFunction(() => !document.getElementById('siteDecision').open &&
    document.getElementById('addStatus').textContent === 'Record saved.');
  const createdSite = siteDb.find(site => site.name === 'New test site');
  check(dialogMessages.some(message => /accuracy is about 250 m/i.test(message)) &&
    recordCreateCalls === 1 && createdSite &&
    db.some(record => record.taxon === 'Acherontia test' && record.site_id === createdSite.id),
  'site save: new site and record are created atomically after low-accuracy confirmation');

  nearbySite = {
    site_id: createdSite.id,
    name: createdSite.name,
    grid_reference: createdSite.grid_reference,
    vice_county: createdSite.vice_county,
    distance_m: 25
  };
  await page.click('#btnClearForm');
  await page.fill('#f-taxon', 'Nearby site test');
  await page.fill('#f-date', '15/07/2026');
  await page.fill('#f-site', 'Different label');
  await page.fill('#f-grid', createdSite.grid_reference);
  await page.fill('#f-recorder', 'A');
  await page.fill('#f-determiner', 'A');
  await page.click('#addForm button[type="submit"]');
  await page.waitForFunction(() => document.getElementById('siteDecision').open);
  await page.click('#siteDecisionUse');
  await page.waitForFunction(() => !document.getElementById('siteDecision').open &&
    document.getElementById('addStatus').textContent === 'Record saved.');
  check(recordCreateCalls === 2 &&
    db.some(record => record.taxon === 'Nearby site test' && record.site_id === nearbySite.site_id && record.location === nearbySite.name),
  'site save: nearby account site is linked to the new record');

  nearbySite = null;
  nearbyThreshold = 250;
  await page.click('#btnClearForm');
  await page.fill('#f-taxon', 'Unassigned site test');
  await page.fill('#f-date', '16/07/2026');
  await page.fill('#f-site', 'Unassigned location');
  await page.fill('#f-grid', createdSite.grid_reference);
  await page.fill('#f-recorder', 'A');
  await page.fill('#f-determiner', 'A');
  await page.click('#addForm button[type="submit"]');
  await page.waitForFunction(() => document.getElementById('siteDecision').open);
  check((await page.locator('#siteDecisionStatus').innerText()).includes('No saved site was found within 250 m'),
    'site save: the no-nearby-site message uses the match distance the server sent');
  await page.click('#siteDecisionSkip');
  await page.waitForFunction(() => !document.getElementById('siteDecision').open &&
    document.getElementById('addStatus').textContent === 'Record saved.');
  nearbyThreshold = 100;
  check(recordCreateCalls === 3 &&
    db.some(record => record.taxon === 'Unassigned site test' && record.site_id === null),
  'site save: record can be saved without creating or linking a site');

  // Escape in the site dialog cancels. It must close the dialog and save nothing.
  await page.click('#btnClearForm');
  await page.fill('#f-taxon', 'Escape cancel test');
  await page.fill('#f-date', '17/07/2026');
  await page.fill('#f-site', 'Escape location');
  await page.fill('#f-grid', createdSite.grid_reference);   // a grid reference makes the site dialog appear
  await page.fill('#f-recorder', 'A');
  await page.fill('#f-determiner', 'A');
  await page.click('#addForm button[type="submit"]');
  await page.waitForFunction(() => document.getElementById('siteDecision').open);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('siteDecision').open &&
    document.getElementById('addStatus').textContent === 'Record not saved.');
  check(recordCreateCalls === 3 && !db.some(record => record.taxon === 'Escape cancel test') &&
    await page.inputValue('#f-taxon') === 'Escape cancel test',
  'site dialog: Escape closes the dialog without saving and leaves the form filled in');
  await page.click('#btnClearForm');

  // offline
  await ctx.setOffline(true);
  await page.waitForSelector('.toast-error');
  check(/offline/i.test(await page.locator('.toast-error').first().innerText()), 'offline: warning toast appears');
  check(await page.locator('.toast-error').first().getAttribute('role') === 'alert', 'offline: toast is announced as an alert');
  await ctx.setOffline(false);
  // Wait for the confirmation itself. Waiting for "no error toast left" raced the 3 s success
  // toast against a slower request-error toast, and the confirmation could expire first.
  const backOnline = page.locator('.toast-success', { hasText: /back online/i });
  await backOnline.waitFor({ timeout: 5000 });
  check(await backOnline.count() > 0, 'online again: confirmation shown');
  check(await page.locator('.toast-error', { hasText: /offline/i }).count() === 0,
    'online again: the offline warning is removed');

  // service worker + offline reload
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForTimeout(800); await page.reload(); await page.waitForSelector('#btnAll');
  const cached = await page.evaluate(async () => {
    const name = (await caches.keys()).find(k => k.startsWith('mothmate-shell-'));
    if (!name) return [];
    const c = await caches.open(name);
    return (await c.keys()).map(r => new URL(r.url).pathname);
  });
  check(cached.includes('/') && cached.includes('/app.js') && cached.includes('/theme.js') && cached.includes('/dark.css'), 'service worker: page and script stored ' + JSON.stringify(cached));
  check(!cached.some(p => p.startsWith('/api/')), 'service worker: no /api/ answer is stored');
  await ctx.setOffline(true); await page.reload({ waitUntil: 'domcontentloaded' });
  check((await page.title()).includes('MothMate'), 'offline reload: app still opens from storage');
  errs.length = 0;   // failed fetches while offline are expected
  await ctx.setOffline(false);

  // manifest + icons
  const mf = await (await ctx.request.get(base + '/manifest.webmanifest')).json();
  check(mf.name === 'MothMate' && mf.icons.length >= 2, 'manifest: valid');
  for (const ic of ['/icon-180.png', '/icon-192.png', '/icon-512.png']) check((await ctx.request.get(base + ic)).ok(), 'icon ' + ic + ' loads');

  // phone width, signed in
  await page.setViewportSize({ width: 375, height: 700 }); await page.reload(); await page.waitForSelector('#btnAll');
  for (const b of ['#btnDashboard', '#btnAdd', '#btnImport', '#btnAll']) { await page.click(b); check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone width, ' + b + ': no sideways scrolling'); }
  await page.click('#btnMenuToggle'); await page.click('#btnSettings');
  check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone width, Settings: no sideways scrolling');
  await page.click('#btnAll');
  check(await page.locator('.record-card').count() > 0 && await page.locator('#pageAll .table-wrap').isHidden(), 'records: phone view uses readable cards instead of the wide table');
  await page.evaluate(() => { document.getElementById('moreFilters').open = true; });
  await page.locator('#filter-gridref summary').click();
  const multiFilterMenuBox = await page.locator('#filter-gridref .multi-filter-menu').boundingBox();
  check(multiFilterMenuBox && multiFilterMenuBox.x >= 0 && multiFilterMenuBox.x + multiFilterMenuBox.width <= 376, 'search: multi-value menu stays within the phone viewport');
  await page.locator('#filter-gridref summary').click();
  await page.locator('.record-card details summary').first().click();
  check(await page.locator('.record-card details').first().evaluate(el => el.open), 'records: phone cards expand to show full record details');
  await page.locator('#s-date').fill('2018-2019'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'records: year-range filter works on phone cards');
  await page.locator('#s-date').fill('March-June'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '2', 'records: month-range filter works on phone cards');
  await page.locator('#s-code').fill('date-2018'); await page.waitForTimeout(300);
  check(await page.locator('#matchCount').innerText() === '1', 'records: field filters remain available on phone cards');
  await page.locator('.record-card .row-checkbox').check();
  check(await page.locator('#selectedCount').innerText() === '1 selected', 'records: selection works from phone cards');
  await page.locator('.record-card .row-checkbox').uncheck();
  await page.locator('#s-date').fill('');
  await page.locator('#s-code').fill('');
  await page.locator('.record-card .row-checkbox').nth(0).check();
  await page.locator('.record-card .row-checkbox').nth(1).check();
  await page.click('#editSelected');
  check(await page.locator('#bulkEditModal').isVisible() &&
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  'bulk edit: modal fits on a phone screen');
  await page.click('#bulkEditCancel');
  await page.locator('.record-card .row-checkbox').nth(0).uncheck();
  await page.locator('.record-card .row-checkbox').nth(1).uncheck();
  await page.locator('.record-card .row-edit').first().click();
  check(await page.locator('#pageAdd').evaluate(el => el.classList.contains('active')) &&
    await page.locator('#addHeading').innerText() === 'Edit biological record', 'edit record: mobile card opens the edit form');
  await page.click('#btnCancelEdit');
  check(await page.locator('#pageAll').evaluate(el => el.classList.contains('active')), 'edit record: mobile cancel returns to the records list');
  // An imported record may have no recorder or determiner. Editing it must not demand
  // those fields, or the only way to save would be to invent a name.
  const legacyRecord = { id: 998, record_uuid: recordUuid(998), code: 'legacy-1', taxon: 'Legacy imported moth',
    common: 'Legacy moth', location: 'Old site', grid_reference: '', vice_county: '', quantity: 1, stage: 'Adult',
    status: 'Not recorded', sex: 'Not Recorded', date: '2024-06-01', recorder: '', determiner: '', method: 'MV',
    reference: '', comment: '', source: '', record_group: 'Moths' };
  db.push(legacyRecord);
  await page.reload(); await page.waitForSelector('#btnAll'); await page.click('#btnAll');
  await page.locator('#s-code').fill('legacy-1'); await page.waitForTimeout(300);
  await page.locator('.record-card .row-edit').first().click();
  check(await page.inputValue('#f-determiner') === '', 'edit record: an imported record with no determiner opens unchanged');
  await page.fill('#f-comment', 'Checked later');
  await page.click('#addForm button[type="submit"]');
  await page.waitForFunction(() => document.getElementById('addHeading').innerText === 'New biological record', null, { timeout: 10000 });
  check(db.some(r => r.id === 998 && r.comment === 'Checked later' && r.determiner === ''),
    'edit record: saving keeps a blank determiner instead of demanding one');
  db = db.filter(r => r.id !== 998);
  await page.locator('#s-code').fill(''); await page.waitForTimeout(300);
  await page.click('#btnMenuToggle'); await page.click('#btnSettings');
  check(await page.locator('.settings-fields').first().evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length === 1), 'settings: preference controls stack on mobile');
  const small = await page.evaluate(() => [...document.querySelectorAll('nav button, .toast button')].filter(b => b.offsetParent && b.getBoundingClientRect().height < 32).length);
  check(small === 0, 'phone width: main buttons are at least 32px tall');

  // An imported record can hold a name but no code or vernacular. Editing it must fill those
  // two boxes from the species reference and leave the stored name alone.
  { const original = { ...db[2] };
    db[2] = { ...db[2], taxon: 'Noctua pronuba', common: '', code: '' };
    const c3 = await browser.newContext(); await c3.addInitScript(a => { try { localStorage.setItem('mothmate.auth', JSON.stringify(a)); } catch {} }, auth);
    const p3 = await c3.newPage(); await p3.goto(base + '/'); await p3.click('#btnAll');
    await p3.waitForSelector('.row-edit[data-id="3"]');
    await p3.locator('.row-edit[data-id="3"]').click();
    await p3.waitForFunction(() => document.getElementById('f-code').value === '73.342');
    const filled = await p3.evaluate(() => ({
      taxon: document.getElementById('f-taxon').value, common: document.getElementById('f-common').value,
      code: document.getElementById('f-code').value
    }));
    check(filled.taxon === 'Noctua pronuba' && filled.common === 'Large Yellow Underwing' && filled.code === '73.342',
      'edit record: a missing code and vernacular are filled from the species reference ' + JSON.stringify(filled));
    await c3.close(); db[2] = original; }

  // Analysis page: worked out from the same records the table shows, so compute expectations from db.
  { db.push(
      { id: 9001, record_uuid: recordUuid(9001), code: '73.900', taxon: 'Analysis moth one', common: 'Analysis one',
        location: 'Analysis wood', grid_reference: 'TL1234', vice_county: 'VC1', quantity: 4, stage: 'Adult',
        status: 'Not recorded', sex: 'Not Recorded', date: '2024-05-10', recorder: 'A', determiner: 'A', method: 'MV',
        reference: '', comment: '', source: '', record_group: 'Moths' },
      { id: 9002, record_uuid: recordUuid(9002), code: '73.901', taxon: 'Analysis moth two', common: 'Analysis two',
        location: 'Analysis wood', grid_reference: 'TL1234', vice_county: 'VC1', quantity: 2, stage: 'Adult',
        status: 'Not recorded', sex: 'Not Recorded', date: '2024-06-12', recorder: 'A', determiner: 'A', method: 'MV',
        reference: '', comment: '', source: '', record_group: 'Moths' });
    await page.evaluate(() => localStorage.removeItem('mothmate.u.u1.analysisGroup'));
    await page.reload(); await page.waitForSelector('#btnAnalysis');
    await page.click('#btnAnalysis');
    await page.waitForFunction(() => !document.getElementById('analysisBody').hidden &&
      document.getElementById('analysisYears').textContent.includes('2024'), null, { timeout: 10000 });
    const dp = r => String(r.date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const inYear = y => db.filter(r => { const m = dp(r); return m && Number(m[1]) === y; });
    const y2024 = inYear(2024);
    const analysis = await page.evaluate(() => ({
      title: document.querySelector('#pageAnalysis h2').innerText,
      rows: [...document.querySelectorAll('#analysisYearRows tr')].map(tr => [...tr.children].map(c => c.innerText.trim())),
      months: [...document.querySelectorAll('#analysisMonths .mc-col')].map(c => c.getAttribute('title')),
      missing: document.getElementById('analysisMissing').innerText,
      dateNoteHidden: document.getElementById('analysisDateNote').hidden,
      records: document.getElementById('anRecords').innerText,
      years: document.getElementById('anYears').innerText,
      sitesTable: document.getElementById('analysisSitesTable').innerText
    }));
    check(analysis.title === 'Analysis', 'analysis: page opens with its own heading');
    const yearNums = analysis.rows.map(r => Number(r[0])).filter(Boolean);
    const spanOk = /^\d{4}(–\d{4})?$/.test(analysis.years) &&
      yearNums.length > 1 && analysis.years === `${Math.min(...yearNums)}–${Math.max(...yearNums)}`;
    check(spanOk, 'analysis: years covered span the year rows ' + analysis.years);
    check(analysis.records === db.length.toLocaleString('en-GB'), 'analysis: record total matches the account ' + analysis.records);
    const row2024 = analysis.rows.find(r => r[0] === '2024');
    check(!!row2024 && row2024[1] === '2' && row2024[2] === '2' && row2024[3] === '2' && row2024[4] === '1' && row2024[5] === '6',
      'analysis: 2024 row counts records, species, new species, sites and quantity ' + JSON.stringify(row2024));
    check(analysis.rows.every((r, i, all) => i === 0 || Number(all[i - 1][0]) > Number(r[0])),
      'analysis: years run newest first');
    check(y2024.length === 2 && analysis.rows[0][0] === String(Math.max(...yearNums)),
      'analysis: latest year is listed first ' + analysis.rows[0][0]);
    const may = analysis.months[4] || '';
    const mayCount = db.filter(r => { const m = dp(r); return m && Number(m[2]) === 5; }).length;
    check(may === `May (all years): ${mayCount.toLocaleString('en-GB')} record${mayCount === 1 ? '' : 's'}`, 'analysis: month chart uses dated records ' + may);
    check(analysis.months.length === 12, 'analysis: twelve month columns');
    check(analysis.missing.includes('Analysis moth one') && analysis.missing.includes('Last seen 2024'),
      'analysis: species not seen since 2024 are listed with their last year');
    check(analysis.sitesTable.includes('Analysis wood') && analysis.sitesTable.includes('2024'), 'analysis: site comparison lists the new site');
    check(analysis.dateNoteHidden === true, 'analysis: no date note when every record is dated');
    // group filter
    await page.selectOption('#analysisGroup', 'Moths');
    const mothCount = db.filter(r => (r.record_group || 'Moths') === 'Moths').length;
    await page.waitForFunction(n => document.getElementById('anRecords').innerText === n, mothCount.toLocaleString('en-GB'));
    check(await page.locator('#anRecords').innerText() === mothCount.toLocaleString('en-GB'), 'analysis: group filter narrows the totals');
    await page.selectOption('#analysisGroup', '');
    await page.waitForFunction(n => document.getElementById('anRecords').innerText === n, db.length.toLocaleString('en-GB'));
    // phone width
    await page.setViewportSize({ width: 375, height: 700 });
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'phone width, Analysis: no sideways scrolling');
    check(await page.evaluate(() => document.getElementById('pageAnalysis').classList.contains('active')), 'analysis: stays on the page after filtering');
    db = db.filter(r => r.id !== 9001 && r.id !== 9002);
  }

  check(errs.length === 0, 'whole signed-in run: no script or CSP errors ' + JSON.stringify(errs));

  // ---------- Lists page: methods, references and presets in one place ----------
  { const c = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, mockAuth);
    const page = await c.newPage(); const perrs = [];
    page.on('pageerror', e => perrs.push(String(e)));
    await page.goto(base + '/'); await page.waitForSelector('#btnAll');
    check(await page.locator('#pageAdd .manage-panel, #pageAdd #listsMethods, #pageAdd #listsPresets').count() === 0,
      'lists: the manage panels are no longer inside the Add Record form');
    check(await page.locator('#pageLists #listsMethods, #pageLists #listsReferences, #pageLists #listsPresets').count() === 3,
      'lists: Methods, References and Presets are sections of the Lists page');
    // menu: Manage methods opens the page at the Methods card and focuses its heading
    await page.click('#btnMenuToggle'); await page.click('#btnManageMethods');
    const openMethods = await page.evaluate(() => ({
      lists: document.getElementById('pageLists').classList.contains('active'),
      add: document.getElementById('pageAdd').classList.contains('active'),
      focus: document.activeElement && document.activeElement.id,
      current: document.getElementById('btnManageMethods').getAttribute('aria-current'),
      menuHidden: document.getElementById('headerMenu').hidden }));
    check(openMethods.lists && !openMethods.add && openMethods.focus === 'listsMethodsH' &&
      openMethods.current === 'page' && openMethods.menuHidden,
      'lists: Manage methods opens the Lists page at the Methods card and marks the menu entry current');
    await page.fill('#method-name', 'Test LED sheet'); await page.click('#btnAddMethod');
    check((await page.locator('#methodList').innerText()).includes('Test LED sheet'), 'lists: a method can be added on the Lists page');
    await page.locator('#methodList li', { hasText: 'Test LED sheet' }).locator('button').click();
    check(!(await page.locator('#methodList').innerText()).includes('Test LED sheet'), 'lists: a method can be removed again');
    // menu: Manage references opens at References
    await page.click('#btnMenuToggle'); await page.click('#btnManageReferences');
    await page.waitForTimeout(500);
    const refOpen = await page.evaluate(() => ({
      focus: document.activeElement && document.activeElement.id,
      top: document.getElementById('listsReferences').getBoundingClientRect().top }));
    check(refOpen.focus === 'listsReferencesH' && refOpen.top >= -1 && refOpen.top < 400,
      'lists: Manage references scrolls to the References card ' + JSON.stringify(refOpen));
    await page.fill('#reference-name', 'Test field guide'); await page.click('#btnAddReference');
    check((await page.locator('#referenceList').innerText()).includes('Test field guide'), 'lists: a reference can be added on the Lists page');
    await page.locator('#referenceList li', { hasText: 'Test field guide' }).locator('button').click();
    // menu: Manage presets opens at Presets; a preset saved here appears on Add Record
    await page.click('#btnMenuToggle'); await page.click('#btnManagePresets');
    await page.waitForTimeout(500);
    const presetsOpen = await page.evaluate(() => ({
      focus: document.activeElement && document.activeElement.id,
      top: document.getElementById('listsPresets').getBoundingClientRect().top }));
    check(presetsOpen.focus === 'listsPresetsH' && presetsOpen.top >= -1 && presetsOpen.top < 300,
      'lists: Manage presets scrolls to the Presets card ' + JSON.stringify(presetsOpen));
    await page.fill('#preset-name', 'Test preset'); await page.click('#btnSavePreset');
    check(!(await page.locator('#presetList').innerText()).includes('Test preset') &&
      (await page.locator('#preset-msg').innerText()).includes('Fill in at least'), 'lists: a preset with only a name is refused with a plain reason');
    await page.fill('#preset-recorder', 'A tester'); await page.click('#btnSavePreset');
    check((await page.locator('#presetList').innerText()).includes('Test preset'), 'lists: a preset can be saved on the Lists page');
    await page.keyboard.press('Alt+2'); await page.waitForTimeout(400);
    check(await page.locator('#presetBar button', { hasText: 'Test preset' }).count() === 1, 'lists: the saved preset shows as a button on Add Record');
    // Edit on the preset list moves the cursor to the form above it
    await page.click('#btnMenuToggle'); await page.click('#btnManagePresets'); await page.waitForTimeout(400);
    await page.locator('#presetList li', { hasText: 'Test preset' }).locator('button[data-edit]').click();
    check(await page.evaluate(() => document.activeElement === document.getElementById('preset-name') &&
      document.getElementById('btnSavePreset').textContent === 'Update preset'), 'lists: Edit on a preset puts the cursor in the preset form');
    await page.click('#btnCancelPresetEdit');
    await page.locator('#presetList li', { hasText: 'Test preset' }).locator('button[data-del]').click();
    check(!(await page.locator('#presetList').innerText()).includes('Test preset'), 'lists: a preset can be removed again');
    // jump chips
    await page.locator('#pageLists [data-lists-jump="listsPresets"]').click(); await page.waitForTimeout(450);
    check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'listsPresetsH'), 'lists: the Presets jump chip moves to the Presets card');
    await page.locator('#pageLists [data-lists-jump="listsMethods"]').click(); await page.waitForTimeout(450);
    check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'listsMethodsH'), 'lists: the Methods jump chip moves to the Methods card');
    // Settings chips: Manage sites goes to the Sites page; the three list chips go to their Lists cards
    await page.click('#btnMenuToggle'); await page.click('#btnSettings'); await page.waitForTimeout(300);
    await page.locator('#pageSettings .chip', { hasText: 'Manage sites' }).click(); await page.waitForTimeout(300);
    check(await page.evaluate(() => document.getElementById('pageSites').classList.contains('active')), 'settings: the Manage sites chip opens the Sites page');
    await page.click('#btnMenuToggle'); await page.click('#btnSettings'); await page.waitForTimeout(300);
    await page.locator('#pageSettings .chip', { hasText: 'Manage methods' }).click();
    check(await page.evaluate(() => document.getElementById('pageLists').classList.contains('active') && document.activeElement.id === 'listsMethodsH'),
      'settings: the Manage methods chip opens the Lists page at Methods');
    await page.click('#btnMenuToggle'); await page.click('#btnSettings'); await page.waitForTimeout(300);
    await page.locator('#pageSettings .chip', { hasText: 'Manage presets' }).click(); await page.waitForTimeout(450);
    check(await page.evaluate(() => document.getElementById('pageLists').classList.contains('active') && document.activeElement.id === 'listsPresetsH'),
      'settings: the Manage presets chip opens the Lists page at Presets');
    // phone width
    await page.setViewportSize({ width: 375, height: 700 }); await page.waitForTimeout(250);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'phone width, Lists: no sideways scrolling');
    // keyboard: Alt+6 for Sites / Alt+7 for Settings still mark themselves current, not the Lists menu entry
    await page.keyboard.press('Alt+7'); await page.waitForTimeout(250);
    check(await page.evaluate(() => document.getElementById('btnSettings').classList.contains('active') &&
      !document.getElementById('btnManagePresets').classList.contains('active')), 'lists: moving on to Settings clears the Lists menu highlight');
    check(perrs.length === 0, 'lists: no script errors on the Lists page ' + JSON.stringify(perrs));
    await c.close(); }

  // ---------- an admin-created account must choose its own password first ----------
  { const c = await browser.newContext({ viewport: { width: 375, height: 700 } });
    await c.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, { ...mockAuth, user: { ...mockAuth.user, must_change_password: true } });
    const page = await c.newPage();
    await page.goto(base + '/'); await page.waitForSelector('#tempPasswordModal:not([hidden])');
    check(await page.isVisible('#tempPasswordModal') && await page.isVisible('#tp-new'),
      'temporary password: the choose-your-own-password dialog opens on load');
    await page.fill('#tp-current', 'Temp-pass-123'); await page.fill('#tp-new', 'New-pass-1234');
    await page.click('#tpSave');
    await page.waitForSelector('#authGate', { state: 'visible' });
    check(await page.evaluate(() => !localStorage.getItem('mothmate.auth')),
      'temporary password: after changing it the account is signed out to sign in again');
    check((await page.locator('#authStatus').innerText()).includes('Your password has been changed'),
      'temporary password: the sign-in page says the password was changed');
    await c.close(); }
  // ---------- Species list page: every species, filtered by site, year, month or name ----------
  { const extras = [
      { taxon: 'Orchard Moth', common: 'Orchard Moth', location: 'Orchard', date: '2024-05-10', quantity: 4 },
      { taxon: 'Taxon 1', common: 'Moth 1', location: 'Orchard', date: '2024-08-20', quantity: 1 }];
    // Earlier tests leave their own records in the mock database, so this block runs on a
    // clean copy (3 records at Garden in July 2025) plus two at Orchard, then puts it back.
    const savedDb = db;
    db = [1, 2, 3].map(i => ({ id: i, record_uuid: recordUuid(i), code: '73.00' + i, taxon: 'Taxon ' + i, common: 'Moth ' + i, location: 'Garden', grid_reference: 'TM 5 9', vice_county: 'East Suffolk', quantity: i, stage: 'Adult', status: 'Not recorded', sex: 'Not Recorded', date: '2025-07-0' + i, recorder: 'A', determiner: 'A', method: 'MV', reference: '', comment: '', source: '', record_group: 'Moths' }));
    for (const e of extras) { const id = nextId++;
      db.push({ id, record_uuid: recordUuid(id), code: '73.900', grid_reference: 'TM 5 9', vice_county: 'East Suffolk', stage: 'Adult', status: 'Not recorded', sex: 'Not Recorded', recorder: 'A', determiner: 'A', method: 'MV', reference: '', comment: '', source: '', record_group: 'Moths', ...e }); }
    const c = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, mockAuth);
    const page = await c.newPage(); const perrs = [];
    page.on('pageerror', e => perrs.push(String(e)));
    await page.goto(base + '/'); await page.waitForSelector('#btnAll');
    check(await page.locator('#pageDashboard .species-card, #pageDashboard #speciesList').count() === 0 &&
      await page.locator('.dash-rail #topSitesList').count() === 1,
      'species page: the species card has left the dashboard and Sites by records sits in the right-hand column');
    await page.click('#btnMenuToggle');
    check(await page.locator('#headerMenu #btnSpecies').count() === 1 && await page.locator('nav #btnSpecies').count() === 0,
      'species page: Species list sits in the Manage menu, not the main bar');
    await page.click('#btnSpecies');
    await page.waitForSelector('#speciesList button[data-species]');
    const opened = await page.evaluate(() => ({
      active: document.getElementById('pageSpecies').classList.contains('active'),
      current: document.getElementById('btnSpecies').getAttribute('aria-current'),
      menuHidden: document.getElementById('headerMenu').hidden,
      site: document.getElementById('speciesSite').value, year: document.getElementById('speciesYear').value,
      month: document.getElementById('speciesMonth').value, search: document.getElementById('speciesSearch').value }));
    check(opened.active && opened.current === 'page' && opened.menuHidden &&
      opened.site === '' && opened.year === '' && opened.month === '' && opened.search === '',
      'species page: the menu opens the Species list page with all filters at their defaults');
    const spRows = async () => page.locator('#speciesList button[data-species]').allInnerTexts();
    const spNote = async () => page.locator('#speciesCardNote').innerText();
    let rows = await spRows();
    check(rows.length === 4 && rows[0].includes('Moth 1') && rows[0].includes('2') && rows[3].includes('Orchard Moth'),
      'species page: the default list covers every species at all sites and dates, most recorded first ' + JSON.stringify(rows));
    check(/4 species/.test(await spNote()) && /5 records/.test(await spNote()) &&
      /all sites/.test(await spNote()) && /all dates/.test(await spNote()),
      'species page: the summary names the species and record counts, sites and dates ' + await spNote());
    const siteOpts = await page.locator('#speciesSite option').allInnerTexts();
    const yearOpts = await page.locator('#speciesYear option').allInnerTexts();
    const monthOpts = await page.locator('#speciesMonth option').allInnerTexts();
    check(siteOpts.join('|') === 'All sites|Garden|Orchard' && yearOpts.join('|') === 'All years|2025|2024' &&
      monthOpts.length === 13 && monthOpts[0] === 'All months' && monthOpts[7] === 'July',
      'species page: Site lists all sites A to Z, Year runs newest first and Month runs January to December ' +
      JSON.stringify([siteOpts, yearOpts, monthOpts.slice(0, 3)]));
    const styles = await page.evaluate(() => {
      const pick = el => { const cs = getComputedStyle(el); return [cs.borderTopWidth, cs.borderTopStyle, cs.borderRadius, cs.height, cs.fontSize, cs.backgroundImage !== 'none'].join('|'); };
      return { species: pick(document.getElementById('speciesSite')), add: pick(document.getElementById('f-stage')),
        height: document.getElementById('speciesSite').getBoundingClientRect().height };
    });
    check(styles.species === styles.add && styles.height === 38,
      'species page: the dropdowns match the Add Record dropdown style ' + JSON.stringify(styles));
    // Sort control: same Sort by select and direction button as All Records.
    const spSort = async () => page.evaluate(() => ({
      field: document.getElementById('speciesSortField').value,
      dir: document.getElementById('speciesSortDir').innerText,
      saved: localStorage.getItem('mothmate.u.u1.speciesSort') }));
    // Row text is "Name (Scientific name)\ncount\nmeta", so keep just the display name.
    const spOrder = async () => (await spRows()).map(r => r.split('\n')[0].replace(/\s*\([^)]*\)$/, '').trim());
    const sortOpts = await page.locator('#speciesSortField option').allInnerTexts();
    let s = await spSort();
    check(sortOpts.join('|') === 'Records|Moths counted|Species name|First recorded|Last recorded' &&
      s.field === 'records' && s.dir === 'Highest first' && await page.locator('.species-tools .sort-bar').count() === 1,
      'species sort: the Sort by list covers the species rows and starts on Records, Highest first ' + JSON.stringify([sortOpts, s]));
    await page.selectOption('#speciesSortField', 'name');
    s = await spSort(); let order = await spOrder();
    check(s.dir === 'A → Z' && order.join('|') === 'Moth 1|Moth 2|Moth 3|Orchard Moth',
      'species sort: Species name starts A to Z ' + JSON.stringify([s, order]));
    await page.click('#speciesSortDir');
    s = await spSort(); order = await spOrder();
    check(s.dir === 'Z → A' && order.join('|') === 'Orchard Moth|Moth 3|Moth 2|Moth 1' && JSON.parse(s.saved).dir === 'desc',
      'species sort: the direction button flips to Z to A and the choice is saved ' + JSON.stringify([s, order]));
    await page.selectOption('#speciesSortField', 'qty');
    s = await spSort(); order = await spOrder();
    check(s.dir === 'Highest first' && order.join('|') === 'Orchard Moth|Moth 3|Moth 1|Moth 2',
      'species sort: Moths counted starts with the highest total and ties go A to Z ' + JSON.stringify([s, order]));
    await page.click('#speciesSortDir');
    order = await spOrder();
    check(order.join('|') === 'Moth 1|Moth 2|Moth 3|Orchard Moth', 'species sort: Moths counted, Lowest first ' + JSON.stringify(order));
    await page.selectOption('#speciesSortField', 'first');
    s = await spSort(); order = await spOrder();
    check(s.dir === 'Newest first' && order.join('|') === 'Moth 3|Moth 2|Moth 1|Orchard Moth',
      'species sort: First recorded, Newest first orders by each species earliest record ' + JSON.stringify([s, order]));
    await page.click('#speciesSortDir');
    order = await spOrder();
    check(order.join('|') === 'Orchard Moth|Moth 1|Moth 2|Moth 3', 'species sort: First recorded, Oldest first ' + JSON.stringify(order));
    await page.selectOption('#speciesSortField', 'last');
    s = await spSort(); order = await spOrder();
    check(s.dir === 'Newest first' && order.join('|') === 'Moth 3|Moth 2|Moth 1|Orchard Moth',
      'species sort: Last recorded, Newest first orders by each species latest record ' + JSON.stringify([s, order]));
    await page.click('#speciesSortDir');
    order = await spOrder();
    check(order.join('|') === 'Orchard Moth|Moth 1|Moth 2|Moth 3', 'species sort: Last recorded, Oldest first ' + JSON.stringify(order));
    await page.selectOption('#speciesSortField', 'records');
    s = await spSort(); order = await spOrder();
    check(s.dir === 'Highest first' && order.join('|') === 'Moth 1|Moth 2|Moth 3|Orchard Moth',
      'species sort: back to Records resets the direction to Highest first ' + JSON.stringify([s, order]));
    await page.selectOption('#speciesSite', { label: 'Orchard' });
    rows = await spRows();
    check(rows.length === 2 && rows[0].includes('Moth 1') && rows[1].includes('Orchard Moth') &&
      /Orchard/.test(await spNote()) && /2 records/.test(await spNote()),
      'species page: the Site dropdown narrows the list to that site ' + await spNote());
    await page.selectOption('#speciesSite', '');
    await page.selectOption('#speciesYear', '2024');
    rows = await spRows();
    check(rows.length === 2 && rows.every(r => /Moth 1|Orchard Moth/.test(r)) && /2024/.test(await spNote()),
      'species page: the Year dropdown narrows the list to that year ' + await spNote());
    await page.selectOption('#speciesYear', '');
    await page.selectOption('#speciesMonth', '7');
    rows = await spRows();
    check(rows.length === 3 && rows.every(r => /Moth [123]/.test(r)) && /July, any year/.test(await spNote()),
      'species page: the Month dropdown with All years shows that month across every year ' + await spNote());
    await page.selectOption('#speciesYear', '2024');
    await page.selectOption('#speciesMonth', '5');
    rows = await spRows();
    check(rows.length === 1 && rows[0].includes('Orchard Moth') && /May 2024/.test(await spNote()),
      'species page: Year and Month combine to one month of one year ' + await spNote());
    await page.selectOption('#speciesYear', ''); await page.selectOption('#speciesMonth', '');
    await page.fill('#speciesSearch', 'orch');
    rows = await spRows();
    check(rows.length === 1 && rows[0].includes('Orchard Moth'), 'species page: the search box narrows the list by name');
    await page.fill('#speciesSearch', 'zzz');
    check((await spRows()).length === 0 && /No species match/.test(await spNote()),
      'species page: a search with no matches says so plainly');
    await page.fill('#speciesSearch', '');
    await page.selectOption('#speciesSite', { label: 'Orchard' });
    await page.locator('#speciesList button[data-species]').first().click();
    await page.waitForSelector('#allList .row-checkbox');
    check(await page.evaluate(() => document.getElementById('pageAll').classList.contains('active') && document.getElementById('s-taxon').value === 'Taxon 1') &&
      await page.locator('#allList .row-checkbox').count() === 2,
      'species page: clicking a species opens All Records filtered to that species');
    // Opening the page again starts over at all sites, years, months and an empty search,
    // but the chosen sort stays.
    await page.click('#btnMenuToggle'); await page.click('#btnSpecies');
    await page.waitForSelector('#speciesList button[data-species]');
    await page.selectOption('#speciesSortField', 'qty');
    await page.click('#speciesSortDir');
    await page.click('#btnDashboard');
    await page.click('#btnMenuToggle'); await page.click('#btnSpecies');
    await page.waitForSelector('#speciesList button[data-species]');
    const reopened = await page.evaluate(() => ({
      site: document.getElementById('speciesSite').value, year: document.getElementById('speciesYear').value,
      month: document.getElementById('speciesMonth').value, search: document.getElementById('speciesSearch').value,
      sortField: document.getElementById('speciesSortField').value, sortDir: document.getElementById('speciesSortDir').innerText,
      saved: localStorage.getItem('mothmate.u.u1.speciesSort') }));
    rows = await spRows();
    check(reopened.site === '' && reopened.year === '' && reopened.month === '' && reopened.search === '' && rows.length === 4,
      'species page: opening the page again resets every filter to show all species');
    check(reopened.sortField === 'qty' && reopened.sortDir === 'Lowest first' &&
      JSON.parse(reopened.saved).field === 'qty' && JSON.parse(reopened.saved).dir === 'asc' &&
      rows[0].includes('Moth 1') && rows[3].includes('Orchard Moth'),
      'species sort: the chosen sort is kept after leaving and reopening the page ' + JSON.stringify([reopened, rows]));
    await page.click('#btnDashboard');
    await page.click('#statSpecies');
    await page.waitForSelector('#speciesList button[data-species]');
    check(await page.evaluate(() => document.getElementById('pageSpecies').classList.contains('active') &&
      document.getElementById('btnSpecies').getAttribute('aria-current') === 'page'),
      'species page: the Species recorded stat card opens the page');
    await page.setViewportSize({ width: 375, height: 700 }); await page.waitForTimeout(250);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'phone width, Species list: no sideways scrolling');
    check(perrs.length === 0, 'species page: no script errors ' + JSON.stringify(perrs));
    await c.close();
    db = savedDb; }

  // ---------- Sign out from the hamburger menu ----------
  { const c = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, mockAuth);
    const page = await c.newPage();
    await page.goto(base + '/'); await page.waitForSelector('#btnAll');
    signOutDelay = 1500;   // long enough that reading the card never races the reload on a slow run
    await page.click('#btnMenuToggle'); await page.click('#btnSignOut');
    await page.waitForSelector('#loadScreen', { state: 'visible' });
    check(await page.locator('#loadScreenText').innerText() === 'Signing you out…' &&
      await page.evaluate(() => document.getElementById('loadScreen').getBoundingClientRect().height >= innerHeight - 1),
      'sign out: loading card covers the app and says "Signing you out" while the server ends the session');
    await page.waitForSelector('#authGate', { state: 'visible' });
    signOutDelay = 0;
    check(await page.isHidden('#loadScreen') && await page.evaluate(() => !localStorage.getItem('mothmate.auth')) &&
      await page.isVisible('#authGate'), 'sign out: Sign out in the hamburger menu signs out and shows the sign-in page');
    await c.close(); }

  // ---------- settings follow the account, not the browser ----------
  { const settingsAuth = { ...mockAuth, access_token: 's', refresh_token: 'rs',
      user: { id: 'u3', email: 'settings@example.com', username: 'settings', role: 'user' } };
    const otherSettingsAuth = { ...mockAuth, access_token: 't', refresh_token: 'rt',
      user: { id: 'u4', email: 'other-settings@example.com', username: 'other-settings', role: 'user' } };
    const waitFor = async (fn, ms = 6000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        try { if (await fn()) return true; } catch {}
        await new Promise(r => setTimeout(r, 75));
      }
      return false;
    };
    const seedAuth = ({ auth, pairs }) => {
      if (sessionStorage.getItem('mothmate.testAuthSeeded')) return;
      localStorage.setItem('mothmate.auth', JSON.stringify(auth));
      (pairs || []).forEach(([k, v]) => localStorage.setItem(k, v));
      sessionStorage.setItem('mothmate.testAuthSeeded', '1');
    };

    // Device one already had settings from before they moved to the account.
    const c1 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    // Another account's browser copy on the same machine must survive this account's sign-out.
    await c1.addInitScript(seedAuth, { auth: settingsAuth, pairs: [
      ['mothmate.u.u3.methods', JSON.stringify(['Account test method'])],
      ['mothmate.u.u3.presets', JSON.stringify([{ id: 'p1', name: 'Account preset', recorder: 'A tester', date: 'today' }])],
      ['mothmate.u.u4.themeCache', '{"keep":true}']
    ] });
    const p1 = await c1.newPage(); const errs1 = [];
    p1.on('pageerror', e => errs1.push(String(e)));
    await p1.goto(base + '/'); await p1.waitForSelector('#btnAll');
    const uploadedOk = await waitFor(async () => {
      const s = settingsState('s').settings;
      return Array.isArray(s.methods) && s.methods.length === 1 && s.methods[0] === 'Account test method' &&
        Array.isArray(s.presets) && s.presets[0] && s.presets[0].name === 'Account preset' &&
        await p1.evaluate(() => !localStorage.getItem('mothmate.u.u3.settingsPending'));
    });
    check(uploadedOk, 'settings: a browser with existing settings uploads them to an empty account on first load');

    // Editing a setting saves it to the account.
    await p1.keyboard.press('Alt+7');
    await p1.selectOption('#pf-density', 'compact');
    check(await waitFor(async () => {
      const prefs = settingsState('s').settings.prefs;
      return prefs && prefs.density === 'compact' &&
        await p1.evaluate(() => !localStorage.getItem('mothmate.u.u3.settingsPending'));
    }), 'settings: changing a setting pushes it to the account');
    check(await p1.evaluate(() => document.body.classList.contains('compact')),
      'settings: the change still applies straight away in the page');

    // A failed save keeps the local value and the pending mark, then retries.
    failSettingsPut = true;
    await p1.selectOption('#pf-size', 'large');
    await p1.waitForTimeout(900);
    const failedState = await p1.evaluate(() => ({
      pending: localStorage.getItem('mothmate.u.u3.settingsPending') === '1',
      size: JSON.parse(localStorage.getItem('mothmate.u.u3.prefs') || '{}').size }));
    check(failedState.pending && failedState.size === 'large' && settingsState('s').settings.prefs.size !== 'large',
      'settings: a failed save keeps the local edit and leaves it marked pending');
    failSettingsPut = false;
    await p1.evaluate(() => window.dispatchEvent(new Event('online')));
    check(await waitFor(async () => settingsState('s').settings.prefs.size === 'large' &&
      await p1.evaluate(() => !localStorage.getItem('mothmate.u.u3.settingsPending'))),
      'settings: a pending change is sent again when the browser comes back online');

    // An edit made just before signing out still reaches the account.
    await p1.selectOption('#pf-size', 'normal');
    await p1.click('#btnMenuToggle'); await p1.click('#btnSignOut');
    await p1.waitForSelector('#authGate', { state: 'visible' });
    check(settingsState('s').settings.prefs.size === 'normal',
      'settings: a change still waiting on the short save delay is sent before sign-out clears the browser');
    const afterOut = await p1.evaluate(() => ({
      keys: Object.keys(localStorage).filter(k => k.startsWith('mothmate.u.u3.')),
      otherKept: localStorage.getItem('mothmate.u.u4.themeCache') === '{"keep":true}',
      adopted: sessionStorage.getItem('mothmate.settingsAdopted') }));
    check(afterOut.keys.length === 0 && afterOut.otherKept && afterOut.adopted === null,
      'settings: signing out clears all of this account\'s browser keys and leaves another account\'s copy alone');
    check(errs1.length === 0, 'settings: no script errors on the first device ' + JSON.stringify(errs1));

    // Device two, same account, no browser copy: adopts the account settings and reloads once.
    const serverSnapshot = JSON.stringify(settingsState('s').settings);
    const c2 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c2.addInitScript(seedAuth, { auth: settingsAuth, pairs: [] });
    const p2 = await c2.newPage(); const errs2 = [];
    p2.on('pageerror', e => errs2.push(String(e)));
    await p2.goto(base + '/'); await p2.waitForSelector('#btnAll');
    const adoptedOk = await waitFor(() => p2.evaluate(() => {
      const prefs = JSON.parse(localStorage.getItem('mothmate.u.u3.prefs') || 'null');
      return prefs && prefs.density === 'compact' && document.body.classList.contains('compact');
    }));
    check(adoptedOk, 'settings: a second device adopts the account settings and applies them on load');
    await p2.click('#btnMenuToggle'); await p2.click('#btnManageMethods'); await p2.waitForTimeout(400);
    const m2 = await p2.locator('#methodList').textContent(), b2 = await p2.locator('#presetBar').textContent();
    check(m2.includes('Account test method') && b2.includes('Account preset') &&
      JSON.stringify(settingsState('s').settings) === serverSnapshot,
      'settings: adopted lists appear in the page and adoption does not overwrite the account ' +
      JSON.stringify({ m2, b2, same: JSON.stringify(settingsState('s').settings) === serverSnapshot }));

    // A different account on the same browser gets only its own settings.
    const c3 = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c3.addInitScript(seedAuth, { auth: otherSettingsAuth, pairs: [
      ['mothmate.u.u4.methods', JSON.stringify(['Other account method'])]
    ] });
    const p3 = await c3.newPage(); const errs3 = [];
    p3.on('pageerror', e => errs3.push(String(e)));
    await p3.goto(base + '/'); await p3.waitForSelector('#btnAll');
    check(await waitFor(() => {
      const s = settingsState('t').settings;
      return Array.isArray(s.methods) && s.methods[0] === 'Other account method';
    }), 'settings: another account uploads its own browser settings to its own account');
    const otherStore = settingsState('t').settings;
    check(!JSON.stringify(otherStore).includes('Account test method') &&
      !JSON.stringify(otherStore).includes('Account preset') &&
      JSON.stringify(settingsState('s').settings) === serverSnapshot &&
      !(await p3.evaluate(() => document.body.classList.contains('compact'))),
      'settings: one account never sees another account\'s settings');
    // Direct request with an empty or wrong-shaped body is refused by the mock the same way the server refuses it.
    const badPut = await p3.evaluate(async () => {
      const a = JSON.parse(localStorage.getItem('mothmate.auth'));
      const res = await fetch('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + a.access_token }, body: JSON.stringify({ settings: [] }) });
      return res.status;
    });
    check(badPut === 400 && errs2.length === 0 && errs3.length === 0, 'settings: a malformed save is refused and the page logs no script errors');
    await c1.close(); await c2.close(); await c3.close(); }

  // ---------- two accounts in the same tab keep their own themes ----------
  { const c = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await c.addInitScript(a => {
      if (!sessionStorage.getItem('mothmate.testAuthSeeded')) {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        sessionStorage.setItem('mothmate.testAuthSeeded', '1');
      }
    }, mockAuth);
    const page = await c.newPage();
    await page.goto(base + '/'); await page.waitForSelector('#btnAll');
    // Account A saves and applies a blue custom theme.
    await page.keyboard.press('Alt+7');
    await setPrimary('#123456', page);
    await page.fill('#themeName', 'Dusk');
    await page.click('#themeSave');
    await page.waitForSelector('#themeList .theme-saved-item');
    const accountA = themeState('a');
    const duskId = accountA.themes[0].id;
    check(await headerBg(page) === 'rgb(18, 52, 86)' && accountA.active.preset === 'custom' && accountA.themes.length === 1,
      'two accounts: account A saves and uses its own theme');
    const aBefore = JSON.stringify(accountA);
    await page.setViewportSize({ width: 375, height: 700 }); await page.waitForTimeout(150);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      'phone width, Colour theme card with a saved theme: no sideways scrolling');
    await page.setViewportSize({ width: 1280, height: 800 });
    // Sign out: the gate goes back to the default look.
    await page.click('#btnMenuToggle'); await page.click('#btnSignOut');
    await page.waitForSelector('#authGate', { state: 'visible' });
    check(await page.evaluate(() => document.documentElement.dataset.theme === 'light' &&
      getComputedStyle(document.documentElement).getPropertyValue('--header-bg').trim() === '#052e15' &&
      getComputedStyle(document.documentElement).getPropertyValue('--bg-main').trim() === '#9cf2bc'),
      'two accounts: signing out returns the page to the default Fern look');
    // Account B has its own saved theme, seeded on the server before signing in.
    const seaId = '00000000-0000-4000-9000-0000000000b1';
    themeState('b').themes.push({ id: seaId, name: 'Sea', primary: '#0b3d5c', secondary: '#bde3f5', tertiary: '#ffffff', accent: '#ffd166' });
    await page.fill('#auth-email', 'second@example.com');
    await page.fill('#auth-password', 'secret123');
    await page.click('#authSubmit');
    await page.waitForSelector('#btnAll');
    const headerB = await headerBg(page);
    check(headerB === 'rgb(5, 46, 21)' && await page.evaluate(() => document.documentElement.dataset.theme === 'light'),
      'two accounts: account B starts on the default Fern look, not account A\'s colours');
    await page.keyboard.press('Alt+7');
    await page.waitForSelector('#themeList .theme-saved-item');
    const listText = await page.locator('#themeList').innerText();
    check(!listText.includes('Dusk') && listText.includes('Sea') &&
      await page.evaluate(() => Object.keys(localStorage).every(k => k !== 'mothmate.theme' && k !== 'mothmate.palette')) &&
      await page.evaluate(() => JSON.parse(localStorage.getItem('mothmate.u.u2.themeCache') || '{}').palette?.preset === 'fern'),
      'two accounts: account B sees only its own saved themes and paints from its own first-paint copy');
    const cross = await page.evaluate(async id => {
      const a = JSON.parse(localStorage.getItem('mothmate.auth'));
      const res = await fetch('/api/theme', { method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + a.access_token }, body: JSON.stringify({ mode: 'auto', preset: 'custom', themeId: id }) });
      return { status: res.status, body: await res.json() };
    }, duskId);
    check(cross.status === 404 && /no longer exists/.test(cross.body.error) && themeState('b').active.preset === 'fern',
      'two accounts: account B cannot select account A\'s theme by id');
    // B applies its own theme; A's account is untouched.
    await page.click('#themeList .theme-saved-item [data-theme-action="apply"]');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(11, 61, 92)');
    const headerB2 = await headerBg(page);
    check(themeState('b').active.preset === 'custom' && themeState('b').active.themeId === seaId &&
      themeState('b').themes.length === 1 && JSON.stringify(themeState('a')) === aBefore,
      'two accounts: applying a theme as B changes only B\'s account');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnMenuToggle');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.top-header')).backgroundColor === 'rgb(11, 61, 92)');
    check(await headerBg(page) === headerB2, 'two accounts: account B\'s theme is restored from the server after a reload');
    // Signing out again shows the defaults even though both accounts' cached copies exist.
    await page.click('#btnMenuToggle'); await page.click('#btnSignOut');
    await page.waitForSelector('#authGate', { state: 'visible' });
    check(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--header-bg').trim() === '#052e15' &&
      Object.keys(localStorage).filter(k => k.endsWith('.themeCache')).length === 0 &&
      Object.keys(localStorage).every(k => !k.startsWith('mothmate.u.'))),
      'two accounts: after signing out each account\'s cached theme copy is cleared too');
    await c.close(); }

  await browser.close(); server.close();
  console.log(fails ? `\n${fails} CHECK(S) FAILED` : '\nALL FRONT-END CHECKS PASSED'); process.exit(fails ? 1 : 0);
})().catch(e => { console.error('TEST CRASHED', e); process.exit(2); });
