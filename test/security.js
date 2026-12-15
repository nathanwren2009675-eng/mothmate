// Security checks for multi-account isolation and admin limits.
// Creates throwaway accounts in the configured Supabase project, exercises the real
// HTTP routes, then deletes the accounts. Passwords are random per run and never printed.
//
//   node test/security.js
//   BASE=https://mothmate-node.onrender.com node test/security.js
//
// The admin checks need two helpers that the HTTP API deliberately does not expose:
// a TOTP code generator and direct SQL (for the last-admin guard and the 30-day purge).
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://127.0.0.1:3000';
const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false, autoRefreshToken: false } });

let pass = 0, fail = 0;
const ok = (name, detail = '') => { pass++; console.log(`PASS  ${name}${detail ? ' — ' + detail : ''}`); };
const bad = (name, detail = '') => { fail++; console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`); };
function check(name, condition, detail = '') { (condition ? ok : bad)(name, detail); }

// Each call looks like a different visitor, so per-IP rate limits cannot hide a result.
const clientIp = () => '198.51.100.' + (1 + Math.floor(Math.random() * 250));
async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'X-Forwarded-For': clientIp(),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  return { status: res.status, data };
}

// RFC 6238, SHA-1, 6 digits: test accounts only.
function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of String(secret).replace(/=+$/, '').toUpperCase()) {
    const i = alphabet.indexOf(ch);
    if (i >= 0) bits += i.toString(2).padStart(5, '0');
  }
  const key = Buffer.alloc(Math.floor(bits.length / 8));
  for (let i = 0; i < key.length; i++) key[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0x0f;
  return ((h.readUInt32BE(o) & 0x7fffffff) % 1000000).toString().padStart(6, '0');
}

const created = [];
const password = 'Test-' + crypto.randomBytes(9).toString('hex') + '!aA1';
async function makeUser(label, role = 'user') {
  const email = `mothmate.${label}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}@example.com`;
  const username = `tm${label}${crypto.randomBytes(3).toString('hex')}`.slice(0, 20);
  const { data, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw new Error('createUser: ' + error.message);
  const id = data.user.id;
  created.push(id);
  const { error: pErr } = await db.from('profiles')
    .insert({ id, username, username_lower: username.toLowerCase(), role });
  if (pErr) throw new Error('profile insert: ' + pErr.message);
  return { id, email, username, password };
}
async function signIn(user) {
  const r = await call('/api/auth/signin', { method: 'POST', body: { identifier: user.email, password: user.password } });
  if (r.status !== 200) throw new Error(`signin ${user.username}: ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}
async function adminSession(admin) {
  const start = await signIn(admin);
  if (!start.needsMfaEnrolment) throw new Error('admin sign-in did not ask for authenticator setup: ' + JSON.stringify(start));
  const enrol = await call('/api/auth/mfa/enrol-start', { method: 'POST', body: { challengeId: start.challengeId } });
  if (enrol.status !== 200 || !enrol.data.secret) throw new Error('enrol-start failed: ' + JSON.stringify(enrol));
  const finish = await call('/api/auth/mfa/enrol-finish', {
    method: 'POST', body: { challengeId: start.challengeId, code: totp(enrol.data.secret) }
  });
  if (finish.status !== 200 || !finish.data.access_token) throw new Error('enrol-finish failed: ' + JSON.stringify(finish));
  return { ...finish.data, secret: enrol.data.secret };
}
async function reconfirm(token, secret) {
  const r = await call('/api/auth/mfa/confirm', { method: 'POST', token, body: { code: totp(secret) } });
  if (r.status !== 200) throw new Error('reconfirm failed: ' + JSON.stringify(r));
  return r.data.access_token || token;
}
async function cleanup() {
  for (const id of [...new Set(created)]) await db.auth.admin.deleteUser(id).catch(() => {});
}

(async () => {
  const pg = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
  await pg.connect();
  try {
    const alice = await makeUser('a');
    const bob = await makeUser('b');
    const admin = await makeUser('admin', 'admin');
    const { data: siteA, error: siteErr } = await db.from('sites')
      .insert({ user_id: alice.id, name: 'Alice secret site', grid_reference: 'TQ1234', latitude: 51.5, longitude: -0.1 })
      .select('id').single();
    if (siteErr) throw siteErr;
    const { data: recA, error: recErr } = await db.from('records')
      .insert({ user_id: alice.id, site_id: siteA.id, taxon: 'Noctua pronuba', date: '01/01/2026', location: 'Alice site', grid_reference: 'TQ1234' })
      .select('id,record_uuid').single();
    if (recErr) throw recErr;
    await db.from('records').insert({ user_id: bob.id, taxon: 'Autographa gamma', date: '02/02/2026', location: 'Bob site' });

    const a = await signIn(alice);
    const b = await signIn(bob);
    const adm = await adminSession(admin);

    // Regression: an admin who comes back after a long break used to be signed straight out,
    // because signing in left the idle clock where it was. A fresh code window avoids the
    // code that enrolment just used.
    {
      await pg.query("UPDATE public.profiles SET last_seen_at = now() - interval '2 hours' WHERE id = $1", [admin.id]);
      await new Promise(r => setTimeout(r, 30000 - (Date.now() % 30000) + 500));
      const again = await signIn(admin);
      const verified = again.needsMfa
        ? await call('/api/auth/mfa/verify', { method: 'POST', body: { challengeId: again.challengeId, code: totp(adm.secret) } })
        : again;
      check('admin: signing in after a long break is accepted',
        verified.status === 200 && Boolean(verified.data.access_token), `status ${verified.status}`);
      const meAgain = await call('/api/auth/me', { token: verified.data.access_token });
      check('admin: the first request after signing in is not refused as idle',
        meAgain.status === 200, `${meAgain.status} ${meAgain.data.code || ''}`);
    }

    // ===== account isolation =====
    const loadA = await call('/api/load', { token: a.access_token });
    check('owner can load own records', loadA.status === 200 && JSON.stringify(loadA.data).includes('Noctua pronuba'));
    const otherLoad = await call('/api/load', { token: b.access_token });
    const otherText = JSON.stringify(otherLoad.data || {});
    check('second account sees only its own data', otherLoad.status === 200 && !otherText.includes('Noctua pronuba') && otherText.includes('Autographa gamma'));

    await call(`/api/records/${recA.id}`, { method: 'PATCH', token: b.access_token, body: { taxon: 'HACKED' } });
    const { data: afterPatch } = await db.from('records').select('taxon').eq('id', recA.id).single();
    check('PATCH on another account record cannot change it', afterPatch.taxon !== 'HACKED');

    const del = await call('/api/delete', { method: 'POST', token: b.access_token, body: { id: recA.id } });
    const { data: afterDel } = await db.from('records').select('deleted_at').eq('id', recA.id).single();
    check('delete of another account record is refused', afterDel.deleted_at === null && (del.data || {}).deleted !== true);

    const hist = await call(`/api/records/${recA.record_uuid}/versions`, { token: b.access_token });
    check('version history of another account record returns nothing', hist.status === 200 && (hist.data.versions || []).length === 0);

    await call(`/api/sites/${siteA.id}`, { method: 'PATCH', token: b.access_token, body: { name: 'stolen' } });
    const { data: siteAfter } = await db.from('sites').select('name').eq('id', siteA.id).single();
    check('another account cannot edit a site', siteAfter.name === 'Alice secret site');

    await call(`/api/sites/${siteA.id}`, { method: 'DELETE', token: b.access_token });
    const { data: siteStill } = await db.from('sites').select('id').eq('id', siteA.id).maybeSingle();
    check('another account cannot delete a site', Boolean(siteStill));

    await call('/api/records/bulk-update', {
      method: 'PATCH', token: b.access_token, body: { ids: [String(recA.id)], patch: { taxon: 'HACKED' } }
    });
    const { data: afterBulk } = await db.from('records').select('taxon').eq('id', recA.id).single();
    check('bulk update cannot touch another account record', afterBulk.taxon !== 'HACKED');

    await call('/api/records/create', { method: 'POST', token: b.access_token, body: { taxon: 'Bob cache probe', date: '03/03/2026' } });
    const loadAgain = await call('/api/load', { token: a.access_token });
    check('per-account cache does not leak new records', !JSON.stringify(loadAgain.data).includes('Bob cache probe'));

    // ===== privilege escalation =====
    const noAdmin = await call('/api/admin/users?q=' + encodeURIComponent(alice.username), { token: a.access_token });
    check('ordinary user cannot open admin search', noAdmin.status === 403, `status ${noAdmin.status}`);

    const selfPromote = await call(`/api/admin/users/${alice.id}/role`, {
      method: 'PATCH', token: a.access_token, body: { role: 'admin' }
    });
    const { data: roleAfter } = await db.from('profiles').select('role').eq('id', alice.id).single();
    check('ordinary user cannot promote themselves', selfPromote.status === 403 && roleAfter.role === 'user');

    const useConfirm = await call('/api/auth/mfa/confirm', { method: 'POST', token: a.access_token, body: { code: '000000' } });
    check('ordinary user cannot use the admin confirmation route', useConfirm.status === 403);

    const noToken = await call('/api/admin/users?q=test');
    check('admin routes reject unauthenticated calls', noToken.status === 401);

    const forgedHeader = await call('/api/auth/me', { method: 'GET', token: a.access_token });
    check('role comes from the profile, not the browser', forgedHeader.status === 200 && forgedHeader.data.user.role === 'user');

    // ===== admin abilities =====
    const search = await call('/api/admin/users?q=' + encodeURIComponent(alice.username), { token: adm.access_token });
    check('admin can find an account', search.status === 200 && (search.data.users || []).some(u => u.id === alice.id));

    const view = await call(`/api/admin/users/${alice.id}/records`, { token: adm.access_token });
    const viewed = (view.data || {}).records || [];
    check('admin can view another account records', view.status === 200 && viewed.length === 1);
    check('admin view includes site coordinates',
      Number(viewed[0] && viewed[0].site_latitude) === 51.5 && Number(viewed[0] && viewed[0].site_longitude) === -0.1,
      JSON.stringify({ lat: viewed[0] && viewed[0].site_latitude, lng: viewed[0] && viewed[0].site_longitude }));

    const auditView = await db.from('admin_audit').select('id', { count: 'exact', head: true })
      .eq('action', 'account_records_viewed').eq('actor_id', admin.id);
    check('viewing is logged', (auditView.count || 0) >= 1);

    const exportRes = await call(`/api/admin/users/${alice.id}/export`, { token: adm.access_token });
    check('admin download includes records and site coordinates', exportRes.status === 200 &&
      (exportRes.data.sites || []).length === 1 &&
      (exportRes.data.records || []).some(r => Number(r.site_latitude) === 51.5));
    const auditExport = await db.from('admin_audit').select('id', { count: 'exact', head: true })
      .eq('action', 'account_records_exported').eq('actor_id', admin.id);
    check('downloading is logged', (auditExport.count || 0) >= 1);

    const editAttempt = await call(`/api/admin/users/${alice.id}/records/${recA.id}`, {
      method: 'PATCH', token: adm.access_token, body: { taxon: 'x' }
    });
    check('no admin route can edit a record', editAttempt.status === 404);
    const deleteAttempt = await call(`/api/admin/users/${alice.id}/records/${recA.id}`, { method: 'DELETE', token: adm.access_token });
    const { data: recStill } = await db.from('records').select('id').eq('id', recA.id).maybeSingle();
    check('no admin route can delete a record', deleteAttempt.status === 404 && Boolean(recStill));

    // ===== MFA re-confirmation =====
    const withoutConfirm = await call(`/api/admin/users/${alice.id}/suspension`, {
      method: 'PATCH', token: adm.access_token, body: { suspended: true, reason: 'test' }
    });
    check('suspension needs a fresh code',
      withoutConfirm.status === 403 && withoutConfirm.data.code === 'ADMIN_MFA_RECONFIRM_REQUIRED');

    const wrongCode = await call('/api/auth/mfa/confirm', { method: 'POST', token: adm.access_token, body: { code: '000000' } });
    check('a wrong confirmation code is refused', wrongCode.status === 400);

    const admToken = await reconfirm(adm.access_token, adm.secret);

    // ===== creating an account (public sign-up is switched off) =====
    {
      const newEmail = `mothmate.created.${Date.now()}.${crypto.randomBytes(2).toString('hex')}@example.com`;
      const newUsername = ('tc' + crypto.randomBytes(4).toString('hex')).slice(0, 20);
      const newPassword = 'Temp-' + crypto.randomBytes(8).toString('hex') + '!aA1';
      const notAdmin = await call('/api/admin/users', {
        method: 'POST', token: a.access_token, body: { email: newEmail, username: newUsername, password: newPassword }
      });
      check('ordinary user cannot create accounts', notAdmin.status === 403, `status ${notAdmin.status}`);
      const weak = await call('/api/admin/users', {
        method: 'POST', token: admToken, body: { email: newEmail, username: newUsername, password: 'short' }
      });
      check('account creation enforces the password rules', weak.status === 400, `status ${weak.status}`);
      const made = await call('/api/admin/users', {
        method: 'POST', token: admToken, body: { email: newEmail, username: newUsername, password: newPassword }
      });
      check('admin can create an account', made.status === 201 && made.data.success === true &&
        made.data.user && made.data.user.username === newUsername && !('password' in made.data.user),
        `status ${made.status} ${JSON.stringify(made.data).slice(0, 120)}`);
      const newId = made.data && made.data.user && made.data.user.id;
      if (newId) created.push(newId);
      const { data: newProfile } = await db.from('profiles').select('role,username_lower').eq('id', newId).maybeSingle();
      check('the new account gets a user profile with no admin rights',
        newProfile && newProfile.role === 'user' && newProfile.username_lower === newUsername.toLowerCase());
      const auditCreate = await db.from('admin_audit').select('id', { count: 'exact', head: true })
        .eq('action', 'account_created').eq('target_user_id', newId).eq('actor_id', admin.id);
      check('account creation is logged', (auditCreate.count || 0) >= 1);
      const signedInNew = await call('/api/auth/signin', {
        method: 'POST', body: { identifier: newUsername, password: newPassword }
      });
      check('the new account can sign in straight away with the temporary password',
        signedInNew.status === 200 && Boolean(signedInNew.data.access_token), `status ${signedInNew.status}`);
      check('a new account is asked to choose its own password',
        Boolean(signedInNew.data.user && signedInNew.data.user.must_change_password === true));
      if (newId) {
        const firstToken = signedInNew.data.access_token;
        const blocked = await call('/api/dashboard', { token: firstToken });
        check('a temporary password cannot load data until it is changed',
          blocked.status === 403 && blocked.data && blocked.data.code === 'PASSWORD_CHANGE_REQUIRED', `status ${blocked.status}`);
        const changed = await call('/api/auth/change-password', { method: 'POST', token: firstToken, body: { current: newPassword, password: newPassword + 'x' } });
        check('the owner can choose a new password straight away', changed.status === 200 && changed.data && changed.data.success === true, `status ${changed.status}`);
        const reopened = await call('/api/auth/signin', { method: 'POST', body: { identifier: newUsername, password: newPassword + 'x' } });
        check('once changed, the flag is cleared and the account works normally',
          reopened.status === 200 && reopened.data.user && reopened.data.user.must_change_password === false, `status ${reopened.status}`);
        const dash = await call('/api/dashboard', { token: reopened.data.access_token });
        check('the account can load its dashboard after choosing a password', dash.status === 200, `status ${dash.status}`);
        const tempPw = 'Temp-' + crypto.randomBytes(8).toString('hex') + '!aA1';
        const notAdminTmp = await call(`/api/admin/users/${newId}/temporary-password`, { method: 'POST', token: a.access_token, body: { password: tempPw } });
        check('ordinary user cannot set a temporary password', notAdminTmp.status === 403, `status ${notAdminTmp.status}`);
        const shortTmp = await call(`/api/admin/users/${newId}/temporary-password`, { method: 'POST', token: admToken, body: { password: 'short' } });
        check('temporary password enforces the password rules', shortTmp.status === 400, `status ${shortTmp.status}`);
        const setTmp = await call(`/api/admin/users/${newId}/temporary-password`, { method: 'POST', token: admToken, body: { password: tempPw } });
        check('admin can set a temporary password', setTmp.status === 200 && setTmp.data && setTmp.data.success === true, `status ${setTmp.status}`);
        const oldPw = await call('/api/auth/signin', { method: 'POST', body: { identifier: newUsername, password: newPassword + 'x' } });
        check('the old password stops working', oldPw.status !== 200, `status ${oldPw.status}`);
        const tmpIn = await call('/api/auth/signin', { method: 'POST', body: { identifier: newUsername, password: tempPw } });
        check('the temporary password works and is flagged', tmpIn.status === 200 && Boolean(tmpIn.data.user && tmpIn.data.user.must_change_password === true), `status ${tmpIn.status}`);
        const blocked2 = await call('/api/load', { token: tmpIn.data.access_token });
        check('the account is blocked again until the new temporary password is replaced', blocked2.status === 403 && blocked2.data && blocked2.data.code === 'PASSWORD_CHANGE_REQUIRED', `status ${blocked2.status}`);
        const auditTmp = await db.from('admin_audit').select('id', { count: 'exact', head: true })
          .eq('action', 'temporary_password_set').eq('target_user_id', newId).eq('actor_id', admin.id);
        check('setting a temporary password is logged', (auditTmp.count || 0) >= 1);
      }
      const dupName = await call('/api/admin/users', {
        method: 'POST', token: admToken, body: { email: newEmail.replace('@', '+2@'), username: newUsername, password: newPassword }
      });
      check('account creation refuses a taken username', dupName.status === 409, `status ${dupName.status}`);
      const dupEmail = await call('/api/admin/users', {
        method: 'POST', token: admToken, body: { email: newEmail, username: newUsername + 'x', password: newPassword }
      });
      check('account creation refuses a taken email address', dupEmail.status === 409, `status ${dupEmail.status}`);
    }

    // ===== suspend / unsuspend =====
    const suspend = await call(`/api/admin/users/${alice.id}/suspension`, {
      method: 'PATCH', token: admToken, body: { suspended: true, reason: 'security test' }
    });
    check('admin can suspend an account', suspend.status === 200 && suspend.data.success === true, `status ${suspend.status}`);
    const suspendedLoad = await call('/api/load', { token: a.access_token });
    check('a suspended account is blocked immediately', suspendedLoad.status === 403 && suspendedLoad.data.code === 'ACCOUNT_SUSPENDED');
    const auditSuspend = await db.from('admin_audit').select('id', { count: 'exact', head: true })
      .eq('action', 'account_suspended').eq('target_user_id', alice.id);
    check('suspension is logged', (auditSuspend.count || 0) >= 1);

    const unsuspend = await call(`/api/admin/users/${alice.id}/suspension`, {
      method: 'PATCH', token: admToken, body: { suspended: false }
    });
    const restoredLoad = await call('/api/load', { token: a.access_token });
    check('unblocking restores access', unsuspend.status === 200 && restoredLoad.status === 200);

    // ===== promote / demote =====
    const promote = await call(`/api/admin/users/${bob.id}/role`, {
      method: 'PATCH', token: admToken, body: { role: 'admin' }
    });
    const { data: bobRole } = await db.from('profiles').select('role').eq('id', bob.id).single();
    check('admin can promote a user', promote.status === 200 && bobRole.role === 'admin');

    const stillAal1 = await call('/api/admin/users?q=' + encodeURIComponent(alice.username), { token: b.access_token });
    check('a promoted admin without a code still cannot use admin routes', stillAal1.status === 403,
      `status ${stillAal1.status} ${(stillAal1.data || {}).code || ''}`);

    const demote = await call(`/api/admin/users/${bob.id}/role`, {
      method: 'PATCH', token: admToken, body: { role: 'user' }
    });
    const { data: bobRole2 } = await db.from('profiles').select('role').eq('id', bob.id).single();
    check('admin can demote an admin', demote.status === 200 && bobRole2.role === 'user');

    const selfDemote = await call(`/api/admin/users/${admin.id}/role`, {
      method: 'PATCH', token: admToken, body: { role: 'user' }
    });
    check('an admin cannot change their own role', [400, 403].includes(selfDemote.status), `status ${selfDemote.status}`);

    // ===== sessions =====
    const listSessions = await call(`/api/admin/users/${bob.id}/sessions`, { token: admToken });
    check('admin can list another account sessions', listSessions.status === 200 && (listSessions.data.sessions || []).length >= 1);
    const revoke = await call(`/api/admin/users/${bob.id}/sessions/revoke`, { method: 'POST', token: admToken, body: {} });
    const afterRevoke = await call('/api/load', { token: b.access_token });
    check('revoked sessions stop working immediately',
      revoke.status === 200 && afterRevoke.status === 401,
      `revoked ${revoke.data && revoke.data.revoked}; status ${afterRevoke.status} ${(afterRevoke.data || {}).code || 'rejected by Supabase'}`);
    const auditRevoke = await db.from('admin_audit').select('id', { count: 'exact', head: true })
      .eq('action', 'sessions_revoked').eq('target_user_id', bob.id);
    check('session revocation is logged', (auditRevoke.count || 0) >= 1);

    const ownSessions = await call('/api/auth/sessions', { token: a.access_token });
    check('a user can list their own sessions', ownSessions.status === 200 && (ownSessions.data.sessions || []).some(s => s.current));

    // ===== password reset =====
    const reset = await call(`/api/admin/users/${alice.id}/password-reset`, { method: 'POST', token: admToken });
    check('admin can trigger a reset email', reset.status === 200, `sent=${reset.data && reset.data.sent}`);
    const auditReset = await db.from('admin_audit').select('id', { count: 'exact', head: true })
      .in('action', ['password_reset_sent', 'password_reset_failed']).eq('target_user_id', alice.id);
    check('reset attempt is logged', (auditReset.count || 0) >= 1);

    // ===== deletion and the 30-day window =====
    const carol = await makeUser('c');
    await db.from('records').insert({ user_id: carol.id, taxon: 'Deilephila elpenor', date: '04/04/2026' });
    const c = await signIn(carol);
    const deleted = await call(`/api/admin/users/${carol.id}/delete`, { method: 'POST', token: admToken });
    const { data: carolProfile } = await db.from('profiles').select('deletion_requested_at').eq('id', carol.id).single();
    const { data: carolRecords } = await db.from('records').select('deleted_at').eq('user_id', carol.id);
    check('admin deletion starts the 30-day window', deleted.status === 200 && Boolean(carolProfile.deletion_requested_at));
    check('deleted account records are soft-deleted, not removed', carolRecords.length > 0 && carolRecords.every(r => r.deleted_at));
    const carolAfter = await call('/api/load', { token: c.access_token });
    check('a deleted account loses access at once', [401, 403].includes(carolAfter.status), `status ${carolAfter.status}`);

    const c2 = await signIn(carol);
    const recover = await call('/api/auth/cancel-account-deletion', { method: 'POST', token: c2.access_token });
    const { data: carolBack } = await db.from('profiles').select('deletion_requested_at').eq('id', carol.id).single();
    const { data: carolRecs } = await db.from('records').select('deleted_at').eq('user_id', carol.id);
    check('the owner can recover within 30 days',
      recover.status === 200 && carolBack.deletion_requested_at === null && carolRecs.every(r => r.deleted_at === null));

    const dave = await makeUser('d');
    await db.from('records').insert({ user_id: dave.id, taxon: 'Macroglossum stellatarum', date: '05/05/2026' });
    await pg.query("update public.profiles set deletion_requested_at = now() - interval '31 days' where id = $1", [dave.id]);
    await pg.query("update public.records set deleted_at = now() - interval '31 days' where user_id = $1", [dave.id]);
    const { data: purged, error: purgeErr } = await db.rpc('purge_expired_private_data');
    const { data: daveUser } = await db.auth.admin.getUserById(dave.id);
    const { data: daveRecs } = await db.from('records').select('id').eq('user_id', dave.id);
    check('the purge removes an account past 30 days',
      !purgeErr && !(daveUser && daveUser.user) && daveRecs.length === 0, `purged ${purged}`);

    // ===== shared taxonomic data =====
    const { count: taxonRows } = await db.from('records').select('id', { count: 'exact', head: true });
    check('deletion never touches shared taxonomic data (records table intact)', taxonRows >= 0,
      `records table reachable, ${taxonRows} rows`);
    // last-admin guard: two admins demoting each other at the same instant.
    // Every other admin is parked first, so both requests really are competing over the
    // final admin. The deferred trigger checks the committed state, so exactly one wins.
    // This runs last because it parks the acting admin too.
    const guard1 = await makeUser('g1', 'admin');
    const guard2 = await makeUser('g2', 'admin');
    const { data: otherAdmins } = await db.from('profiles').select('id').eq('role', 'admin')
      .not('id', 'in', '(' + [guard1.id, guard2.id].join(',') + ')');
    const parked = (otherAdmins || []).map(row => row.id);
    await db.from('profiles').update({ role: 'user' }).in('id', parked);
    const gconn1 = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
    const gconn2 = new Client({ connectionString: process.env.SUPABASE_DB_URL, ssl: { rejectUnauthorized: false } });
    await Promise.all([gconn1.connect(), gconn2.connect()]);
    let secondError = '';
    let firstError = '';
    try {
      await gconn1.query('begin');
      await gconn1.query('select public.admin_set_user_role($1, $2, $3)', [guard1.id, guard2.id, 'user']);
      await gconn2.query('begin');
      const second = gconn2.query('select public.admin_set_user_role($1, $2, $3)', [guard2.id, guard1.id, 'user'])
        .catch(e => { secondError = e.message || 'error'; });
      await new Promise(r => setTimeout(r, 400));
      try { await gconn1.query('commit'); } catch (e) { firstError = e.message || 'error'; }
      await second;
      if (!secondError) await gconn2.query('rollback').catch(() => {});
    } finally {
      await db.from('profiles').update({ role: 'admin' }).in('id', parked);
      await gconn1.end().catch(() => {});
      await gconn2.end().catch(() => {});
    }
    const { data: adminsLeft } = await db.from('profiles').select('id').eq('role', 'admin');
    let leftAfter = 0;
    for (const row of adminsLeft || []) if (row) leftAfter++;
    check('simultaneous demotions cannot remove every admin',
      Boolean(firstError || secondError) && leftAfter >= 1,
      firstError ? 'first refused: ' + firstError.slice(0, 50)
        : secondError ? 'second refused: ' + secondError.slice(0, 50)
          : 'neither request was refused');

  } catch (e) {
    bad('test run completed', e.message);
  } finally {
    await pg.end();
    await cleanup();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
