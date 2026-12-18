// ========== ACCOUNT / SESSION ==========
const AUTH_KEY = 'mothmate.auth';
const LOCAL_DELETION_PREFIX = 'mothmate.accountDeletion.';
const NOTICE_KEY = 'mothmate.notice';
const IDLE_MS = 30 * 60 * 1000;   // same limit the server enforces
const ACCOUNT_RECOVERY_MS = 30 * 24 * 60 * 60 * 1000;
// crypto.randomUUID only exists in secure contexts (HTTPS or localhost). Build a UUID v4
// from crypto.getRandomValues instead so saving and importing still work over plain HTTP.
function newUuid() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    try { return window.crypto.randomUUID(); } catch (err) { /* fall through to the manual version */ }
  }
  const b = new Uint8Array(16);
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') window.crypto.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function readAuth() {
  try {
    const a = JSON.parse(localStorage.getItem(AUTH_KEY));
    return a && a.access_token && a.refresh_token && a.user && a.user.id ? a : null;
  } catch { return null; }
}
function storeAuth(a) {
  try { localStorage.setItem(AUTH_KEY, JSON.stringify({ access_token: a.access_token, refresh_token: a.refresh_token, expires_at: a.expires_at, user: a.user })); } catch {}
}
// Everything remembered for one account on this browser: settings and theme first-paint copy.
// Signing out removes all of it, so the next person on a shared computer sees nothing.
function clearAccountLocalKeys(userId) {
  try {
    const prefix = 'mothmate.u.' + userId + '.';
    Object.keys(localStorage).filter(key => key.startsWith(prefix)).forEach(key => localStorage.removeItem(key));
  } catch {}
}
function clearAuth() {
  try {
    const saved = JSON.parse(localStorage.getItem(AUTH_KEY) || 'null');
    if (saved && saved.user && saved.user.id) clearAccountLocalKeys(saved.user.id);
  } catch {}
  try { sessionStorage.removeItem('mothmate.settingsAdopted'); } catch {}
  try { localStorage.removeItem(AUTH_KEY); } catch {}
}
function clearExpiredLocalAccountData() {
  try {
    Object.keys(localStorage).filter(key => key.startsWith(LOCAL_DELETION_PREFIX)).forEach(key => {
      const requestedAt = Date.parse(localStorage.getItem(key));
      if (!Number.isFinite(requestedAt) || Date.now() < requestedAt + ACCOUNT_RECOVERY_MS) return;
      const userId = key.slice(LOCAL_DELETION_PREFIX.length);
      Object.keys(localStorage).filter(item => item.startsWith('mothmate.u.' + userId + '.'))
        .forEach(item => localStorage.removeItem(item));
      localStorage.removeItem(key);
    });
  } catch (err) {
    console.warn('Could not clean expired local account settings:', err);
  }
}
clearExpiredLocalAccountData();

// the link in a password-reset email comes back as  .../#access_token=...&type=recovery
let recoveryToken = null, recoveryProblem = false;
let adminMfaLinkToken = null, adminMfaLinkChallenge = null, adminMfaLinkProblem = false;
const ADMIN_MFA_CHALLENGE_KEY = 'mothmate.adminMfaChallenge';
try {
  const pageUrl = new URL(location.href);
  const hp = new URLSearchParams(pageUrl.hash.replace(/^#/, ''));
  let savedChallenge = '';
  try { savedChallenge = localStorage.getItem(ADMIN_MFA_CHALLENGE_KEY) || ''; } catch (storageErr) {
    console.warn('Could not read the pending admin sign-in:', storageErr);
  }
  adminMfaLinkChallenge = pageUrl.searchParams.get('adminMfaChallenge') || savedChallenge;
  if (!/^[0-9a-f-]{36}$/i.test(adminMfaLinkChallenge || '')) adminMfaLinkChallenge = null;
  if (hp.get('type') === 'recovery' && hp.get('access_token')) {
    recoveryToken = hp.get('access_token');
    clearAuth();                                   // whoever was signed in here is signed out
  } else if (hp.get('type') === 'magiclink') {
    adminMfaLinkToken = hp.get('access_token');
    if (!adminMfaLinkToken) adminMfaLinkProblem = true;
    clearAuth();
  } else if (hp.get('error') && /otp|expired|access_denied/i.test(hp.get('error_code') + ' ' + hp.get('error'))) {
    if (adminMfaLinkChallenge) adminMfaLinkProblem = true;
    else recoveryProblem = true;
  }
  if (adminMfaLinkToken || adminMfaLinkProblem) {
    pageUrl.hash = '';
    pageUrl.searchParams.delete('adminMfaChallenge');
    history.replaceState(null, '', pageUrl.pathname + pageUrl.search);
  }
  if (recoveryToken || recoveryProblem) history.replaceState(null, '', location.pathname + location.search);   // keep the token out of the address bar
} catch (e) {}

let auth = readAuth();
let accountPending = Boolean(auth && auth.user.deletion_requested_at);
// Everything this page remembers locally (sites, methods, padlocks, sort) is kept per account,
// so two people sharing a browser never see each other's data.
const NS = auth ? 'mothmate.u.' + auth.user.id + '.' : 'mothmate.signedout.';

// one-time: bring pre-accounts settings across to the first account that signs in
if (auth) {
  try {
    if (!localStorage.getItem('mothmate.legacyMigrated')) {
      ['sites', 'methods', 'locks', 'sort'].forEach(k => {
        const old = localStorage.getItem('mothmate.' + k);
        if (old !== null && localStorage.getItem(NS + k) === null) localStorage.setItem(NS + k, old);
        if (old !== null) localStorage.removeItem('mothmate.' + k);   // don't leave the old copy behind on a shared computer
      });
      localStorage.setItem('mothmate.legacyMigrated', '1');
    }
  } catch {}
}

let refreshPromise = null;
// Result: true (new session stored), 'idle' (ended for inactivity), false (refused) or
// 'unavailable' (server unreachable or faulty: the caller must keep the session).
function refreshSession() {
  if (!auth) return Promise.resolve(false);
  if (!refreshPromise) {
    refreshPromise = fetch('/api/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: auth.refresh_token })
    })
      .then(async r => {
        // 403 as well as 401: a suspended or deletion-pending account must not renew its session.
        if (r.status === 401 || r.status === 403) {
          const d = await r.json().catch(() => ({}));
          return d.code === 'SESSION_IDLE' ? 'idle' : false;
        }
        if (!r.ok) return 'unavailable';
        const d = await r.json();
        if (!d.user || d.user.id !== auth.user.id) return false;
        auth = d; storeAuth(d);
        return true;
      })
      .catch(() => 'unavailable')
      .finally(() => { refreshPromise = null; });
  }
  return refreshPromise;
}
// Puts the loading card into sign-out mode so the app is covered while the session ends.
function hideSigningOut() {
  const label = document.getElementById('loadScreenText');
  if (label) label.textContent = 'Loading your records…';
  document.body.classList.remove('signing-out');
}
function showSigningOut() {
  const label = document.getElementById('loadScreenText');
  if (label) label.textContent = 'Signing you out…';
  document.body.classList.add('signing-out');
  clearTimeout(loadScreenTimer);
}
// Shows the card straight away, tells the server if asked, then returns to the sign-in page.
// The request is given a few seconds at most, so a slow network can't leave the card stuck.
async function signOut(endpoint) {
  if (document.body.classList.contains('signing-out')) return;
  showSigningOut();
  // A setting edited just before signing out may still be waiting on the short save delay.
  // Send it now, and if it can't be saved, ask before throwing the edit away.
  if (!(await flushSettingsBeforeSignOut())) {
    if (!window.confirm('Your latest settings change has not been saved. Sign out anyway and lose that change?')) {
      hideSigningOut();
      return;
    }
  }
  if (endpoint) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 4000);
    try { await authFetch(endpoint, { method: 'POST', signal: stop.signal }); } catch {}
    clearTimeout(timer);
  }
  clearAuth();
  location.reload();
}
function forceSignOut() { showSigningOut(); clearAuth(); location.reload(); }
// The server ended the session because it went unused. Say why on the sign-in page.
function signedOutForIdle() {
  try { localStorage.setItem(NOTICE_KEY, 'idle'); } catch {}
  showSigningOut();
  clearAuth();
  location.reload();
  return false;
}
function showAccountRecovery(requestedAt) {
  accountPending = true;
  if (auth && auth.user) {
    auth.user.deletion_requested_at = requestedAt || auth.user.deletion_requested_at;
    storeAuth(auth);
  }
  const modal = document.getElementById('accountRecoveryModal');
  if (!modal) return;
  const deadline = Date.parse(requestedAt || (auth && auth.user.deletion_requested_at));
  const expired = Number.isFinite(deadline) && Date.now() >= deadline + ACCOUNT_RECOVERY_MS;
  document.getElementById('accountRecoveryMessage').textContent = expired
    ? 'The 30-day recovery period has expired. The account will be permanently deleted during the next retention cleanup.'
    : 'Your account and records are scheduled for deletion after 30 days. Restore your account before then to keep them.';
  document.getElementById('cancelAccountDeletion').hidden = expired;
  modal.hidden = false;
}
// An admin-created account, or one given a temporary password, must pick its own password
// before the server will do anything else for it. Reopened whenever PASSWORD_CHANGE_REQUIRED.
let tempPasswordWired = false;
function showTempPasswordChange() {
  const modal = document.getElementById('tempPasswordModal');
  if (!modal) return;
  modal.hidden = false;
  if (tempPasswordWired) return;
  tempPasswordWired = true;
  const status = document.getElementById('tpStatus');
  document.getElementById('tpSignOut').onclick = () => signOut();
  document.getElementById('tempPasswordForm').onsubmit = async event => {
    event.preventDefault();
    const current = document.getElementById('tp-current').value, password = document.getElementById('tp-new').value;
    if (!current || !password) { flash(status, 'Enter the temporary password and the new one.', true); return; }
    if (password.length < 8) { flash(status, 'The new password must be at least 8 characters.', true); return; }
    const button = document.getElementById('tpSave');
    button.disabled = true; flash(status, 'Changing the password...');
    try {
      const res = await authFetch('/api/auth/change-password', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ current, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not change the password.');
      try { sessionStorage.setItem('mothmate.passwordNotice', 'Your password has been changed. Please sign in with your new one.'); } catch {}
      await signOut();
    } catch (error) { flash(status, error.message, true); button.disabled = false; }
  };
}

// fetch() that sends the sign-in token, renews it once if it has expired, and signs out if that fails
async function authFetch(url, opts = {}) {
  const send = () => fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + (auth ? auth.access_token : '') } });
  let res = await send();
  if (res.status === 401 && auth) {
    const first = await res.clone().json().catch(() => ({}));
    if (first.code === 'SESSION_IDLE') { signedOutForIdle(); return res; }
    const renewed = await refreshSession();
    if (renewed === 'idle') { signedOutForIdle(); return res; }
    if (renewed === true) res = await send();
    // A dropped connection or a server fault during renewal is not a reason to sign out.
    if (res.status === 401 && renewed !== 'unavailable') forceSignOut();
  }
  if (res.status === 403) {
    const data = await res.clone().json().catch(() => ({}));
    if (data.code === 'ACCOUNT_DELETION_PENDING') showAccountRecovery(data.deletion_requested_at);
    if (data.code === 'PASSWORD_CHANGE_REQUIRED') showTempPasswordChange();
  }
  return res;
}

// ----- sign-in / create-account / forgot-password page -----
(function setupGate() {
  if (auth) {
    document.body.classList.remove('logged-out');
    document.getElementById('userEmail').textContent = auth.user.username || auth.user.email || '';
    // Local companion to the server's limit: warn, then sign out, without leaving the tab
    // in a half-signed-in state. Any interaction restarts the clock.
    let idleTimer, idleWarn;
    const idleReset = () => {
      clearTimeout(idleTimer); clearTimeout(idleWarn);
      idleWarn = setTimeout(() => toast('You have not used MothMate for a while. You will be signed out in two minutes.', { id: 'idle' }), IDLE_MS - 2 * 60 * 1000);
      idleTimer = setTimeout(signedOutForIdle, IDLE_MS);
    };
    ['pointerdown', 'keydown', 'focus'].forEach(ev => window.addEventListener(ev, idleReset, { passive: true }));
    idleReset();
    if (accountPending) showAccountRecovery(auth.user.deletion_requested_at);
    if (auth.user.must_change_password) showTempPasswordChange();
    document.getElementById('btnSignOut').onclick = () => signOut('/api/auth/signout');
    document.getElementById('accountRecoverySignOut').onclick = () => document.getElementById('btnSignOut').click();
    document.getElementById('cancelAccountDeletion').onclick = async () => {
      const button = document.getElementById('cancelAccountDeletion');
      const status = document.getElementById('accountRecoveryStatus');
      button.disabled = true; status.className = 'status'; status.textContent = 'Restoring...';
      try {
        const res = await authFetch('/api/auth/cancel-account-deletion', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not restore the account.');
        auth.user.deletion_requested_at = null;
        storeAuth(auth);
        try { localStorage.removeItem(LOCAL_DELETION_PREFIX + auth.user.id); } catch (storageErr) {
          console.warn('Could not clear the local account-deletion notice:', storageErr);
        }
        accountPending = false;
        location.reload();
      } catch (err) {
        status.className = 'status error'; status.textContent = err.message; button.disabled = false;
      }
    };

    // Account deletion is recoverable for 30 days; signing in again can cancel it.
    const dm = document.getElementById('deleteAccountModal');
    const dpw = document.getElementById('deleteAccountPassword');
    const dstatus = document.getElementById('deleteAccountStatus');
    const dok = document.getElementById('deleteAccountOk');
    const closeDelete = () => { dm.hidden = true; dpw.value = ''; dstatus.textContent = ''; dok.disabled = false; };
    document.getElementById('btnDeleteAccount').onclick = () => { dm.hidden = false; dpw.focus(); };
    document.getElementById('deleteAccountCancel').onclick = closeDelete;
    dm.onclick = (e) => { if (e.target === dm) closeDelete(); };
    dm.onkeydown = (e) => { if (e.key === 'Escape') closeDelete(); };
    const doDelete = async () => {
      dstatus.className = 'status error';
      if (!dpw.value) { dstatus.textContent = 'Please enter your password.'; return; }
      dok.disabled = true; dstatus.className = 'status'; dstatus.textContent = 'Scheduling deletion...';
      try {
        const res = await authFetch('/api/auth/delete-account', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: dpw.value })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Could not schedule account deletion.');
        try {
          localStorage.setItem(LOCAL_DELETION_PREFIX + auth.user.id, data.deletion_requested_at || new Date().toISOString());
          sessionStorage.setItem('mothmate.accountDeletionNotice', 'Account deletion is scheduled. Sign in within 30 days to restore your account and records.');
        } catch (storageErr) { console.warn('Could not save local account-deletion notice:', storageErr); }
        await signOut();
      } catch (err) {
        dstatus.className = 'status error'; dstatus.textContent = err.message; dok.disabled = false;
      }
    };
    dok.onclick = doDelete;
    dpw.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); doDelete(); } };
    return;
  }
  const form = document.getElementById('authForm');
  const adminOtpForm = document.getElementById('adminOtpForm');
  const status = document.getElementById('authStatus');
  try {
    if (localStorage.getItem(NOTICE_KEY) === 'idle') {
      localStorage.removeItem(NOTICE_KEY);
      status.textContent = 'You were signed out after 30 minutes of inactivity. Please sign in again.';
    }
  } catch {}
  const pw = document.getElementById('auth-password');
  const confirmPw = document.getElementById('auth-confirm');
  let mode = recoveryToken ? 'reset' : 'signin';
  let resendFrom = 'signin';   // the tab the resend link was opened from, so Back returns there
  const backBtn = document.getElementById('btnBackSignin');
  const show = (id, on) => { document.getElementById(id).hidden = !on; };
  const HINTS = {
    forgot: 'Enter the email you signed up with and we will send you a link to choose a new password.',
    reset: 'Choose a new password for your account.',
    resend: 'Enter the email you signed up with and we will send a new confirmation link.'
  };
  let signupsAllowed = true;   // set to false once the server reports self sign-up is off
  function setMode(m) {
    if (m === 'signup' && !signupsAllowed) m = 'signin';
    mode = m;
    const signup = m === 'signup', signin = m === 'signin', forgot = m === 'forgot', reset = m === 'reset', resend = m === 'resend';
    document.getElementById('tabSignin').classList.toggle('active', signin);
    document.getElementById('tabSignup').classList.toggle('active', signup);
    show('usernameWrap', signup);
    show('emailWrap', !reset);
    show('passwordWrap', !forgot && !resend);
    show('confirmWrap', signup || reset);
    show('consentWrap', signup);
    show('forgotWrap', signin);
    show('resendWrap', signup);
    show('backWrap', resend);
    backBtn.textContent = 'Back to ' + (resendFrom === 'signup' ? 'create account' : 'sign in');
    const hint = document.getElementById('authHint');
    hint.hidden = !HINTS[m]; hint.textContent = HINTS[m] || '';
    const idInput = document.getElementById('auth-email');
    idInput.type = (signup || forgot || resend) ? 'email' : 'text';
    idInput.autocomplete = (signup || forgot || resend) ? 'email' : 'username';
    document.getElementById('emailLabel').textContent = (signup || forgot || resend) ? 'Email' : 'Email or username';
    document.getElementById('passwordLabel').textContent = reset ? 'New password' : 'Password';
    document.getElementById('authSubmit').textContent = signup ? 'Create account' : forgot ? 'Send reset link' : resend ? 'Resend confirmation email' : reset ? 'Set new password' : 'Sign in';
    pw.autocomplete = (signup || reset) ? 'new-password' : 'current-password';
    status.textContent = ''; status.className = 'status';
  }
  document.getElementById('tabSignin').onclick = () => setMode('signin');
  document.getElementById('tabSignup').onclick = () => setMode('signup');
  document.getElementById('btnForgot').onclick = () => setMode('forgot');
  document.getElementById('btnResend').onclick = () => { resendFrom = mode === 'signup' ? 'signup' : 'signin'; setMode('resend'); };
  backBtn.onclick = () => setMode(resendFrom);
  document.querySelectorAll('.pw-toggle').forEach(b => b.onclick = () => {
    const input = document.getElementById(b.dataset.for);
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    b.textContent = reveal ? 'Hide' : 'Show';
    b.setAttribute('aria-label', reveal ? 'Hide password' : 'Show password');
    b.setAttribute('aria-pressed', String(reveal));
  });
  setMode(mode);
  // If the server says self sign-up is switched off, do not offer a button that always fails.
  fetch('/api/auth/settings').then(r => r.ok ? r.json() : null).then(settings => {
    if (!settings || settings.signupsEnabled !== false) return;
    signupsAllowed = false;
    document.getElementById('tabSignup').hidden = true;
    document.getElementById('signupClosedNote').hidden = false;
    if (mode === 'signup') setMode('signin');
  }).catch(() => {});
  if (recoveryProblem) { status.className = 'status error'; status.textContent = 'That reset link has expired or was already used. Choose "Forgot your password?" to get a new one.'; }
  try {
    const notice = sessionStorage.getItem('mothmate.accountDeletionNotice');
    if (notice) {
      sessionStorage.removeItem('mothmate.accountDeletionNotice');
      status.className = 'status success'; status.textContent = notice;
    }
  } catch (storageErr) { console.warn('Could not read the account-deletion notice:', storageErr); }
  try {
    const notice = sessionStorage.getItem('mothmate.passwordNotice');
    if (notice) {
      sessionStorage.removeItem('mothmate.passwordNotice');
      status.className = 'status success'; status.textContent = notice;
    }
  } catch (storageErr) { console.warn('Could not read the password notice:', storageErr); }

  async function postJSON(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  }

  // Two-step sign-in: password, then a 6-digit code from an authenticator app.
  // The server holds the half-finished session; this page only sees a challenge id.
  let mfaChallengeId = null;
  let mfaMode = 'login';   // 'login' or 'enrol'
  const mfaForm = document.getElementById('adminOtpForm');
  const mfaCode = document.getElementById('adminOtpCode');
  const mfaStatus = document.getElementById('adminOtpStatus');
  const mfaQr = document.getElementById('mfaQr');
  const mfaSecret = document.getElementById('mfaSecret');
  const mfaSubmit = document.getElementById('adminOtpSubmit');

  function showMfa(mode) {
    mfaMode = mode;
    form.hidden = true;
    mfaForm.hidden = false;
    mfaCode.value = '';
    mfaStatus.className = 'status';
    if (mode === 'login') {
      mfaStatus.textContent = 'Open your authenticator app and enter the 6-digit code for MothMate.';
      mfaSubmit.textContent = 'Verify code and sign in';
      mfaCode.focus();
    } else {
      mfaStatus.textContent = 'Admins need an authenticator app. Scan the code with Google Authenticator, 1Password, Authy or similar, then enter the 6-digit code it shows.';
      mfaSubmit.textContent = 'Turn on authenticator';
    }
  }
  document.getElementById('adminOtpBack').onclick = () => {
    mfaChallengeId = null;
    mfaCode.value = '';
    mfaForm.hidden = true;
    form.hidden = false;
    pw.value = '';
    status.textContent = '';
    if (mfaQr) mfaQr.innerHTML = '';
    if (mfaSecret) mfaSecret.textContent = '';
  };
  mfaForm.onsubmit = async e => {
    e.preventDefault();
    if (!mfaChallengeId) { mfaStatus.className = 'status error'; mfaStatus.textContent = 'That sign-in expired. Please sign in again.'; return; }
    const code = mfaCode.value.trim();
    if (!/^\d{6}$/.test(code)) { mfaStatus.className = 'status error'; mfaStatus.textContent = 'Enter the 6-digit code from your authenticator app.'; return; }
    mfaSubmit.disabled = true;
    mfaStatus.className = 'status'; mfaStatus.textContent = 'Checking the code...';
    try {
      const data = mfaMode === 'enrol'
        ? await postJSON('/api/auth/mfa/enrol-finish', { challengeId: mfaChallengeId, code })
        : await postJSON('/api/auth/mfa/verify', { challengeId: mfaChallengeId, code });
      storeAuth(data);
      location.reload();
    } catch (err) {
      mfaStatus.className = 'status error'; mfaStatus.textContent = err.message;
    } finally { mfaSubmit.disabled = false; }
  };

  async function startEnrolment() {
    showMfa('enrol');
    mfaStatus.textContent = 'Preparing a new authenticator...';
    try {
      const data = await postJSON('/api/auth/mfa/enrol-start', { challengeId: mfaChallengeId });
      if (mfaQr && data.qr) {
        const img = document.createElement('img');
        img.src = data.qr;
        img.alt = 'Authenticator setup QR code';
        img.width = 180; img.height = 180;
        mfaQr.innerHTML = '';
        mfaQr.appendChild(img);
      }
      if (mfaSecret) mfaSecret.textContent = data.secret ? 'Or type this key: ' + data.secret : '';
      mfaStatus.textContent = 'Scan the code, then enter the 6-digit number shown in the app.';
      mfaCode.focus();
    } catch (err) {
      mfaStatus.className = 'status error'; mfaStatus.textContent = err.message;
    }
  }

  form.onsubmit = async (e) => {
    e.preventDefault();
    const email = document.getElementById('auth-email').value.trim();
    const password = pw.value;
    const btn = document.getElementById('authSubmit');
    status.className = 'status error';

    if (mode === 'forgot') {
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) { status.textContent = 'Please enter a valid email address.'; return; }
      btn.disabled = true; status.className = 'status'; status.textContent = 'Sending...';
      try {
        await postJSON('/api/auth/forgot', { email });
        status.className = 'status success';
        status.textContent = 'If that email has an account, a reset link is on its way. Check your inbox and spam folder.';
      } catch (err) { status.className = 'status error'; status.textContent = err.message; }
      finally { btn.disabled = false; }
      return;
    }
    if (mode === 'resend') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status.textContent = 'Please enter a valid email address.'; return; }
      btn.disabled = true; status.className = 'status'; status.textContent = 'Sending...';
      try {
        await postJSON('/api/auth/resend-confirmation', { email });
        status.className = 'status success';
        status.textContent = 'If that email is waiting for confirmation, a new link is on its way. Check your inbox and spam folder.';
      } catch (err) { status.className = 'status error'; status.textContent = err.message; }
      finally { btn.disabled = false; }
      return;
    }
    if (mode === 'reset') {
      if (password.length < 8) { status.textContent = 'Password must be at least 8 characters.'; return; }
      if (password !== confirmPw.value) { status.textContent = 'The two passwords do not match.'; return; }
      btn.disabled = true; status.className = 'status'; status.textContent = 'Saving...';
      try {
        await postJSON('/api/auth/reset', { access_token: recoveryToken, password });
        recoveryToken = null;
        setMode('signin');
        pw.value = ''; confirmPw.value = '';
        status.className = 'status success';
        status.textContent = 'Your password has been changed. Please sign in with the new password.';
      } catch (err) { status.className = 'status error'; status.textContent = err.message; }
      finally { btn.disabled = false; }
      return;
    }

    if (!email || !password) { status.textContent = mode === 'signup' ? 'Please enter your email and password.' : 'Please enter your email or username and your password.'; return; }
    const username = document.getElementById('auth-username').value.trim();
    if (mode === 'signup') {
      if (!/^[A-Za-z0-9_.-]{3,20}$/.test(username)) { status.textContent = 'Username must be 3-20 characters: letters, numbers, dots, dashes or underscores.'; return; }
      if (!document.getElementById('auth-consent').checked) { status.textContent = 'Please tick the box to agree to the Terms of Use and Privacy Policy.'; return; }
      if (password.length < 8) { status.textContent = 'Password must be at least 8 characters.'; return; }
      if (password !== confirmPw.value) { status.textContent = 'The two passwords do not match.'; return; }
    }
    btn.disabled = true;
    status.className = 'status'; status.textContent = mode === 'signup' ? 'Creating account...' : 'Signing in...';
    try {
      const data = await postJSON(mode === 'signup' ? '/api/auth/signup' : '/api/auth/signin',
        mode === 'signup' ? { email, username, password } : { identifier: email, password });
      if (data.needsConfirmation) {
        setMode('signin');
        status.className = 'status success';
        status.textContent = 'Account created. Check your email for a confirmation link, then sign in.';
        pw.value = '';
        return;
      }
      if (data.needsMfa) {
        mfaChallengeId = data.challengeId;
        showMfa('login');
        return;
      }
      if (data.needsMfaEnrolment) {
        mfaChallengeId = data.challengeId;
        await startEnrolment();
        return;
      }
      storeAuth(data);
      location.reload();
    } catch (err) {
      status.className = 'status error';
      status.textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
})();

let allRecords = [];
let recordsLoaded = false, recordsPromise = null;   // the full list is fetched on first use
let dashData = null;                                  // totals from /api/dashboard
let recordsLoading = false;
let loadScreenTimer = null;
// The loading screen is CSS-driven: body:not(.logged-out):not(.records-ready) shows it.
// Hide it once the first load settles (or fails), so it can never leave the app covered.
function markRecordsReady() {
  clearTimeout(loadScreenTimer);
  document.body.classList.add('records-ready');
}
let recordsLoadFailed = false;   // true after a failed first load, so the table keeps showing the error and Try again button   // true while the first load runs, so the table shows placeholders instead of "no records"
let editingRecordId = null;
let editingRecordVersion = null;   // the version the edit form was opened with
function skeletonRows() {
  return Array.from({ length: 8 }, () => '<tr class="skel-row" aria-hidden="true"><td colspan="99"><div class="skel-line"></div></td></tr>').join('') +
    '<tr><td colspan="99" class="sr-only" role="status">Loading your records...</td></tr>';
}
let selectedRecords = new Set();
let pendingDeleteId = null;
let previewRecords = [];

// ========== DATE PARSING — day-first. Accepts 21/12/25, 21/12/2025, 21 Dec 2025, 2025-12-21, Dec 2025 ... ==========
const MONTHS = ['january','february','march','april','may','june','july',
                'august','september','october','november','december'];
const IGNORED_DATE_WORDS = new Set([
  'mon','monday','tue','tues','tuesday','wed','weds','wednesday',
  'thu','thur','thurs','thursday','fri','friday','sat','saturday','sun','sunday',
  'of','the','on','at','t','z','utc','gmt'
]);

const _normCache = new Map();
function normalizeDateText(input) {
  const key = String(input ?? '');
  let v = _normCache.get(key);
  if (v === undefined) { v = normalizeDateTextRaw(key); if (_normCache.size > 200000) _normCache.clear(); _normCache.set(key, v); }
  return v;
}
function normalizeDateTextRaw(input) {
  return String(input ?? '')
    .toLowerCase()
    .replace(/(\d)t(?=\d{1,2}:\d{2})/g, '$1 ')
    .replace(/\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\s*(am|pm)?/g, ' ')
    .replace(/(\d)(st|nd|rd|th)\b/g, '$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function monthFromWord(w) {
  if (w === 'sept') return 8;
  if (w.length < 3) return null;
  const i = MONTHS.findIndex(m => m.startsWith(w));
  return i >= 0 ? i : null;
}

const pad2 = n => String(n).padStart(2, '0');

// 2-digit years: 00-50 -> 2000s, 51-99 -> 1900s
function fixYear(str) {
  const n = parseInt(str, 10);
  if (isNaN(n)) return undefined;
  if (str.length <= 2) return n <= 50 ? 2000 + n : 1900 + n;
  return n;
}

// Returns {d, m, y} (m is 1-12; any part that was not given is left out), or null if unreadable.
// Results are cached by input text and must be treated as read-only.
const _partsCache = new Map();
function parseDateParts(input) {
  const key = String(input ?? '');
  let v = _partsCache.get(key);
  if (v === undefined) { v = parseDatePartsRaw(key); if (_partsCache.size > 200000) _partsCache.clear(); _partsCache.set(key, v); }
  return v;
}
function parseDatePartsRaw(input) {
  const s = normalizeDateText(input);
  if (!s) return null;
  const tokens = s.split(' ').filter(t => t && !IGNORED_DATE_WORDS.has(t));
  let month = null;
  const nums = [];
  for (const t of tokens) {
    if (/^\d+$/.test(t)) nums.push(t);
    else {
      const mi = monthFromWord(t);
      if (mi === null || month !== null) return null;
      month = mi + 1;
    }
  }
  let d, m, y;
  if (month !== null) {
    m = month;
    if (nums.length === 1) {
      if (nums[0].length >= 3 || parseInt(nums[0], 10) > 31) y = fixYear(nums[0]);
      else d = parseInt(nums[0], 10);
    } else if (nums.length === 2) {
      if (nums[0].length >= 3) { y = fixYear(nums[0]); d = parseInt(nums[1], 10); }   // 2025 Dec 21
      else { d = parseInt(nums[0], 10); y = fixYear(nums[1]); }                       // 21 Dec 2025
    } else if (nums.length > 2) return null;
  } else if (nums.length === 3) {
    if (nums[0].length >= 3) { y = fixYear(nums[0]); m = parseInt(nums[1], 10); d = parseInt(nums[2], 10); } // 2025-12-21
    else { d = parseInt(nums[0], 10); m = parseInt(nums[1], 10); y = fixYear(nums[2]); }                     // 21/12/25
  } else if (nums.length === 2) {
    if (nums[1].length >= 3) { m = parseInt(nums[0], 10); y = fixYear(nums[1]); }  // 12/2025
    else { d = parseInt(nums[0], 10); m = parseInt(nums[1], 10); }                  // 21/12
  } else if (nums.length === 1 && nums[0].length >= 3) {
    y = fixYear(nums[0]);
  } else return null;

  if (d !== undefined && (d < 1 || d > 31)) return null;
  if (m !== undefined && (m < 1 || m > 12)) return null;
  if (d !== undefined && m !== undefined) {
    const leap = y === undefined || (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0));
    if (d > [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]) return null;   // 31 February and the like are not dates
  }
  const out = {};
  if (d !== undefined) out.d = d;
  if (m !== undefined) out.m = m;
  if (y !== undefined) out.y = y;
  return out;
}

// Full dates become dd/mm/yyyy; anything else is kept as typed.
function parseDate(input) {
  const p = parseDateParts(input);
  if (p && p.d && p.m && p.y) return `${pad2(p.d)}/${pad2(p.m)}/${p.y}`;
  return String(input ?? '').trim();
}

function parseDateRangeSearch(input) {
  const text = String(input ?? '').trim();
  const separator = '(?:-|–|—|to)';
  const yearRange = text.match(new RegExp(`^(\\d{4})\\s*${separator}\\s*(\\d{4})$`, 'i'));
  if (yearRange) {
    const start = Number(yearRange[1]), end = Number(yearRange[2]);
    return start <= end ? { type: 'year', start, end } : null;
  }
  // "December 2026" or "Dec 2026": one month of one year, used by the dashboard's This month box.
  const monthYear = text.match(/^([a-z]{3,9})\s+(\d{4})$/i);
  if (monthYear) {
    const month = monthFromWord(monthYear[1].toLowerCase());
    if (month !== null) return { type: 'monthYear', start: month + 1, end: month + 1, year: Number(monthYear[2]) };
  }
  const monthRange = text.match(new RegExp(`^([a-z]{3,9})\\s*${separator}\\s*([a-z]{3,9})$`, 'i'));
  if (monthRange) {
    const startIndex = monthFromWord(monthRange[1].toLowerCase());
    const endIndex = monthFromWord(monthRange[2].toLowerCase());
    const start = startIndex === null ? null : startIndex + 1;
    const end = endIndex === null ? null : endIndex + 1;
    if (start !== null && end !== null) return { type: 'month', start, end };
  }
  return null;
}

function dateMatches(recordDate, searchInput) {
  if (!searchInput) return true;
  if (!recordDate) return false;

  const range = parseDateRangeSearch(searchInput);
  if (range) {
    const record = parseDateParts(recordDate);
    if (!record) return false;
    if (range.type === 'year') return record.y !== undefined && record.y >= range.start && record.y <= range.end;
    if (range.type === 'monthYear') return record.y === range.year && record.m === range.start;
    if (record.m === undefined) return false;
    return range.start <= range.end
      ? record.m >= range.start && record.m <= range.end
      : record.m >= range.start || record.m <= range.end;
  }

  const normRecord = normalizeDateText(recordDate);
  const normSearch = normalizeDateText(searchInput);
  if (normSearch && normRecord.includes(normSearch)) return true;

  const sp = parseDateParts(searchInput);
  const rp = parseDateParts(recordDate);
  if (!sp || !rp) return false;
  return ['d', 'm', 'y'].every(k => sp[k] === undefined || sp[k] === rp[k]);
}

// Small helpers for remembering settings (sort order, locked fields) in the browser
function loadJSON(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
function saveJSON(key, val) {
  try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
  if (auth && SYNCED_SETTINGS.some(name => key === NS + name)) queueSettingsPush();
}

// ----- account settings sync -------------------------------------------------------------
// These live on the account (GET/PUT /api/settings). The per-account browser copy is only a
// cache so the page paints at once and keeps working offline; changes are pushed to the
// server and another device picks them up on its next load. Sites and themes have their own
// account stores; padlocks are never saved.
const SYNCED_SETTINGS = ['prefs', 'methods', 'references', 'presets', 'sort', 'siteSort', 'analysisGroup',
  'dashGroup', 'dashMetric', 'dashSpeciesMetric', 'mapMode', 'exactNames', 'exportFormat'];
let settingsPushTimer = null, settingsAdopting = false, settingsPushing = false, settingsVersion = 0;

function localSettings() {
  const out = {};
  SYNCED_SETTINGS.forEach(name => {
    const raw = localStorage.getItem(NS + name);
    if (raw === null) return;
    try { out[name] = JSON.parse(raw); } catch {}
  });
  return out;
}
function sortedSettings(value) {
  if (Array.isArray(value)) return '[' + value.map(sortedSettings).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + sortedSettings(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
// Short fingerprint so the "already adopted" guard in sessionStorage holds no settings values.
function settingsFingerprint(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
function scheduleSettingsPush(delay) {
  clearTimeout(settingsPushTimer);
  settingsPushTimer = setTimeout(pushSettings, delay);
}
function queueSettingsPush() {
  if (!auth || settingsAdopting) return;
  settingsVersion++;   // identifies this edit, so a slow save can't clear a newer one's mark
  try { localStorage.setItem(NS + 'settingsPending', '1'); } catch {}
  scheduleSettingsPush(500);
}
// Returns 'saved' once the pending edit is on the server, 'failed' when this attempt did not
// reach it, or 'busy' when a newer edit is still waiting behind this one.
async function pushSettings() {
  clearTimeout(settingsPushTimer); settingsPushTimer = null;
  if (!auth || settingsAdopting) return 'saved';
  // Never let two saves overlap: the older request could reach the server last and undo a newer edit.
  if (settingsPushing) { scheduleSettingsPush(100); return 'busy'; }
  settingsPushing = true;
  const version = settingsVersion;
  try {
    const res = await authFetch('/api/settings', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: localSettings() })
    });
    if (!res.ok) throw new Error('save failed');
    if (version === settingsVersion) { try { localStorage.removeItem(NS + 'settingsPending'); } catch {} }
    return localStorage.getItem(NS + 'settingsPending') ? 'busy' : 'saved';
  } catch (err) {
    // Keep the pending mark and try again shortly; local changes are still safe in the browser.
    if (version === settingsVersion) scheduleSettingsPush(15000);
    return 'failed';
  } finally {
    settingsPushing = false;
    if (version !== settingsVersion && localStorage.getItem(NS + 'settingsPending')) scheduleSettingsPush(100);
  }
}
// Sign-out is the one moment a pending settings save must not be dropped in silence. Give it up
// to eight seconds, then report whether the edit made it to the account.
async function flushSettingsBeforeSignOut() {
  const end = Date.now() + 8000;
  while (localStorage.getItem(NS + 'settingsPending') && Date.now() < end) {
    const result = await pushSettings();
    if (result === 'saved') return true;
    if (result === 'failed') return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return !localStorage.getItem(NS + 'settingsPending');
}
window.addEventListener('online', () => { if (auth && localStorage.getItem(NS + 'settingsPending')) pushSettings(); });

// On sign-in: the account is the source of truth. First time (server empty) uploads what this
// browser already had; otherwise adopts the account's settings and reloads once so every part
// of the page starts from them. If a save is still pending, local changes win and are pushed.
async function syncSettingsFromAccount() {
  if (!auth) return;
  if (localStorage.getItem(NS + 'settingsPending')) { pushSettings(); return; }
  let data;
  try {
    const res = await authFetch('/api/settings');
    if (!res.ok) return;
    data = await res.json();
  } catch { return; }
  const remote = data && data.settings;
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return;
  if (!Object.keys(remote).length) {
    if (Object.keys(localSettings()).length) queueSettingsPush();
    return;
  }
  if (sortedSettings(remote) === sortedSettings(localSettings())) return;
  // If we already adopted this exact server copy and something still differs, don't reload in a loop.
  const remoteKey = sortedSettings(remote), mark = settingsFingerprint(remoteKey);
  if (sessionStorage.getItem('mothmate.settingsAdopted') === mark) return;
  settingsAdopting = true;
  try {
    SYNCED_SETTINGS.forEach(name => {
      if (Object.prototype.hasOwnProperty.call(remote, name)) localStorage.setItem(NS + name, JSON.stringify(remote[name]));
      else localStorage.removeItem(NS + name);
    });
    sessionStorage.setItem('mothmate.settingsAdopted', mark);
  } catch { settingsAdopting = false; return; }
  location.reload();
}

// ========== SAVE & LOAD FROM SERVER ==========
// NOTE: records are ADDED through /api/records/batch. (The old /api/save endpoint wipes the whole
// table before inserting, so it must not be used for adding records.)
async function saveRecords(records) {
  const res = await authFetch('/api/records/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ records })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) throw new Error(data.error || ('Server error: ' + res.status));
  return data;
}

async function createRecordWithSite(record, siteId, newSite) {
  const recordUuid = record.record_uuid || newUuid();
  const res = await authFetch('/api/records/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ record: { ...record, record_uuid: recordUuid }, siteId, newSite, requestId: recordUuid })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false || !data.record) {
    throw new Error(data.error || ('Server error: ' + res.status));
  }
  return { ...data.record, record_uuid: recordUuid };
}

async function loadAllRecords() {
  const res = await authFetch('/api/load');
  if (!res.ok) throw new Error('Load failed');
  allRecords = await res.json();
  recordsLoaded = true;
  // forget selections for records that no longer exist
  const liveIds = new Set(allRecords.map(r => String(r.id)));
  [...selectedRecords].forEach(id => { if (!liveIds.has(id)) selectedRecords.delete(id); });
  buildSuggestions();
  buildSearchNameOptions();
  if (typeof renderSiteOptions === 'function') renderSiteOptions();
  if (typeof renderSiteList === 'function') renderSiteList();
  if (typeof renderMethodOptions === 'function') renderMethodOptions();
  if (typeof renderReferenceOptions === 'function') renderReferenceOptions();
  renderMultiFilterOptions();
  updateDashboard();
  renderAllRecords();
  if (document.getElementById('pageSpecies').classList.contains('active')) renderSpeciesPage();
}

// After a save or delete: the dashboard totals are cheap to refresh, but the full record
// list is only reloaded if the All Records view has already been opened.
async function refreshAfterWrite() {
  if (recordsLoaded) await loadAllRecords();
  await updateDashboard();
}

// Fetches the records without redrawing the dashboard and table (used just before an import, which only needs the list).
async function fetchRecordsQuiet() {
  const res = await authFetch('/api/load');
  if (!res.ok) throw new Error('Load failed');
  allRecords = await res.json();
}

async function deleteRecord(id) {
  const res = await authFetch('/api/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id })
  });
  if (!res.ok) throw new Error('Delete failed');
  return await res.json();
}

async function updateRecord(id, record, expectedVersion) {
  const payload = { ...record };
  if (Number.isInteger(expectedVersion)) payload.expectedVersion = expectedVersion;
  const res = await authFetch('/api/records/' + encodeURIComponent(id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) {
    const err = new Error(data.error || 'This record changed elsewhere. Reload it and try again.');
    err.conflict = true;
    throw err;
  }
  if (!res.ok || data.success === false) throw new Error(data.error || ('Server error: ' + res.status));
  return data;
}

async function updateRecords(ids, changes) {
  let updated = 0;
  for (let i = 0; i < ids.length; i += 100) {
    let response, data;
    try {
      response = await authFetch('/api/records/bulk-update', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ids.slice(i, i + 100), changes })
      });
      data = await response.json().catch(() => ({}));
    } catch (err) {
      err.updated = updated;
      throw err;
    }
    if (!response.ok || data.success === false) {
      const err = new Error(data.error || ('Server error: ' + response.status));
      err.updated = updated;
      throw err;
    }
    updated += Number.isFinite(data.updated) ? data.updated : ids.slice(i, i + 100).length;
  }
  return updated;
}

async function deleteRecords(ids) {
  const list = [...ids];
  const chunk = 100;
  for (let i = 0; i < list.length; i += chunk) {
    const res = await authFetch('/api/records/delete-many', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: list.slice(i, i + chunk) })
    });
    if (!res.ok) throw new Error('Delete failed');
  }
}

async function restoreRecordUuid(recordUuid) {
  const res = await authFetch('/api/records/' + encodeURIComponent(recordUuid) + '/restore', { method: 'POST' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not restore the record.');
  return data;
}

async function restoreRecordUuids(recordUuids) {
  let restored = 0;
  for (let i = 0; i < recordUuids.length; i += 1000) {
    const res = await authFetch('/api/records/restore-many', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordUuids: recordUuids.slice(i, i + 1000) })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not restore the records.');
    restored += Number(data.restored) || 0;
  }
  if (restored !== recordUuids.length) throw new Error('Some records could not be restored because their recovery period expired.');
  return restored;
}

let deletedRecordsOffset = 0;
async function loadDeletedRecords(reset) {
  const list = document.getElementById('deletedRecordsList');
  const status = document.getElementById('deletedRecordsModalStatus');
  const more = document.getElementById('deletedRecordsMore');
  if (reset) {
    deletedRecordsOffset = 0;
    list.innerHTML = '';
  }
  status.className = 'status';
  status.textContent = 'Loading...';
  more.disabled = true;
  try {
    const res = await authFetch('/api/records/deleted?offset=' + deletedRecordsOffset);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not load recently deleted records.');
    const records = Array.isArray(data.records) ? data.records : [];
    list.insertAdjacentHTML('beforeend', records.map(record => {
      const title = [record.date, record.taxon || record.common || 'Unnamed record', record.location]
        .filter(value => String(value || '').trim()).map(escapeHtml).join(' — ');
      const deleted = new Date(record.deleted_at);
      const deletedText = Number.isFinite(deleted.getTime()) ? deleted.toLocaleString('en-GB') : 'Recently';
      return `<div class="deleted-record-item" data-record-uuid="${escapeHtml(record.record_uuid)}">
        <div><p><strong>${title}</strong></p><p class="subtle">Deleted ${escapeHtml(deletedText)}</p></div>
        <button type="button" class="btn-secondary restore-deleted-record">Restore</button>
      </div>`;
    }).join(''));
    deletedRecordsOffset += records.length;
    more.hidden = !data.hasMore;
    more.disabled = false;
    if (!list.children.length) {
      status.textContent = 'There are no records in the recovery bin.';
      status.className = 'status';
    } else {
      status.textContent = '';
    }
  } catch (err) {
    status.className = 'status error';
    status.textContent = err.message;
    more.hidden = true;
    more.disabled = false;
  }
}

// ========== DASHBOARD ==========
let dashYear = null;
let dashSite = '';   // '' = all sites, otherwise the (lower-case) name of one site
const savedDashMetric = loadJSON(NS + 'dashMetric', 'records');
let dashMetric = ['records', 'moths', 'species'].includes(savedDashMetric) ? savedDashMetric : 'records';
const savedSpeciesMetric = loadJSON(NS + 'dashSpeciesMetric', 'moths');
let speciesMetric = savedSpeciesMetric === 'records' ? 'records' : 'moths';
function monthLabelLong(i) { return MONTHS[i].charAt(0).toUpperCase() + MONTHS[i].slice(1); }
let dashSet = allRecords;
// ---- dashboard map: two views, both counted in the database -------------------
// "Species richness" shades a site by how many different species were recorded there. "First
// records" pins one species where it was first recorded. The server sends counts only, never a
// record list, and always for the signed-in account.
const savedMapMode = loadJSON(NS + 'mapMode', 'richness');
let mapMode = savedMapMode === 'first' ? 'first' : 'richness';
let siteMapController = null, siteMapModulePromise = null;
let siteMapBusy = false, siteMapToken = 0;
const mapCache = new Map();          // filter+mode -> payload, so changing view does not re-ask

function mapRequestKey() {
  return [document.getElementById('dashGroup').value, dashYear === null ? '' : dashYear, dashSite, mapMode].join('|');
}
function mapPoint(row) {
  const gridRef = String(row.grid_reference || '').replace(/\s+/g, '').toUpperCase();
  const hasCoordinates = row.latitude !== null && row.latitude !== undefined && row.latitude !== '' &&
    row.longitude !== null && row.longitude !== undefined && row.longitude !== '';
  const coords = hasCoordinates && Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude))
    ? { lat: Number(row.latitude), lng: Number(row.longitude) }
    : gridRefToLatLon(gridRef);
  return coords ? { coords, gridRef } : null;
}

// Bands for the colour ramp, cut at the 20th, 40th, 60th and 80th percentile of the sites shown.
// Boundaries always rise, and there is always at least one band, because a small account can
// easily have every site on the same species count.
function richnessBands(values) {
  const sorted = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  const cuts = [];
  if (sorted.length) {
    for (const p of [0.2, 0.4, 0.6, 0.8]) {
      const n = Math.max(1, Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]));
      if (!cuts.length || n > cuts[cuts.length - 1]) cuts.push(n);
    }
  }
  const edges = [1, ...cuts.filter(n => n > 1)];
  return edges.map((from, i) => ({ from, to: i + 1 < edges.length ? edges[i + 1] - 1 : null }));
}
const RICHNESS_COLOURS = ['#dff3e5', '#a8e0bd', '#63c391', '#2f9463', '#0c552d'];
function bandLabel(band) {
  if (band.to === null) return band.from === 1 ? '1 or more species' : `${band.from}+ species`;
  return band.from === band.to ? `${band.from} species` : `${band.from}–${band.to} species`;
}

async function fetchMapRichness() {
  const params = new URLSearchParams();
  const group = document.getElementById('dashGroup').value;
  if (group) params.set('group', group);
  if (dashYear !== 'all' && dashYear !== null) params.set('year', String(dashYear));
  if (dashSite) params.set('site', dashSite);
  const response = await authFetch('/api/dashboard/sites?' + params.toString());
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load the site summary.');
  const sites = [];
  for (const site of data.sites || []) {
    const point = mapPoint(site);
    if (!point) continue;
    sites.push({
      name: String(site.site_name || '').trim() || 'Unnamed site',
      raw: String(site.site_name || '').trim(),
      gridRef: point.gridRef,
      point: point.coords,
      recordCount: Number(site.record_count) || 0,
      speciesCount: Number(site.species_count) || 0
    });
  }
  return { sites };
}

async function fetchMapFirstRecords() {
  const params = new URLSearchParams();
  const group = document.getElementById('dashGroup').value;
  if (group) params.set('group', group);
  if (dashYear !== 'all' && dashYear !== null) params.set('year', String(dashYear));
  if (dashSite) params.set('site', dashSite);
  const response = await authFetch('/api/dashboard/first-records?' + params.toString());
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not load the first records.');
  const records = [];
  for (const row of data.records || []) {
    const point = mapPoint(row);
    if (!point) continue;
    records.push({
      taxon: String(row.taxon || '').trim(),
      common: String(row.common || '').trim(),
      firstDate: row.first_date || '',
      name: String(row.site_name || '').trim() || 'Unnamed site',
      gridRef: point.gridRef,
      point: point.coords
    });
  }
  return { records };
}

function featureCollectionFor(payload) {
  if (mapMode === 'first') {
    return {
      type: 'FeatureCollection',
      features: payload.records.map(row => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [row.point.lng, row.point.lat] },
        properties: { taxon: row.taxon, common: row.common, firstDate: row.firstDate, siteName: row.name, gridRef: row.gridRef }
      }))
    };
  }
  return {
    type: 'FeatureCollection',
    features: payload.sites.map(site => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [site.point.lng, site.point.lat] },
      properties: { siteName: `${site.name} (${site.gridRef})`, rawSite: site.raw, recordCount: site.recordCount, speciesCount: site.speciesCount }
    }))
  };
}

function formatMapDate(value) {
  if (!value) return 'a date not recorded';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function mapLegend(bands) {
  const legend = document.getElementById('mapLegend');
  if (!legend) return;
  if (mapMode === 'first') {
    legend.innerHTML = `<span class="item"><span class="swatch" style="background:#0c552d"></span>one pin per species, where it was first recorded</span>` +
      `<span class="item">Numbered circles group nearby species; choose one to zoom in.</span>`;
    return;
  }
  legend.innerHTML = bands.map((band, i) =>
    `<span class="item"><span class="swatch" style="background:${RICHNESS_COLOURS[Math.min(i, RICHNESS_COLOURS.length - 1)]}"></span>${escapeHtml(bandLabel(band))}</span>`
  ).join('');
}

let mapSummaryPayload = null, mapSummaryExpanded = false;
function mapSummary(payload, keepExpanded = false) {
  const list = document.getElementById('siteMapSummary');
  if (!list) return;
  if (payload) mapSummaryPayload = payload;
  if (!keepExpanded) mapSummaryExpanded = false;
  if (!mapSummaryPayload) return;
  const data = mapSummaryPayload;
  const openButton = (name, label) =>
    `<button type="button" data-site="${escapeHtml(name)}" class="map-open">${escapeHtml(label)}</button>`;
  const first = mapMode === 'first';
  const rows = first
    ? data.records.slice().sort((a, b) => String(b.firstDate).localeCompare(String(a.firstDate))).map(row =>
      `<li>${escapeHtml(row.taxon)}${row.common ? ` (${escapeHtml(row.common)})` : ''} in ${escapeHtml(formatMapDate(row.firstDate))} at ${openButton(row.name, row.name)}</li>`)
    : data.sites.slice().sort((a, b) => b.speciesCount - a.speciesCount || b.recordCount - a.recordCount).map(site =>
      `<li>${openButton(site.raw || site.name, site.name)} (${escapeHtml(site.gridRef)}): ${site.speciesCount.toLocaleString()} species, ${site.recordCount.toLocaleString()} record${site.recordCount === 1 ? '' : 's'}</li>`);
  const noun = first ? 'first record' : 'site';
  const shown = mapSummaryExpanded ? rows : rows.slice(0, 12);
  list.setAttribute('aria-label', first ? 'First records shown on the map, as text' : 'Sites shown on the map, as text');
  list.innerHTML = !rows.length ? '' :
    `<li><strong>${first ? 'Latest first records' : 'Sites with the most species'}</strong></li>` + shown.join('') +
    (rows.length > 12
      ? `<li>${mapSummaryExpanded ? '' : `${(rows.length - 12).toLocaleString()} more ${noun}s are on the map. `}` +
        `<button type="button" class="map-open map-show-all">${mapSummaryExpanded ? 'Show fewer' : `Show all ${rows.length.toLocaleString()} ${noun}s`}</button></li>`
      : '');
}

async function paintSiteMap() {
  const status = document.getElementById('siteMapStatus');
  if (!siteMapController) return;
  const token = ++siteMapToken;
  const key = mapRequestKey();
  try {
    status.textContent = mapMode === 'first' ? 'Finding where each species was first recorded…' : 'Counting species at each site…';
    let payload = mapCache.get(key);
    if (!payload) {
      payload = mapMode === 'first' ? await fetchMapFirstRecords() : await fetchMapRichness();
      mapCache.set(key, payload);
    }
    if (token !== siteMapToken) return;
    const collection = featureCollectionFor(payload);
    const bands = mapMode === 'first' ? [] : richnessBands(payload.sites.map(site => site.speciesCount));
    siteMapController.render(collection, { mode: mapMode, bands });
    mapLegend(bands);
    mapSummary(payload);
    if (!collection.features.length) {
      status.textContent = 'No records with a grid reference or saved coordinates match these filters yet.';
      return;
    }
    status.textContent = mapMode === 'first'
      ? `${collection.features.length.toLocaleString()} species shown at the place each was first recorded${dashSite ? ' at this site' : ''}.`
      : `${payload.sites.length.toLocaleString()} site${payload.sites.length === 1 ? '' : 's'}, shaded by how many different species each has.`;
  } catch (error) {
    if (token !== siteMapToken) return;
    status.textContent = 'Could not load the map: ' + error.message;
  }
}

async function ensureSiteMap() {
  // If the records themselves could not be loaded, the page is already offering Try again.
  // The map stays quiet rather than adding a second failure to the same screen.
  if (document.getElementById('retryLoad')) return;
  if (siteMapController) { paintSiteMap(); return; }
  if (siteMapBusy) return;
  siteMapBusy = true;
  const container = document.getElementById('siteMap');
  const status = document.getElementById('siteMapStatus');
  try {
    status.textContent = 'Loading the map…';
    if (!siteMapModulePromise) siteMapModulePromise = import('/map.js');
    const { createDashboardMap } = await siteMapModulePromise;
    siteMapController = await createDashboardMap(container, {
      onOpenSite: name => openRecordsWith({ site: name })
    });
    siteMapBusy = false;
    await paintSiteMap();
  } catch (error) {
    siteMapBusy = false;
    console.error('Dashboard map failed to load:', error);
    if (siteMapController) siteMapController.destroy();
    siteMapController = null;
    siteMapModulePromise = null;
    status.textContent = 'The map could not load. The list below still works. Check your connection and reload the page to try again.';
    try {
      mapSummary(mapMode === 'first' ? await fetchMapFirstRecords() : await fetchMapRichness());
    } catch (listError) { /* the status line already explains what happened */ }
  }
}

// Nothing here runs until the dashboard figures are on screen, and never while another page is
// showing, so the map cannot delay the first paint.
function scheduleSiteMap() {
  const page = document.getElementById('pageDashboard');
  if (!page || !page.classList.contains('active')) return;
  if (siteMapController) { paintSiteMap(); return; }
  const start = () => ensureSiteMap();
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(start, { timeout: 1500 });
  else setTimeout(start, 400);
}

function setMapMode(next) {
  mapMode = next === 'first' ? 'first' : 'richness';
  saveJSON(NS + 'mapMode', mapMode);
  for (const [id, mode] of [['mapModeRichness', 'richness'], ['mapModeFirst', 'first']]) {
    const button = document.getElementById(id);
    const on = mode === mapMode;
    button.classList.toggle('active', on);
    button.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  paintSiteMap();
}
document.getElementById('mapModeRichness').onclick = () => setMapMode('richness');
document.getElementById('mapModeFirst').onclick = () => setMapMode('first');

let dashReq = 0;   // ignore a slower, older totals response that arrives after a newer one
async function updateDashboard() {
  const seq = ++dashReq;
  const dg = document.getElementById('dashGroup').value;
  const params = new URLSearchParams();
  if (dg) params.set('group', dg);
  if (dashYear !== null) params.set('year', String(dashYear));
  if (dashSite) params.set('site', dashSite);
  params.set('metric', dashMetric);
  params.set('speciesMetric', speciesMetric);
  try {
    const res = await authFetch('/api/dashboard?' + params.toString());
    if (!res.ok) return;
    const data = await res.json();
    if (seq !== dashReq) return;
    dashData = data;
    paintDashboard();
  } catch (err) {
    console.error('Dashboard totals failed:', err);
  }
}

function paintDashboard() {
  const d = dashData;
  if (!d) return;
  const row = document.getElementById('statRow');
  if (row) row.setAttribute('aria-busy', 'false');
  document.getElementById('totalRecords').textContent = Number(d.total || 0).toLocaleString();
  document.getElementById('totalSpecies').textContent = Number(d.species || 0).toLocaleString();
  document.getElementById('totalSites').textContent = Number(d.sites || 0).toLocaleString();
  document.getElementById('thisMonth').textContent = Number(d.thisMonth || 0).toLocaleString();

  const now = new Date();
  const currentYear = now.getFullYear();

  // site picker: All sites, or one site. Values are lower-case so they match the query.
  const names = (d.siteNames || []).filter(Boolean);
  if (dashSite && !names.some(n => String(n).toLowerCase() === dashSite)) dashSite = '';
  const siteSel = document.getElementById('dashSite');
  siteSel.innerHTML = `<option value="">All sites</option>` +
    names.slice().sort((a, b) => String(a).localeCompare(String(b), 'en-GB', { sensitivity: 'base' }))
      .map(n => {
        const k = String(n).toLowerCase();
        return `<option value="${escapeHtml(k)}"${k === dashSite ? ' selected' : ''}>${escapeHtml(n)}</option>`;
      }).join('');

  // year picker: every year in the account, whatever year is selected now
  const list = (d.years || []).map(Number).sort((a, b) => b - a);
  if (!list.length) list.push(currentYear);
  const yearBefore = dashYear;
  if (dashYear === null || (dashYear !== 'all' && !list.includes(dashYear))) dashYear = list.includes(currentYear) ? currentYear : list[0];
  const sel = document.getElementById('dashYear');
  sel.innerHTML = `<option value="all"${dashYear === 'all' ? ' selected' : ''}>All Time</option>` +
    list.map(y => `<option value="${y}"${y === dashYear ? ' selected' : ''}>${y}</option>`).join('');

  renderMonthChart();
  renderRecent();
  renderTopSpecies();
  renderTopSites();
  scheduleSiteMap();
  // These figures were counted for the old year, so ask again for the year now shown.
  if (dashYear !== yearBefore) updateDashboard();
}


// A text list stands in for the map for screen readers, and its buttons open those records.
document.getElementById('siteMapSummary').addEventListener('click', event => {
  const button = event.target.closest('button.map-open');
  if (!button) return;
  if (button.classList.contains('map-show-all')) {
    mapSummaryExpanded = !mapSummaryExpanded;
    mapSummary(null, true);
    const toggle = document.querySelector('#siteMapSummary .map-show-all');
    if (toggle) toggle.focus();
    return;
  }
  openRecordsWith({ site: button.dataset.site });
});

const siteMatches = r => !dashSite || String(r.location || '').trim().toLowerCase() === dashSite;
const siteLabel = () => dashSite ? ' at ' + (document.getElementById('dashSite').selectedOptions[0]?.textContent || '') : '';
function dashQuantityLabels() {
  const group = document.getElementById('dashGroup').value;
  return group === 'Moths' ? { label: 'Moths', unit: 'moth' }
    : group === 'Plants' ? { label: 'Plants', unit: 'plant' }
    : group === 'Other wildlife' ? { label: 'Individuals', unit: 'individual' }
    : { label: 'Total quantity', unit: null };
}
function renderMonthChart() {
  const { label: quantityLabel, unit: quantityUnit } = dashQuantityLabels();
  const counts = new Array(12).fill(0);
  if (dashData) {
    (dashData.months || []).forEach((n, i) => { if (i < 12) counts[i] = Number(n) || 0; });
  } else {
    const speciesByMonth = dashMetric === 'species' ? Array.from({ length: 12 }, () => new Set()) : null;
    dashSet.forEach(r => {
      const p = parseDateParts(r.date);
      if (!p || !p.m || (dashYear !== 'all' && p.y !== dashYear) || !siteMatches(r)) return;
      if (speciesByMonth) {
        const species = normName(r.taxon || r.common);
        if (species) speciesByMonth[p.m - 1].add(species);
      } else {
        counts[p.m - 1] += dashMetric === 'moths' ? qtyOf(r) : 1;
      }
    });
    if (speciesByMonth) speciesByMonth.forEach((species, i) => { counts[i] = species.size; });
  }
  const max = Math.max(...counts, 1);
  const now = new Date();
  document.getElementById('monthTitle').textContent = dashMetric === 'species'
    ? 'Species by month'
    : dashMetric === 'moths' ? `${quantityLabel} by month` : 'Records by month';
  document.querySelector('#dashMetric option[value="moths"]').textContent = quantityLabel;
  document.querySelector('#dashMetric option[value="species"]').textContent = 'Species';
  document.getElementById('dashMetric').value = dashMetric;
  const short = n => n >= 10000 ? (Math.round(n / 100) / 10) + 'k' : String(n);   // 12345 shows as 12.3k so it fits above its bar
  document.getElementById('monthChart').innerHTML = counts.map((n, i) => {
    const isNow = dashYear !== 'all' && dashYear === now.getFullYear() && i === now.getMonth();
    const h = n ? Math.max(4, Math.round(n / max * 100)) : 0;
    const unit = dashMetric === 'species'
      ? `species${n === 1 ? '' : 's'}`
      : dashMetric === 'moths'
      ? quantityUnit ? `${quantityUnit}${n === 1 ? '' : 's'}` : 'total quantity'
      : `record${n === 1 ? '' : 's'}`;
    const value = dashMetric === 'moths' && !quantityUnit ? `total quantity: ${n.toLocaleString()}` : `${n.toLocaleString()} ${unit}`;
    const title = `${monthLabelLong(i)} ${dashYear === 'all' ? '(all years)' : dashYear}${siteLabel()}: ${value}`;
    return `<div class="mc-col${isNow ? ' now' : ''}" title="${escapeHtml(title)}"><span class="mc-val">${n ? short(n) : ''}</span>` +
      `<div class="mc-bar${n ? '' : ' empty'}" style="height:${n ? h * 0.78 : 0}%"></div><span class="mc-lab">${monthLabelLong(i).charAt(0)}</span></div>`;
  }).join('');
}

function renderRecent() {
  const ul = document.getElementById('recentList');
  if (dashData) {
    const rows = dashData.recent || [];
    ul.innerHTML = rows.length ? rows.map(r =>
      `<li><span class="dot"></span><span class="nm">${escapeHtml(r.common || r.taxon)}</span>` +
      `<span class="qty">&times;${qtyOf(r)}</span><span class="dt">${escapeHtml(exportDate(r.date))}</span></li>`).join('')
      : '<li class="dash-empty" style="display:block">Add your first record and your latest sightings will show up here.</li>';
    return;
  }
  if (!dashSet.length) { ul.innerHTML = '<li class="dash-empty" style="display:block">Add your first record and your latest sightings will show up here.</li>'; return; }
  const latest = dashSet
    .map(r => ({ r, k: sortValue(r, 'date', 'date') }))
    .sort((a, b) => cmpValues(a.k, b.k, 'date', -1))
    .slice(0, 6).map(x => x.r);
  ul.innerHTML = latest.map(r =>
    `<li><span class="dot"></span><span class="nm">${escapeHtml(r.common || r.taxon)}</span>` +
    `<span class="qty">&times;${qtyOf(r)}</span><span class="dt">${escapeHtml(exportDate(r.date))}</span></li>`).join('');
}

function renderTopSpecies() {
  const { label: quantityLabel, unit: quantityUnit } = dashQuantityLabels();
  const metricLabel = speciesMetric === 'records' ? 'Records' : quantityLabel;
  const period = dashYear === 'all' ? ' (all time)' : ` (${dashYear})`;
  document.getElementById('topTitle').textContent = `${metricLabel} by species${period}${siteLabel()}`;
  document.querySelector('#speciesMetric option[value="moths"]').textContent = quantityLabel;
  document.getElementById('speciesMetric').value = speciesMetric;
  if (dashData) {
    const rows = dashData.top || [];
    const ul = document.getElementById('topList');
    // No unit for the all-groups view: "total quantity" is not a noun you can add an s to.
    const unit = speciesMetric === 'records' ? 'record' : quantityUnit;
    const amount = n => unit ? `${Number(n).toLocaleString()} ${unit}${n === 1 ? '' : 's'}` : `${Number(n).toLocaleString()} in total`;
    ul.innerHTML = rows.length ? rows.map(t =>
      `<li><div class="row"><span class="nm">${escapeHtml(t.name)}</span><span class="n">${amount(t.n)}</span></div>` +
      `<div class="bar"><i style="width:${Math.round(t.n / rows[0].n * 100)}%"></i></div></li>`).join('')
      : `<li class="dash-empty">${dashYear === 'all' ? 'No records yet.' : `No records for ${dashYear} yet.`}</li>`;
    return;
  }
  const totals = new Map();
  dashSet.forEach(r => {
    const p = parseDateParts(r.date);
    if (dashYear !== 'all' && (!p || p.y !== dashYear)) return;
    if (!siteMatches(r)) return;
    const key = r.taxon || r.common;
    if (!key) return;
    const t = totals.get(key) || { name: r.common || r.taxon, n: 0 };
    t.n += speciesMetric === 'records' ? 1 : qtyOf(r);
    totals.set(key, t);
  });
  const top = [...totals.values()].filter(t => t.n > 0).sort((a, b) => b.n - a.n).slice(0, 5);
  const ul = document.getElementById('topList');
  if (!top.length) { ul.innerHTML = `<li class="dash-empty">${dashYear === 'all' ? 'No records yet.' : `No records for ${dashYear} yet.`}</li>`; return; }
  ul.innerHTML = top.map(t =>
    `<li><div class="row"><span class="nm">${escapeHtml(t.name)}</span><span class="n">${t.n} ${speciesMetric === 'records' ? `record${t.n === 1 ? '' : 's'}` : quantityUnit ? `${quantityUnit}${t.n === 1 ? '' : 's'}` : 'in total'}</span></div>` +
    `<div class="bar"><i style="width:${Math.round(t.n / top[0].n * 100)}%"></i></div></li>`).join('');
}
document.getElementById('dashYear').onchange = (e) => {
  dashYear = e.target.value === 'all' ? 'all' : parseInt(e.target.value, 10);
  updateDashboard();
};
document.getElementById('dashMetric').onchange = (e) => {
  dashMetric = ['records', 'moths', 'species'].includes(e.target.value) ? e.target.value : 'records';
  saveJSON(NS + 'dashMetric', dashMetric);
  updateDashboard();
};
document.getElementById('speciesMetric').onchange = (e) => {
  speciesMetric = e.target.value === 'records' ? 'records' : 'moths';
  saveJSON(NS + 'dashSpeciesMetric', speciesMetric);
  updateDashboard();
};
document.getElementById('dashSite').onchange = (e) => { dashSite = e.target.value; updateDashboard(); };
document.getElementById('dashAdd').onclick = () => document.getElementById('btnAdd').click();

// ========== DASHBOARD: SPECIES LIST, SITE RANKING, QUICK FILTERS ==========
// ===== Species list page =====
// Built from the record list the page already holds. It opens showing every species at every
// site and date; the dropdowns and the search box only narrow what is already loaded.
let speciesSite = '', speciesYear = '', speciesMonth = '', speciesQuery = '', speciesShown = 50;
let speciesFilterKey = '';
function dateKeyToText(key) {
  if (!key) return '';
  const y = Math.floor(key / 10000), m = Math.floor(key / 100) % 100, d = key % 100;
  if (!y) return '';
  return m ? `${d || 1} ${monthLabelLong(m - 1).slice(0, 3)} ${y}` : String(y);
}
function speciesScope() {
  const year = speciesYear ? Number(speciesYear) : null;
  const month = speciesMonth ? Number(speciesMonth) : null;
  return allRecords.filter(r => {
    if (speciesSite && String(r.location || '').trim().toLowerCase() !== speciesSite) return false;
    if (year || month) {
      const p = parseDateParts(r.date);
      if (!p) return false;
      if (year && p.y !== year) return false;
      if (month && p.m !== month) return false;
    }
    return true;
  });
}
function fillSpeciesFilters() {
  const siteSel = document.getElementById('speciesSite');
  const yearSel = document.getElementById('speciesYear');
  const monthSel = document.getElementById('speciesMonth');
  const siteNames = new Map();   // lower-case key -> spelling as first written
  const years = new Set();
  allRecords.forEach(r => {
    const n = String(r.location || '').trim();
    if (n && !siteNames.has(n.toLowerCase())) siteNames.set(n.toLowerCase(), n);
    const p = parseDateParts(r.date);
    if (p && p.y) years.add(p.y);
  });
  const sites = [...siteNames.entries()].sort((x, y) => x[1].localeCompare(y[1], 'en-GB', { sensitivity: 'base' }));
  const yearList = [...years].sort((x, y) => y - x);
  const key = sites.map(e => e[0]).join('\u0001') + '\u0002' + yearList.join(',');
  if (key !== speciesFilterKey) {
    speciesFilterKey = key;
    if (speciesSite && !siteNames.has(speciesSite)) speciesSite = '';
    if (speciesYear && !years.has(Number(speciesYear))) speciesYear = '';
    siteSel.innerHTML = '<option value="">All sites</option>' +
      sites.map(([k, n]) => `<option value="${escapeHtml(k)}">${escapeHtml(n)}</option>`).join('');
    yearSel.innerHTML = '<option value="">All years</option>' +
      yearList.map(y => `<option value="${y}">${y}</option>`).join('');
    if (!monthSel.options.length) monthSel.innerHTML = '<option value="">All months</option>' +
      Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${monthLabelLong(i)}</option>`).join('');
  }
  siteSel.value = speciesSite;
  yearSel.value = speciesYear;
  monthSel.value = speciesMonth;
}
function renderSpeciesPage() {
  const list = document.getElementById('speciesList');
  const note = document.getElementById('speciesCardNote');
  const more = document.getElementById('speciesMore');
  if (!recordsLoaded) {
    note.textContent = 'Loading your records…';
    list.innerHTML = Array.from({ length: 6 }, () => '<li class="skel-row" aria-hidden="true"><div class="skel-line"></div></li>').join('');
    more.hidden = true;
    if (loadRecordsIfNeeded) loadRecordsIfNeeded().catch(() => {});
    return;
  }
  fillSpeciesFilters();
  const scoped = speciesScope();
  const map = new Map();
  scoped.forEach(r => {
    const key = normName(r.taxon || r.common);
    if (!key) return;
    const row = map.get(key) || { key, name: '', taxon: '', common: '', records: 0, qty: 0, first: null, last: null };
    if (!row.name) row.name = r.common || r.taxon;
    if (r.taxon && !row.taxon) row.taxon = r.taxon;
    if (r.common && !row.common) row.common = r.common;
    row.records++;
    row.qty += qtyOf(r);
    const k = sortValue(r, 'date', 'date');
    if (k) { if (!row.first || k < row.first) row.first = k; if (!row.last || k > row.last) row.last = k; }
    map.set(key, row);
  });
  const q = speciesQuery.trim().toLowerCase();
  const key = row => speciesSort.field === 'name' ? row.name.trim().toLowerCase() : (row[speciesSort.field] ?? null);
  const rows = [...map.values()]
    .filter(row => !q || `${row.name} ${row.taxon} ${row.common}`.toLowerCase().includes(q))
    .sort((x, y) => cmpValues(key(x), key(y), SPECIES_SORTS[speciesSort.field].type, speciesSort.dir === 'asc' ? 1 : -1) || x.name.localeCompare(y.name, 'en-GB'));
  const siteLabel = speciesSite ? (document.getElementById('speciesSite').selectedOptions[0]?.textContent || speciesSite) : 'all sites';
  const monthName = speciesMonth ? monthLabelLong(Number(speciesMonth) - 1) : '';
  const dateLabel = monthName && speciesYear ? `${monthName} ${speciesYear}`
    : monthName ? `${monthName}, any year`
    : speciesYear ? `${speciesYear}` : 'all dates';
  const scope = `${siteLabel} · ${dateLabel}`;
  note.textContent = rows.length
    ? `${rows.length.toLocaleString()} species · ${scoped.length.toLocaleString()} records · ${scope}`
    : `No species match ${scope}.`;
  if (!rows.length) { list.innerHTML = '<li class="sp-empty">Nothing recorded for these filters yet.</li>'; more.hidden = true; return; }
  list.innerHTML = rows.slice(0, speciesShown).map(row => {
    const qty = row.qty && row.qty !== row.records ? ` · ${row.qty.toLocaleString()} moths` : '';
    const first = dateKeyToText(row.first), last = dateKeyToText(row.last);
    const span = first ? (first === last ? `first and last ${first}` : `first ${first} · last ${last}`) : '';
    const name = escapeHtml(row.name);
    return `<li><button type="button" data-species="${escapeHtml(row.taxon || row.common || row.name)}">` +
      `<span class="sp-name">${name}${row.taxon && row.taxon !== row.name ? ` <em>(${escapeHtml(row.taxon)})</em>` : ''}</span>` +
      `<span class="sp-count">${row.records.toLocaleString()}</span>` +
      `<span class="sp-meta">record${row.records === 1 ? '' : 's'}${qty}${span ? ' · ' + span : ''}</span></button></li>`;
  }).join('');
  list.querySelectorAll('button[data-species]').forEach(btn => {
    btn.onclick = () => openRecordsWith({ taxon: btn.dataset.species });
  });
  more.hidden = rows.length <= speciesShown;
  more.textContent = `Show ${Math.min(50, rows.length - speciesShown)} more of ${rows.length.toLocaleString()}`;
}
function renderTopSites() {
  const ul = document.getElementById('topSitesList');
  if (!recordsLoaded) { ul.innerHTML = '<li class="dash-empty">Loading your records…</li>'; return; }
  const group = document.getElementById('dashGroup').value;
  const counts = new Map();
  allRecords.forEach(r => {
    if (group && (r.record_group || 'Moths') !== group) return;
    const name = String(r.location || '').trim();
    if (!name) return;
    const row = counts.get(name.toLowerCase()) || { name, n: 0 };
    row.n++; counts.set(name.toLowerCase(), row);
  });
  const rows = [...counts.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'en-GB')).slice(0, 8);
  ul.innerHTML = rows.length ? rows.map((site, i) =>
    `<li><button type="button" class="top-site" data-site="${escapeHtml(site.name)}"><span class="nm">${escapeHtml(site.name)}</span><span class="n">${site.n.toLocaleString()}</span></button>` +
    `<div class="bar"><i style="width:${Math.round(site.n / rows[0].n * 100)}%"></i></div></li>`).join('')
    : '<li class="dash-empty">No records with a site name yet.</li>';
  ul.querySelectorAll('button[data-site]').forEach(btn => {
    btn.onclick = () => openRecordsWith({ site: btn.dataset.site });
  });
}
// Filters live in the All Records controls, so a jump sets those controls and lets the normal
// search code draw the table. Nothing is sent to the server.
function clearRecordFilters() {
  SEARCH_FIELDS.forEach(filter => {
    if (filter.type === 'multi') selectedMultiFilters.get(filter.field).clear();
    else document.getElementById(filter.input).value = '';
  });
  document.querySelectorAll('#advancedFilters input[type="checkbox"]').forEach(box => { box.checked = false; });
  renderMultiFilterOptions();
}
function openRecordsWith({ taxon = '', site = '', date = '' } = {}) {
  clearRecordFilters();
  if (taxon) document.getElementById('s-taxon').value = taxon;
  if (date) document.getElementById('s-date').value = date;
  if (site) selectedMultiFilters.get('location').add(site);
  renderMultiFilterOptions();
  showAllRecords = true;
  document.getElementById('btnAll').click();
  renderAllRecords();
  document.getElementById('main').scrollIntoView({ block: 'start' });
}
document.getElementById('statTotal').onclick = () => openRecordsWith({});
document.getElementById('statMonth').onclick = () => {
  const now = new Date();
  openRecordsWith({ date: `${monthLabelLong(now.getMonth())} ${now.getFullYear()}` });
};
document.getElementById('statSites').onclick = () => document.getElementById('btnSites').click();
document.getElementById('statSpecies').onclick = () => document.getElementById('btnSpecies').click();
document.getElementById('topSitesLink').onclick = () => document.getElementById('btnSites').click();
document.getElementById('speciesSite').onchange = (e) => { speciesSite = e.target.value; speciesShown = 50; renderSpeciesPage(); };
document.getElementById('speciesYear').onchange = (e) => { speciesYear = e.target.value; speciesShown = 50; renderSpeciesPage(); };
document.getElementById('speciesMonth').onchange = (e) => { speciesMonth = e.target.value; speciesShown = 50; renderSpeciesPage(); };
document.getElementById('speciesSearch').oninput = (e) => { speciesQuery = e.target.value; speciesShown = 50; renderSpeciesPage(); };
document.getElementById('speciesMore').onclick = () => { speciesShown += 50; renderSpeciesPage(); };


// ========== SUGGESTIONS ==========
function buildSuggestions() {
  const fields = {
    'dl-vc': 'vice_county',
    'dl-recorder': 'recorder',
    'dl-determiner': 'determiner'
  };
  Object.entries(fields).forEach(([listId, field]) => {
    const unique = [...new Set(allRecords.map(r => r[field]).filter(Boolean))].sort();
    const dl = document.getElementById(listId);
    dl.innerHTML = unique.map(v => `<option value="${escapeHtml(v)}">`).join('');
  });
}

// ========== SEARCH & FILTER ==========
const MULTI_FILTERS = [
  { input: 'filter-site', field: 'location', label: 'site', plural: 'sites', empty: 'Any site', search: 'site-filter-search', options: 'site-filter-options', choices: () => Object.keys(sites) },
  { input: 'filter-gridref', field: 'grid_reference', label: 'grid reference', plural: 'grid references', empty: 'Any grid reference', search: 'gridref-filter-search', options: 'gridref-filter-options' },
  { input: 'filter-vice', field: 'vice_county', label: 'vice county', plural: 'vice counties', empty: 'Any vice county', search: 'vice-filter-search', options: 'vice-filter-options' },
  { input: 'filter-stage', field: 'stage', label: 'life stage', plural: 'life stages', empty: 'Any life stage', search: 'stage-filter-search', options: 'stage-filter-options' },
  { input: 'filter-status', field: 'status', label: 'status', plural: 'statuses', empty: 'Any status', search: 'status-filter-search', options: 'status-filter-options' },
  { input: 'filter-sex', field: 'sex', label: 'sex', plural: 'sexes', empty: 'Any sex', search: 'sex-filter-search', options: 'sex-filter-options' },
  { input: 'filter-recorder', field: 'recorder', label: 'recorder', plural: 'recorders', empty: 'Any recorder', search: 'recorder-filter-search', options: 'recorder-filter-options' },
  { input: 'filter-determiner', field: 'determiner', label: 'determiner', plural: 'determiners', empty: 'Any determiner', search: 'determiner-filter-search', options: 'determiner-filter-options' },
  { input: 'filter-method', field: 'method', label: 'method', plural: 'methods', empty: 'Any method', search: 'method-filter-search', options: 'method-filter-options', choices: () => methods },
  { input: 'filter-reference', field: 'reference', label: 'reference', plural: 'references', empty: 'Any reference', search: 'reference-filter-search', options: 'reference-filter-options', choices: () => referenceNames() },
  { input: 'filter-group', field: 'record_group', label: 'group', plural: 'groups', empty: 'Any group', search: 'group-filter-search', options: 'group-filter-options', choices: () => ['Moths', 'Plants', 'Other wildlife'] }
];
const selectedMultiFilters = new Map(MULTI_FILTERS.map(f => [f.field, new Set()]));
function multiFilterValues(filter) {
  const values = new Set(filter.choices ? filter.choices() : []);
  allRecords.forEach(record => {
    const value = String(record[filter.field] ?? '').trim();
    if (value) values.add(value);
  });
  selectedMultiFilters.get(filter.field).forEach(value => values.add(value));
  return [...values].sort((a, b) => a.localeCompare(b));
}
function renderMultiFilterSummary(filter) {
  const selected = selectedMultiFilters.get(filter.field);
  const summary = document.querySelector(`#${filter.input} > summary`);
  summary.textContent = selected.size
    ? `${selected.size} ${selected.size === 1 ? filter.label : filter.plural} selected`
    : filter.empty;
  summary.title = selected.size ? [...selected].join(', ') : filter.empty;
}
function renderMultiFilterOptions(filter) {
  (filter ? [filter] : MULTI_FILTERS).forEach(item => {
    const selected = selectedMultiFilters.get(item.field);
    const query = document.getElementById(item.search).value.trim().toLowerCase();
    const matches = multiFilterValues(item).filter(value => !query || value.toLowerCase().includes(query));
    const shown = matches.slice(0, 200);
    const list = document.getElementById(item.options);
    list.innerHTML = shown.map(value =>
      `<label class="multi-filter-option"><input type="checkbox" value="${escapeHtml(value)}"${selected.has(value) ? ' checked' : ''}><span>${escapeHtml(value)}</span></label>`
    ).join('');
    if (!shown.length) list.innerHTML = '<p class="multi-filter-empty">No matching values.</p>';
    else if (matches.length > shown.length) list.insertAdjacentHTML('beforeend', `<p class="multi-filter-empty">Showing 200 of ${matches.length}; refine your search.</p>`);
    renderMultiFilterSummary(item);
  });
}
MULTI_FILTERS.forEach(filter => {
  const details = document.getElementById(filter.input);
  document.getElementById(filter.search).addEventListener('input', () => renderMultiFilterOptions(filter));
  document.getElementById(filter.options).addEventListener('change', event => {
    const checkbox = event.target.closest('input[type="checkbox"]');
    if (!checkbox) return;
    const selected = selectedMultiFilters.get(filter.field);
    if (checkbox.checked) selected.add(checkbox.value);
    else selected.delete(checkbox.value);
    renderMultiFilterSummary(filter);
    renderAllRecords();
  });
  details.addEventListener('toggle', () => {
    if (!details.open) return;
    document.querySelectorAll('.multi-filter[open]').forEach(other => { if (other !== details) other.open = false; });
    const menu = details.querySelector('.multi-filter-menu');
    // Place the menu against the screen, not against a parent box of unknown width, and clamp it
    // so it can never hang off either edge. That is the only way to be sure on a 320px phone.
    const width = Math.min(parseFloat(getComputedStyle(menu).width) || 320, window.innerWidth - 24);
    const box = details.getBoundingClientRect();
    menu.classList.add('pinned');
    menu.style.width = width + 'px';
    menu.style.left = Math.round(Math.max(12, Math.min(box.left, window.innerWidth - 12 - width))) + 'px';
    menu.style.top = Math.round(Math.min(box.bottom + 2, window.innerHeight - 60)) + 'px';
  });
});
document.addEventListener('click', event => {
  if (!event.target.closest('.multi-filter')) document.querySelectorAll('.multi-filter[open]').forEach(filter => { filter.open = false; });
});
const closeFilters = () => document.querySelectorAll('.multi-filter[open]').forEach(filter => { filter.open = false; });
window.addEventListener('scroll', closeFilters, { passive: true });
window.addEventListener('resize', closeFilters);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') document.querySelectorAll('.multi-filter[open]').forEach(filter => { filter.open = false; });
});

const SEARCH_FIELDS = [
  { input: 's-date', field: 'date', type: 'date' },
  { input: 's-code', field: 'code' },
  { input: 's-vernacular', field: 'common', type: 'name' },
  { input: 's-taxon', field: 'taxon', type: 'name' },
  ...MULTI_FILTERS.map(filter => ({ input: filter.input, field: filter.field, type: 'multi' })),
  { input: 's-qty', field: 'quantity' },
  { input: 's-comment', field: 'comment' }
];

function textMatch(a, b) {
  if (!b) return true;
  return String(a ?? '').toLowerCase().includes(b.toLowerCase());
}

// ---- Name search: the Taxon and Vernacular boxes both accept either kind of name ----
// The checklist (via the server) says which Latin and English names belong together, so typing "garden carpet"
// also finds records saved only under Xanthorhoe fluctuata, and the other way round.
const nameResolved = new Map();      // mode + lower-case search text -> Set of lower-case names from the checklist
const nameResolving = new Set();
let nameResolveVersion = 0;
let exactNames = loadJSON(NS + 'exactNames', true) !== false;   // exact taxon / vernacular matching is the default
const normName = v => String(v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const nameKey = lq => (exactNames ? '=' : '~') + lq;
const wildcardRe = lq => new RegExp('^' + lq.split('*').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
async function ensureNameResolved(lq) {
  const key = nameKey(lq);
  if (lq.length < 2 || nameResolved.has(key) || nameResolving.has(key)) return;
  nameResolving.add(key);
  let names = new Set();
  try {
    const res = await authFetch('/api/taxa-match?q=' + encodeURIComponent(lq) + (exactNames ? '&exact=1' : ''));
    if (res.ok) {
      (await res.json()).forEach(([t, v]) => { if (t) names.add(String(t).toLowerCase()); if (v) names.add(String(v).toLowerCase()); });
    }
  } catch { /* no lookup available: plain text matching still works */ }
  nameResolving.delete(key);
  if (nameResolved.size > 60) nameResolved.clear();
  nameResolved.set(key, names);
  nameResolveVersion++;
  if (document.getElementById('pageAll').classList.contains('active')) renderAllRecords();
}
// Exact mode (default): the whole name must match, so "shark" finds the Shark moth and not "Chamomile Shark".
// The checklist links the Latin and English names, so either one finds a record saved under only the other, and
// a genus on its own finds every species in it. * is a wildcard (shark* , *shark). With the toggle off, any name
// containing the text matches.
function nameMatches(r, q) {
  const lq = normName(q), t = normName(r.taxon), c = normName(r.common);
  const set = nameResolved.get(nameKey(lq));
  const viaChecklist = !!set && ((t !== '' && set.has(t)) || (c !== '' && set.has(c)));
  if (!exactNames) return t.includes(lq) || c.includes(lq) || viaChecklist;
  if (lq.includes('*')) { const re = wildcardRe(lq); return re.test(t) || re.test(c) || viaChecklist; }
  return t === lq || c === lq || viaChecklist;
}

const SEARCH_NAME_FIELDS = [
  { input: 's-taxon', field: 'taxon', list: 'dl-search-taxon' },
  { input: 's-vernacular', field: 'common', list: 'dl-search-vernacular' }
];
const searchNameOptions = new Map(SEARCH_NAME_FIELDS.map(config => [config.field, []]));
const searchNameLookupStates = new Map(SEARCH_NAME_FIELDS.map(config => [config.input, { timer: null, sequence: 0 }]));
function buildSearchNameOptions() {
  const options = new Map(SEARCH_NAME_FIELDS.map(config => [config.field, new Map()]));
  allRecords.forEach(record => {
    const taxon = String(record.taxon ?? '').trim();
    const common = String(record.common ?? '').trim();
    if (taxon) options.get('taxon').set(normName(taxon), { value: taxon, label: common ? `${taxon} — ${common}` : taxon });
    if (common) options.get('common').set(normName(common), { value: common, label: taxon ? `${common} — ${taxon}` : common });
  });
  SEARCH_NAME_FIELDS.forEach(config => {
    searchNameOptions.set(config.field, [...options.get(config.field).values()].sort((a, b) => a.value.localeCompare(b.value)));
    renderSearchNameOptions(config, document.getElementById(config.input).value);
  });
}
function renderSearchNameOptions(config, query, remoteResults = []) {
  const lq = normName(query);
  const matches = option => !lq || normName(option.value).includes(lq) || normName(option.label).includes(lq);
  const remote = remoteResults.map(result => {
    const taxon = String(result.taxon ?? '').trim();
    const common = String(result.vernacular ?? '').trim();
    const value = config.field === 'taxon' ? taxon || common : common || taxon;
    const label = config.field === 'taxon'
      ? (taxon && common ? `${taxon} — ${common}` : value)
      : (common && taxon ? `${common} — ${taxon}` : value);
    return { value, label };
  }).filter(option => option.value && matches(option));
  const seen = new Set(remote.map(option => normName(option.value)));
  const local = searchNameOptions.get(config.field).filter(option => matches(option) && !seen.has(normName(option.value)));
  const options = [...remote, ...local].slice(0, 300);
  document.getElementById(config.list).innerHTML = options.map(option =>
    `<option value="${escapeHtml(option.value)}" label="${escapeHtml(option.label)}">`
  ).join('');
}
SEARCH_NAME_FIELDS.forEach(config => {
  const input = document.getElementById(config.input);
  const state = searchNameLookupStates.get(config.input);
  input.addEventListener('input', () => {
    clearTimeout(state.timer);
    const sequence = ++state.sequence;
    const query = input.value.trim();
    renderSearchNameOptions(config, query);
    if (query.length < 2) return;
    state.timer = setTimeout(async () => {
      const selectedGroups = [...selectedMultiFilters.get('record_group')];
      const group = selectedGroups.length === 1 ? selectedGroups[0] : 'Moths';
      const results = await nbnSearch(query, group);
      if (sequence !== state.sequence) return;
      renderSearchNameOptions(config, query, results);
      input.dispatchEvent(new Event('combo:refresh'));
    }, 250);
  });
});

// Sex: the whole word must match (so "male" never finds "female"); m / f work as shortcuts
function sexMatches(value, q) {
  const v = normName(value);
  let t = normName(q);
  if (t === 'm') t = 'male'; else if (t === 'f') t = 'female'; else if (t === 'u') t = 'unknown';
  return v === t;
}

// ---- Sorting ----
const SORT_FIELDS = {
  date:           { label: 'Date',            type: 'date'   },
  taxon:          { label: 'Species (taxon)', type: 'text'   },
  common:         { label: 'Vernacular name', type: 'text'   },
  quantity:       { label: 'Quantity',        type: 'number' },
  location:       { label: 'Site',            type: 'text'   },
  recorder:       { label: 'Recorder',        type: 'text'   },
  method:         { label: 'Method',          type: 'text'   },
  stage:          { label: 'Life stage',      type: 'text'   },
  status:         { label: 'Status',          type: 'text'   },
  reference:      { label: 'Reference',       type: 'text'   },
  sex:            { label: 'Sex',             type: 'text'   },
  vice_county:    { label: 'Vice county',     type: 'text'   },
  grid_reference: { label: 'Grid reference',  type: 'text'   },
  determiner:     { label: 'Determiner',      type: 'text'   },
  code:           { label: 'Code',            type: 'text'   }
};

function defaultDir(type) { return type === 'text' ? 'asc' : 'desc'; }   // dates: newest first, numbers: highest first

function dirLabel(type, dir) {
  if (type === 'date')   return dir === 'desc' ? 'Newest first' : 'Oldest first';
  if (type === 'number') return dir === 'desc' ? 'Highest first' : 'Lowest first';
  return dir === 'asc' ? 'A → Z' : 'Z → A';
}

let sortState = loadJSON(NS + 'sort', null);
if (!sortState || !SORT_FIELDS[sortState.field] || !['asc', 'desc'].includes(sortState.dir)) {
  sortState = { field: 'date', dir: 'desc' };
}

const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true });
function sortValue(r, field, type) {
  if (type === 'date') {
    const p = parseDateParts(r.date);
    return p && p.y ? p.y * 10000 + (p.m || 0) * 100 + (p.d || 0) : null;
  }
  if (type === 'number') {
    return qtyOf(r);
  }
  const s = String(r[field] ?? '').trim().toLowerCase();
  return s === '' ? null : s;
}

// blanks always go to the bottom, whichever way round you sort
function cmpValues(a, b, type, sign) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const base = type === 'text' ? TEXT_COLLATOR.compare(a, b) : a - b;
  return base * sign;
}

function sortRecords(list) {
  const { field, dir } = sortState;
  const type = SORT_FIELDS[field].type;
  const sign = dir === 'asc' ? 1 : -1;
  const byDate = field === 'date';
  // work out each record's sort keys once, not on every comparison
  const rows = list.map(r => ({
    r,
    k: sortValue(r, field, type),
    t: byDate ? sortValue(r, 'taxon', 'text') : sortValue(r, 'date', 'date')
  }));
  rows.sort((a, b) => {
    const c = cmpValues(a.k, b.k, type, sign);
    if (c) return c;
    // tie-break: by species when sorting by date, otherwise newest first
    return byDate ? cmpValues(a.t, b.t, 'text', 1) : cmpValues(a.t, b.t, 'date', -1);
  });
  return rows.map(x => x.r);
}

const sortFieldEl = document.getElementById('sortField');
const sortDirEl = document.getElementById('sortDir');
sortFieldEl.innerHTML = Object.entries(SORT_FIELDS)
  .map(([key, v]) => `<option value="${key}">${v.label}</option>`).join('');

function syncSortUI() {
  sortFieldEl.value = sortState.field;
  sortDirEl.textContent = dirLabel(SORT_FIELDS[sortState.field].type, sortState.dir);
}
sortFieldEl.onchange = () => {
  const field = sortFieldEl.value;
  sortState = { field, dir: defaultDir(SORT_FIELDS[field].type) };
  saveJSON(NS + 'sort', sortState);
  syncSortUI();
  renderAllRecords();
};
sortDirEl.onclick = () => {
  sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
  saveJSON(NS + 'sort', sortState);
  syncSortUI();
  renderAllRecords();
};
syncSortUI();

// ---- Species list sorting (same control as All Records) ----
const SPECIES_SORTS = {
  records:  { label: 'Records',        type: 'number' },
  qty:      { label: 'Moths counted',  type: 'number' },
  name:     { label: 'Species name',   type: 'text'   },
  first:    { label: 'First recorded', type: 'date'   },
  last:     { label: 'Last recorded',  type: 'date'   }
};
let speciesSort = loadJSON(NS + 'speciesSort', null);
if (!speciesSort || !SPECIES_SORTS[speciesSort.field] || !['asc', 'desc'].includes(speciesSort.dir)) {
  speciesSort = { field: 'records', dir: 'desc' };
}
const speciesSortFieldEl = document.getElementById('speciesSortField');
const speciesSortDirEl = document.getElementById('speciesSortDir');
speciesSortFieldEl.innerHTML = Object.entries(SPECIES_SORTS)
  .map(([key, v]) => `<option value="${key}">${v.label}</option>`).join('');
function syncSpeciesSortUI() {
  speciesSortFieldEl.value = speciesSort.field;
  speciesSortDirEl.textContent = dirLabel(SPECIES_SORTS[speciesSort.field].type, speciesSort.dir);
}
function applySpeciesSort() {
  saveJSON(NS + 'speciesSort', speciesSort);
  syncSpeciesSortUI();
  speciesShown = 50;
  renderSpeciesPage();
}
speciesSortFieldEl.onchange = () => {
  const field = speciesSortFieldEl.value;
  speciesSort = { field, dir: defaultDir(SPECIES_SORTS[field].type) };
  applySpeciesSort();
};
speciesSortDirEl.onclick = () => {
  speciesSort.dir = speciesSort.dir === 'asc' ? 'desc' : 'asc';
  applySpeciesSort();
};
syncSpeciesSortUI();

// Quantity as shown in the table and counted everywhere else: a blank or 0 quantity stays 0.
function qtyOf(r) { const n = parseInt(r.quantity, 10); return Number.isFinite(n) && n > 0 ? n : 0; }
// Text -> quantity. Blank, zero or unreadable text is 0; it is never turned into 1. "1,234" reads as 1234.
function parseQty(v) { const n = parseInt(String(v ?? '').replace(/,/g, '').trim(), 10); return Number.isFinite(n) && n > 0 ? n : 0; }

// Quantity filter: a bare number (1) matches exactly that quantity; operators >, <, >=, <=, =, == and !=
// (or <>) compare numerically. A lone operator while still typing doesn't filter; anything else matches nothing.
const QTY_FILTER_RE = /^(>=|<=|!=|<>|==|=|>|<)?\s*(\d+(?:\.\d+)?)$/;
function quantityMatches(qty, text) {
  const t = String(text).trim();
  if (/^(>=|<=|!=|<>|==|=|>|<)$/.test(t)) return true;
  const m = t.match(QTY_FILTER_RE);
  if (!m) return false;
  const n = parseFloat(m[2]);
  switch (m[1] || '=') {
    case '>':  return qty > n;
    case '<':  return qty < n;
    case '>=': return qty >= n;
    case '<=': return qty <= n;
    case '!=':
    case '<>': return qty !== n;
    default:   return qty === n;   // '=', '=='
  }
}

// Total moths across ALL records matching the filters (not just the rows on the current page)
let showQtyTotal = false;
function updateQtyTotal(filtered) {
  const head = document.getElementById('qtyHead');
  head.classList.toggle('on', showQtyTotal);
  head.setAttribute('aria-pressed', String(showQtyTotal));
  document.getElementById('qtyTotalWrap').hidden = !showQtyTotal;
  if (showQtyTotal) document.getElementById('qtyTotal').textContent = filtered.reduce((s, r) => s + qtyOf(r), 0).toLocaleString();
}
document.getElementById('qtyHead').onclick = () => { showQtyTotal = !showQtyTotal; updateQtyTotal(getFilteredRecords()); };
document.getElementById('qtyHead').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.target.click(); } };

// Filtering + sorting 46k records is expensive, so the result is reused until the records, filters or sort change.
const RENDER_STEP = 500;          // rows drawn at a time when many records match
let renderLimit = RENDER_STEP;
let _filterCache = null;
function getFilteredRecords() {
  const filters = SEARCH_FIELDS.map(f => ({
    ...f,
    value: f.type === 'multi'
      ? [...selectedMultiFilters.get(f.field)].sort((a, b) => a.localeCompare(b))
      : document.getElementById(f.input).value.trim()
  })).filter(f => f.type === 'multi' ? f.value.length : f.value);
  filters.forEach(f => { if (f.type === 'name') ensureNameResolved(normName(f.value)); });
  const cacheKey = filters.map(f => f.input + '=' + JSON.stringify(f.value)).join('\u0001') + '|' + sortState.field + '|' + sortState.dir + '|n' + nameResolveVersion + (exactNames ? 'x' : 'c');
  if (_filterCache && _filterCache.recs === allRecords && _filterCache.len === allRecords.length && _filterCache.key === cacheKey) {
    return _filterCache.out;
  }
  renderLimit = RENDER_STEP;

  const matching = allRecords.filter(r => {
    return filters.every(f => {
      if (f.type === 'date') return dateMatches(r[f.field], f.value);
      if (f.type === 'name') return nameMatches(r, f.value);
      if (f.type === 'multi') {
        const value = f.field === 'record_group' ? (r.record_group || 'Moths') : r[f.field];
        return f.value.some(selected => normName(value) === normName(selected));
      }
      if (f.field === 'quantity') return quantityMatches(qtyOf(r), f.value);
      if (f.field === 'sex') return sexMatches(r.sex, f.value);
      return textMatch(r[f.field], f.value);
    });
  });
  const out = sortRecords(matching);
  const species = new Set(matching.map(r => normName(r.taxon || r.common)).filter(Boolean));
  _filterCache = { recs: allRecords, len: allRecords.length, key: cacheKey, out, speciesCount: species.size };
  return out;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getStageClass(stage) {
  const s = String(stage || '').toLowerCase();
  if (/adult|imago/.test(s)) return 'pill-adult';
  if (/larva|caterpillar/.test(s)) return 'pill-larva';
  if (/pupa|chrysalis/.test(s)) return 'pill-pupa';
  if (/egg/.test(s)) return 'pill-egg';
  return '';
}

// By default only the first 10 rows of the current sort order are shown (newest first unless you change
// the sort). Searching always shows every match, so a search can never hide results.
const RECENT_LIMIT = 10;
let showAllRecords = false;
function isFilterActive(filter) {
  return filter.type === 'multi'
    ? selectedMultiFilters.get(filter.field).size > 0
    : document.getElementById(filter.input).value.trim() !== '';
}
function hasActiveFilters() { return SEARCH_FIELDS.some(isFilterActive); }
function getVisibleRecords() {
  const filtered = getFilteredRecords();
  return (showAllRecords || hasActiveFilters()) ? filtered.slice(0, renderLimit) : filtered.slice(0, RECENT_LIMIT);
}

function renderRecordCard(r) {
  const id = escapeHtml(String(r.id));
  const title = String(r.common || r.taxon || 'Unnamed record');
  const taxon = r.common && r.taxon && r.common !== r.taxon ? r.taxon : '';
  const detail = (label, value, wide) =>
    `<div${wide ? ' class="wide"' : ''}><dt>${label}</dt><dd>${value ? escapeHtml(value) : '&mdash;'}</dd></div>`;
  const picked = selectedRecords.has(String(r.id));
  return `<article class="record-card${picked ? ' row-selected' : ''}">
    <header class="record-card-head">
      <input type="checkbox" class="row-checkbox" data-id="${id}" aria-label="Select ${escapeHtml(title)} dated ${escapeHtml(r.date)}" ${picked ? 'checked' : ''}>
      <div>
        <div class="record-card-date">${escapeHtml(r.date)}</div>
        <h3>${escapeHtml(title)}</h3>
        ${taxon ? `<div class="record-card-taxon">${escapeHtml(taxon)}</div>` : ''}
      </div>
      <span class="record-card-actions"><button class="row-edit" data-id="${id}">Edit</button><button class="row-del" data-id="${id}" title="Delete this record">Delete</button></span>
    </header>
    <div class="record-card-meta">
      ${r.location ? `<span><strong>Site:</strong> ${escapeHtml(r.location)}</span>` : ''}
      ${r.method ? `<span><strong>Method:</strong> ${escapeHtml(r.method)}</span>` : ''}
      <span><strong>Quantity:</strong> ${qtyOf(r).toLocaleString()}</span>
    </div>
    <details>
      <summary>More details</summary>
      <dl class="record-card-details">
        ${detail('Code', r.code)}
        ${detail('Grid reference', r.grid_reference)}
        ${detail('Vice county', r.vice_county)}
        ${detail('Life stage', r.stage)}
        ${detail('Status', r.status)}
        ${detail('Sex', r.sex)}
        ${detail('Recorder', r.recorder)}
        ${detail('Determiner', r.determiner)}
        ${detail('Method', r.method)}
        ${detail('Reference', r.reference)}
        ${detail('Group', r.record_group || 'Moths')}
        ${detail('Taxon', r.taxon)}
        ${detail('Comment', r.comment, true)}
      </dl>
      ${r.record_uuid ? `<div class="record-history" data-uuid="${escapeHtml(r.record_uuid)}">
        <button type="button" class="btn-secondary history-load">Version history</button>
        <div class="record-history-list" hidden></div>
      </div>` : ''}
    </details>
  </article>`;
}

// The less-used filters sit behind "More filters" so the list starts higher up the page. The
// summary reports how many are on, and the panel opens itself the first time one is used, so a
// filtered view is never hidden from the person looking at it.
const MORE_FILTER_IDS = ['s-qty', 'filter-stage', 'filter-status', 'filter-method', 'filter-sex',
  'filter-gridref', 'filter-vice', 'filter-recorder', 'filter-determiner', 'filter-reference', 's-comment'];
let moreFiltersWereOn = 0;
function updateMoreFilters() {
  const box = document.getElementById('moreFilters');
  const badge = document.getElementById('moreCount');
  if (!box || !badge) return;
  let active = 0;
  MORE_FILTER_IDS.forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.tagName === 'DETAILS') {
      const filter = MULTI_FILTERS.find(item => item.input === id);
      const chosen = filter ? selectedMultiFilters.get(filter.field) : null;
      if (chosen && chosen.size) active++;
    } else if (el.value.trim()) active++;
  });
  badge.hidden = !active;
  badge.textContent = active ? ` (${active} in use)` : '';
  if (active && !moreFiltersWereOn) box.open = true;
  moreFiltersWereOn = active;
}
function renderAllRecords() {
  updateMoreFilters();
  const tbody = document.getElementById('allList');
  const cards = document.getElementById('recordCards');
  const useCards = window.matchMedia('(max-width: 700px)').matches;
  if (recordsLoading) {
    tbody.innerHTML = skeletonRows();
    cards.innerHTML = Array.from({ length: 5 }, () => '<div class="record-card skel-row" aria-hidden="true"><div class="skel-line"></div></div>').join('');
    return;
  }
  if (recordsLoadFailed) {
    tbody.innerHTML = '<tr><td colspan="99" class="empty">Could not load your records. <button type="button" class="btn-secondary" id="retryLoad">Try again</button></td></tr>';
    cards.innerHTML = '<div class="empty-state">Could not load your records. <button type="button" class="btn-secondary" id="retryLoadMobile">Try again</button></div>';
    const retry = () => loadRecordsIfNeeded();
    document.getElementById('retryLoad').onclick = retry;
    document.getElementById('retryLoadMobile').onclick = retry;
    return;
  }
  const filtered = getFilteredRecords();
  const expanded = showAllRecords || hasActiveFilters();
  const visible = expanded ? filtered.slice(0, renderLimit) : filtered.slice(0, RECENT_LIMIT);
  document.getElementById('fullCount').textContent = allRecords.length;
  document.getElementById('matchCount').textContent = filtered.length;
  document.getElementById('speciesMatchCount').textContent = _filterCache.speciesCount;
  const activeFilterCount = SEARCH_FIELDS.filter(isFilterActive).length;
  document.getElementById('searchRecordsHeading').textContent = `Search records${activeFilterCount ? ` (${activeFilterCount} filter${activeFilterCount === 1 ? '' : 's'} active)` : ''}`;
  updateQtyTotal(filtered);
  const dlBtn = document.getElementById('downloadFiltered');
  dlBtn.disabled = filtered.length === 0;
  dlBtn.textContent = filtered.length === 0 ? 'Download records'
    : `Download ${filtered.length} ${hasActiveFilters() ? 'matching ' : ''}record${filtered.length === 1 ? '' : 's'}`;

  const showBtn = document.getElementById('btnShowAll');
  const latestBtn = document.getElementById('btnShowLatest');
  const showNote = document.getElementById('showAllNote');
  const canCap = !hasActiveFilters() && filtered.length > RECENT_LIMIT;
  // "Show all" lives at the bottom and only while the list is capped; once pressed it is replaced by
  // "Show only the latest 10" at the top of the page.
  showBtn.hidden = !(canCap && !showAllRecords);
  showBtn.textContent = `Show all ${filtered.length} records`;
  latestBtn.hidden = !(canCap && showAllRecords);
  latestBtn.textContent = `Show only the latest ${RECENT_LIMIT}`;
  const moreLeft = expanded ? Math.max(0, filtered.length - renderLimit) : 0;
  const moreBtn = document.getElementById('btnShowMore');
  moreBtn.hidden = moreLeft === 0;
  moreBtn.textContent = `Show ${Math.min(RENDER_STEP, moreLeft)} more`;
  showNote.textContent = canCap && !showAllRecords ? `Showing the latest ${RECENT_LIMIT} of ${filtered.length} records`
    : moreLeft ? `Showing ${renderLimit.toLocaleString()} of ${filtered.length.toLocaleString()} records (searching, selecting and downloading still use all of them)` : '';

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="19" class="empty-state">No records found</td></tr>`;
    cards.innerHTML = '<div class="empty-state">No records found</div>';
    updateSelectionUI();
    return;
  }

  tbody.innerHTML = useCards ? '' : visible.map(r => {
    const id = escapeHtml(String(r.id));
    const picked = selectedRecords.has(String(r.id));
    return `
    <tr class="${picked ? 'row-selected' : ''}">
      <td class="c-check">
        <input type="checkbox" class="row-checkbox" data-id="${id}" ${picked ? 'checked' : ''}>
      </td>
      <td class="c-date">${escapeHtml(r.date)}</td>
      <td class="c-code">${escapeHtml(r.code)}</td>
      <td class="c-common">${escapeHtml(r.common)}</td>
      <td class="c-taxon">${escapeHtml(r.taxon)}</td>
      <td>${escapeHtml(r.location)}</td>
      <td class="c-grid">${escapeHtml(r.grid_reference)}</td>
      <td>${escapeHtml(r.vice_county)}</td>
      <td class="c-qty">${qtyOf(r)}</td>
      <td>${r.stage ? `<span class="pill ${getStageClass(r.stage)}">${escapeHtml(r.stage)}</span>` : ''}</td>
      <td>${escapeHtml(r.status)}</td>
      <td>${escapeHtml(r.sex)}</td>
      <td>${escapeHtml(r.recorder)}</td>
      <td>${escapeHtml(r.determiner)}</td>
      <td>${escapeHtml(r.method)}</td>
      <td>${escapeHtml(r.reference)}</td>
      <td>${escapeHtml(r.record_group || 'Moths')}</td>
      <td class="c-comment">${escapeHtml(r.comment)}</td>
      <td class="c-actions">
        <button class="row-edit" data-id="${id}">Edit</button>
        ${r.record_uuid ? `<button class="row-history" data-uuid="${escapeHtml(r.record_uuid)}" data-title="${escapeHtml((r.common || r.taxon || 'Record') + ' · ' + (r.date || ''))}">History</button>` : ''}
        <button class="row-del" data-id="${id}">Delete</button>
      </td>
    </tr>`;
  }).join('');
  cards.innerHTML = useCards ? visible.map(renderRecordCard).join('') : '';

  attachRowListeners();
  updateSelectionUI();
}

let _mobileRecordsView = window.matchMedia('(max-width: 700px)').matches;
window.addEventListener('resize', () => {
  const mobile = window.matchMedia('(max-width: 700px)').matches;
  if (mobile !== _mobileRecordsView) {
    _mobileRecordsView = mobile;
    renderAllRecords();
  }
});

function updateSelectionUI() {
  const count = selectedRecords.size;
  const shownIds = new Set(getVisibleRecords().map(r => String(r.id)));
  const hiddenPicked = [...selectedRecords].filter(id => !shownIds.has(id)).length;
  document.getElementById('selectedCount').textContent = `${count} selected` + (hiddenPicked ? ` (${hiddenPicked} not shown on this page)` : '');
  document.getElementById('selectedCount').hidden = count === 0;
  document.getElementById('editSelected').hidden = count === 0;
  document.getElementById('deleteSelected').hidden = count === 0;
  
  // "all checked" is judged against every record matching the filters, not just the rows on screen
  const filtered = getFilteredRecords();
  const allChecked = filtered.length > 0 && filtered.every(r => selectedRecords.has(String(r.id)));
  document.getElementById('selectAll').checked = allChecked;
  document.getElementById('selectAllHead').checked = allChecked;
}

const bulkEditModal = document.getElementById('bulkEditModal');
const bulkEditForm = document.getElementById('bulkEditForm');
const bulkEditFields = [...bulkEditForm.querySelectorAll('[name]')];
document.getElementById('editSelected').onclick = () => {
  if (!selectedRecords.size) return;
  bulkEditForm.reset();
  document.getElementById('bulkEditStatus').textContent = '';
  document.getElementById('bulkEditStatus').className = 'status';
  document.getElementById('bulkEditCount').textContent =
    `${selectedRecords.size.toLocaleString()} record${selectedRecords.size === 1 ? '' : 's'} selected. Changes will apply to all of them.`;
  bulkEditModal.hidden = false;
  bulkEditFields[0].focus();
};
function closeBulkEdit() {
  bulkEditModal.hidden = true;
  document.getElementById('editSelected').focus();
}
document.getElementById('bulkEditCancel').onclick = closeBulkEdit;
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !bulkEditModal.hidden && !document.getElementById('bulkEditSave').disabled) closeBulkEdit();
});
bulkEditForm.onsubmit = async e => {
  e.preventDefault();
  const changes = {};
  const changedLabels = [];
  for (const field of bulkEditFields) {
    const value = String(field.value ?? '').trim();
    if (!value) continue;
    changes[field.name] = field.name === 'quantity' ? parseQty(value) : value;
    changedLabels.push(field.labels[0].textContent.trim());
  }
  const status = document.getElementById('bulkEditStatus');
  if (!changedLabels.length) {
    status.textContent = 'Enter a value for at least one field. Blank fields are left unchanged.';
    status.className = 'status error';
    return;
  }

  const ids = [...selectedRecords];
  if (!confirm(`Apply ${changedLabels.join(', ')} to ${ids.length.toLocaleString()} selected record${ids.length === 1 ? '' : 's'}? Blank fields will be left unchanged.`)) return;
  const saveButton = document.getElementById('bulkEditSave');
  const cancelButton = document.getElementById('bulkEditCancel');
  saveButton.disabled = true;
  cancelButton.disabled = true;
  bulkEditFields.forEach(field => { field.disabled = true; });
  status.textContent = 'Updating selected records...';
  status.className = 'status';
  try {
    const updated = await updateRecords(ids, changes);
    selectedRecords.clear();
    bulkEditModal.hidden = true;
    bulkEditForm.reset();
    try {
      await refreshAfterWrite();
      toast(updated === ids.length ? `Updated ${updated.toLocaleString()} record${updated === 1 ? '' : 's'}.`
        : `Updated ${updated.toLocaleString()} of ${ids.length.toLocaleString()} selected records. Some were no longer available.`,
      updated === ids.length ? {} : { type: 'error' });
    } catch (err) {
      toast(`Updated ${updated.toLocaleString()} record${updated === 1 ? '' : 's'}, but the list could not refresh: ${err.message}`, { type: 'error' });
    }
  } catch (err) {
    const completed = Number(err.updated) || 0;
    status.textContent = completed
      ? `Updated ${completed.toLocaleString()} record${completed === 1 ? '' : 's'} before the error: ${err.message}`
      : 'Could not update selected records: ' + err.message;
    status.className = 'status error';
    if (completed) {
      try { await refreshAfterWrite(); }
      catch (reloadErr) { status.textContent += ` The list could not refresh: ${reloadErr.message}`; }
    }
  } finally {
    saveButton.disabled = false;
    cancelButton.disabled = false;
    bulkEditFields.forEach(field => { field.disabled = false; });
  }
};

// ---- version history (previous values kept by the database) -----------------------
function historyItemHtml(v, uuid) {
  const values = v.values || {};
  const bits = [
    values.taxon ? escapeHtml(values.taxon) : '',
    values.date ? escapeHtml(values.date) : '',
    values.quantity ? 'Qty ' + escapeHtml(String(values.quantity)) : '',
    values.location ? escapeHtml(values.location) : ''
  ].filter(Boolean).join(' · ');
  const label = v.action === 'deleted' ? 'Before deletion'
    : v.action === 'restored' ? 'Before restore' : 'Before edit';
  return `<div class="history-item">
    <div class="history-item-head"><span>${label}, version ${escapeHtml(String(v.version))}</span>
      <time datetime="${escapeHtml(v.created_at)}">${escapeHtml(new Date(v.created_at).toLocaleString())}</time></div>
    <div class="history-values">${bits || 'No values recorded'}</div>
    <button type="button" class="btn-secondary history-revert" data-version-id="${escapeHtml(String(v.id))}" data-uuid="${escapeHtml(uuid)}">Restore these values</button>
  </div>`;
}

function bindHistoryButtons(container) {
  container.querySelectorAll('.history-revert').forEach(btn => { btn.onclick = () => revertVersion(btn); });
}

async function fillVersionList(container, uuid) {
  container.innerHTML = '<p class="history-empty">Loading...</p>';
  const res = await authFetch('/api/records/' + encodeURIComponent(uuid) + '/versions');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load version history.');
  const versions = data.versions || [];
  container.innerHTML = versions.length
    ? versions.map(v => historyItemHtml(v, uuid)).join('')
    : '<p class="history-empty">No earlier versions yet. Versions are kept for one year.</p>';
  bindHistoryButtons(container);
  return versions.length;
}

async function showVersionHistory(button) {
  const box = button.closest('.record-history');
  const list = box.querySelector('.record-history-list');
  if (!list.hidden) {
    list.hidden = true;
    button.textContent = 'Version history';
    return;
  }
  button.disabled = true;
  list.hidden = false;
  try {
    await fillVersionList(list, box.dataset.uuid);
    button.textContent = 'Hide version history';
  } catch (err) {
    list.innerHTML = `<p class="history-empty" role="alert">${escapeHtml(err.message)}</p>`;
  } finally {
    button.disabled = false;
  }
}

const historyModal = document.getElementById('historyModal');
async function openHistoryModal(uuid, title) {
  const list = document.getElementById('historyModalList');
  document.getElementById('historySubtitle').textContent = title || '';
  historyModal.hidden = false;
  try { await fillVersionList(list, uuid); }
  catch (err) { list.innerHTML = `<p class="history-empty" role="alert">${escapeHtml(err.message)}</p>`; }
  document.getElementById('historyClose').focus();
}
document.getElementById('historyClose').onclick = () => { historyModal.hidden = true; };

async function revertVersion(button) {
  const uuid = button.dataset.uuid;
  const record = allRecords.find(r => String(r.record_uuid) === String(uuid));
  if (!confirm('Restore the values from this version? The current values stay in version history, so you can undo this.')) return;
  button.disabled = true;
  try {
    const res = await authFetch('/api/records/' + encodeURIComponent(uuid) + '/versions/' +
      encodeURIComponent(button.dataset.versionId) + '/revert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record && Number.isInteger(record.version) ? { expectedVersion: record.version } : {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.error || 'Could not restore that version.');
    toast('Version restored.');
    await refreshAfterWrite();
    if (!historyModal.hidden) await fillVersionList(document.getElementById('historyModalList'), uuid);
  } catch (err) {
    button.disabled = false;
    toast(err.message, { type: 'error' });
  }
}

function attachRowListeners() {
  document.querySelectorAll('.row-edit').forEach(btn => {
    btn.onclick = () => startEditRecord(btn.dataset.id);
  });

  document.querySelectorAll('.row-history').forEach(btn => {
    btn.onclick = () => openHistoryModal(btn.dataset.uuid, btn.dataset.title);
  });

  document.querySelectorAll('.history-load').forEach(btn => {
    btn.onclick = () => showVersionHistory(btn);
  });

  document.querySelectorAll('.row-checkbox').forEach(cb => {
    cb.onchange = (e) => {
      const id = e.target.dataset.id;
      if (e.target.checked) selectedRecords.add(id);
      else selectedRecords.delete(id);
      updateSelectionUI();
    };
  });
  
  document.querySelectorAll('.row-del').forEach(btn => {
    btn.onclick = (e) => {
      pendingDeleteId = e.target.dataset.id;
      document.getElementById('confirmModal').hidden = false;
      document.getElementById('confirmTitle').textContent = 'Delete this record?';
      document.getElementById('confirmMessage').textContent = 'It moves to Recently deleted, where you can restore it.';
      document.getElementById('confirmCancel').focus();
    };
  });
}

// ========== PAGE NAVIGATION ==========
const headerMenu = document.getElementById('headerMenu');
const menuToggle = document.getElementById('btnMenuToggle');
function closeHeaderMenu() {
  headerMenu.hidden = true;
  menuToggle.setAttribute('aria-expanded', 'false');
  menuToggle.setAttribute('aria-label', 'Open menu');
}
menuToggle.onclick = () => {
  headerMenu.hidden = !headerMenu.hidden;
  menuToggle.setAttribute('aria-expanded', String(!headerMenu.hidden));
  menuToggle.setAttribute('aria-label', headerMenu.hidden ? 'Open menu' : 'Close menu');
};
document.addEventListener('click', event => {
  if (!headerMenu.hidden && !headerMenu.contains(event.target) && !menuToggle.contains(event.target)) closeHeaderMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !headerMenu.hidden) {
    closeHeaderMenu();
    menuToggle.focus();
  }
});
// ========== ANALYSIS ==========
// Worked out in the browser from the records the app already loads, so there is no extra
// server work and the numbers always match the record list. Dates go through parseDateParts,
// which already handles every format the importer accepts.
const analysisGroupEl = document.getElementById('analysisGroup');
const savedAnalysisGroup = loadJSON(NS + 'analysisGroup', '');
analysisGroupEl.value = ['', 'Moths', 'Plants', 'Other wildlife'].includes(savedAnalysisGroup) ? savedAnalysisGroup : '';
analysisGroupEl.onchange = () => {
  saveJSON(NS + 'analysisGroup', analysisGroupEl.value);
  renderAnalysis();
};
const anNum = n => Number(n).toLocaleString('en-GB');
const anShort = n => n >= 10000 ? (Math.round(n / 100) / 10) + 'k' : anNum(n);
const anName = r => String(r.taxon || r.common || '').trim();

function computeAnalysis(records, group) {
  const rows = records.filter(r => !group || (r.record_group || 'Moths') === group);
  const years = new Map();       // year -> counts for that year
  const months = new Array(12).fill(0);
  const firstSeen = new Map();   // species -> first year with a date
  const lastSeen = new Map();    // species -> latest year with a date
  const species = new Map();     // species -> record count (undated ones included)
  const sites = new Map();       // lower-case name -> site row
  let undated = 0, dated = 0;

  for (const r of rows) {
    const name = anName(r);
    const p = parseDateParts(r.date);
    const y = p && p.y ? p.y : null;
    const m = p && p.m ? p.m : null;
    const qty = qtyOf(r);
    const siteName = String(r.location || '').trim();

    if (name) {
      species.set(name, (species.get(name) || 0) + 1);
      if (y) {
        if (!firstSeen.has(name) || y < firstSeen.get(name)) firstSeen.set(name, y);
        if (!lastSeen.has(name) || y > lastSeen.get(name)) lastSeen.set(name, y);
      }
    }
    if (!y) undated++;
    else {
      dated++;
      const yr = years.get(y) || { year: y, records: 0, species: new Set(), sites: new Set(), qty: 0 };
      yr.records++;
      yr.qty += qty;
      if (name) yr.species.add(name);
      if (siteName) yr.sites.add(siteName.toLowerCase());
      years.set(y, yr);
      if (m) months[m - 1]++;
    }
    if (siteName) {
      const key = siteName.toLowerCase();
      const st = sites.get(key) || { name: siteName, records: 0, species: new Set(), first: null, last: null };
      st.records++;
      if (name) st.species.add(name);
      if (y) {
        if (st.first === null || y < st.first) st.first = y;
        if (st.last === null || y > st.last) st.last = y;
      }
      sites.set(key, st);
    }
  }

  const yearList = [...years.values()].sort((a, b) => b.year - a.year);
  const newByYear = new Map();
  for (const y of firstSeen.values()) newByYear.set(y, (newByYear.get(y) || 0) + 1);
  const latest = yearList.length ? yearList[0].year : null;
  const monthTotal = months.reduce((a, b) => a + b, 0);
  const peak = monthTotal ? months.reduce((best, n, i) => n > months[best] ? i : best, 0) : -1;
  return {
    rows: rows.length, dated, undated, years: yearList, newByYear, months, monthTotal, peak,
    species: species.size, latest,
    missing: latest === null ? [] : [...lastSeen.entries()]
      .filter(([, y]) => y < latest)
      .map(([name, y]) => ({ name, last: y }))
      .sort((a, b) => a.last - b.last || a.name.localeCompare(b.name)),
    sites: [...sites.values()].sort((a, b) => b.species.size - a.species.size || b.records - a.records),
    top: [...species.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  };
}

function renderAnalysis() {
  const status = document.getElementById('analysisStatus');
  const body = document.getElementById('analysisBody');
  if (!recordsLoaded) {
    status.hidden = false;
    status.className = 'subtle';
    status.textContent = recordsLoadFailed ? 'Your records could not be loaded. Check your connection and open this page again.' : 'Loading your records…';
    body.hidden = true;
    return;
  }
  const a = computeAnalysis(allRecords, analysisGroupEl.value);
  status.hidden = true;
  body.hidden = false;

  const yearSpan = a.years.length
    ? (a.years.length === 1 ? String(a.latest) : `${a.years[a.years.length - 1].year}–${a.latest}`) : '—';
  document.getElementById('anYears').textContent = yearSpan;
  document.getElementById('anYearsNote').textContent = a.years.length ? `${a.years.length} year${a.years.length === 1 ? '' : 's'} with dated records` : 'No dated records yet';
  document.getElementById('anSpecies').textContent = anNum(a.species);
  document.getElementById('anSpeciesNote').textContent = a.species ? `in ${anNum(a.rows)} record${a.rows === 1 ? '' : 's'}` : '';
  document.getElementById('anRecords').textContent = anNum(a.rows);
  document.getElementById('anRecordsNote').textContent = a.undated ? `${anNum(a.undated)} with no readable date` : (a.rows ? 'all dated' : '');
  document.getElementById('anPeak').textContent = a.peak >= 0 ? monthLabelLong(a.peak) : '—';
  document.getElementById('anPeakNote').textContent = a.peak >= 0 ? `${Math.round(a.months[a.peak] / a.monthTotal * 100)}% of dated records` : '';

  // Year by year
  const maxRec = Math.max(1, ...a.years.map(y => y.records));
  document.getElementById('analysisYearRows').innerHTML = a.years.length ? a.years.map((y, i) => {
    const prev = a.years[i + 1];
    let change = 'first year', cls = '';
    if (prev) {
      const pct = Math.round((y.records - prev.records) / prev.records * 100);
      change = `${pct > 0 ? '+' : ''}${pct}%`;
      cls = pct > 0 ? 'an-up' : pct < 0 ? 'an-down' : '';
    }
    const bar = `<span class="an-bar" style="width:${Math.max(2, Math.round(y.records / maxRec * 44))}px"></span>`;
    return `<tr><th scope="row">${y.year}</th><td>${bar}${anNum(y.records)}</td><td>${anNum(y.species.size)}</td>` +
      `<td>${anNum(a.newByYear.get(y.year) || 0)}</td><td>${anNum(y.sites.size)}</td><td>${anNum(y.qty)}</td>` +
      `<td class="${cls}">${change}</td></tr>`;
  }).join('') : '<tr><td colspan="7">No dated records yet.</td></tr>';

  // Months
  const maxMonth = Math.max(1, ...a.months);
  document.getElementById('analysisMonths').innerHTML = a.months.map((n, i) => {
    const d = Math.round(n / maxMonth * 100);
    return `<div class="mc-col" title="${monthLabelLong(i)} (all years): ${anNum(n)} record${n === 1 ? '' : 's'}">` +
      `<span class="mc-val">${n ? anShort(n) : ''}</span>` +
      `<div class="mc-bar${n ? '' : ' empty'}" style="height:${n ? d * 0.78 : 0}%"></div>` +
      `<span class="mc-lab">${monthLabelLong(i).charAt(0)}</span></div>`;
  }).join('');
  document.getElementById('analysisMonthNote').textContent = a.peak >= 0
    ? `${monthLabelLong(a.peak)} is the peak month. ${a.undated ? `${anNum(a.undated)} record${a.undated === 1 ? '' : 's'} without a readable date ${a.undated === 1 ? 'is' : 'are'} left out.` : ''}`.trim()
    : 'Add dated records to see the monthly pattern.';

  // Not seen lately
  const missing = document.getElementById('analysisMissing');
  document.getElementById('anMissingNote').textContent = a.latest === null ? 'Needs dated records.'
    : a.missing.length ? `${anNum(a.missing.length)} species ${a.missing.length === 1 ? 'was' : 'were'} last recorded before ${a.latest}.`
    : `Nothing overdue: every species here has been recorded in ${a.latest} or is new.`;
  missing.innerHTML = a.missing.slice(0, 10).map(m =>
    `<li><div class="row"><span class="nm">${escapeHtml(m.name)}</span><span class="n">Last seen ${m.last}</span></div></li>`).join('');

  // Sites
  document.getElementById('analysisSiteRows').innerHTML = a.sites.length ? a.sites.slice(0, 12).map(s =>
    `<tr><th scope="row">${escapeHtml(s.name)}</th><td>${anNum(s.species.size)}</td><td>${anNum(s.records)}</td>` +
    `<td>${s.first === null ? '—' : s.first}</td><td>${s.last === null ? '—' : s.last}</td></tr>`).join('')
    : '<tr><td colspan="5">No sites recorded yet.</td></tr>';

  // Top species
  const top = a.top.slice(0, 8);
  document.getElementById('analysisTopSpecies').innerHTML = top.length ? top.map(([name, n], i) =>
    `<li><div class="row"><span class="nm">${escapeHtml(name)}</span><span class="n">${anNum(n)} record${n === 1 ? '' : 's'}</span></div>` +
    `<div class="bar"><i style="width:${Math.round(n / top[0][1] * 100)}%"></i></div></li>`).join('')
    : '<li class="dash-empty">No records yet.</li>';

  const dateNote = document.getElementById('analysisDateNote');
  dateNote.textContent = a.undated ? `${anNum(a.undated)} record${a.undated === 1 ? '' : 's'} have no readable date and are left out of the year and month figures.` : '';
  dateNote.hidden = !a.undated;
}

const adminMenuButton = document.getElementById('btnAdmin');
const adminMenuDivider = document.getElementById('adminMenuDivider');
const isAdmin = Boolean(auth && auth.user && auth.user.role === 'admin');
adminMenuButton.hidden = !isAdmin;
adminMenuDivider.hidden = !isAdmin;
const PAGE_TRIGGERS = 'nav button, #headerMenu #btnSites, #headerMenu #btnSpecies, #headerMenu [data-lists-section], #btnSettings, #btnAdmin';
function showPage(btn, event) {
  document.querySelectorAll(PAGE_TRIGGERS).forEach(b => {
    b.classList.remove('active');
    b.removeAttribute('aria-current');       // screen readers hear which page is showing
  });
  btn.classList.add('active');
  btn.setAttribute('aria-current', 'page');
  const pageId = btn.dataset.page || btn.id.replace('btn', 'page');
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.getElementById(pageId).classList.add('active');
  closeHeaderMenu();
  // A keyboard user lands on the new page's heading rather than staying on the menu.
  const heading = document.querySelector(`#${pageId} h2`);
  if (heading && event && event.detail === 0 && pageId !== 'pageAdd') {
    heading.setAttribute('tabindex', '-1');
    heading.focus();
  }
  if (pageId === 'pageAdmin') loadBackupStatus();
  if (pageId === 'pageAll') loadRecordsIfNeeded().then(renderAllRecords);
  if (pageId === 'pageAnalysis') { renderAnalysis(); loadRecordsIfNeeded().then(renderAnalysis); }
  if (pageId === 'pageSites') loadServerSites().then(renderSiteList).catch(() => {});
  if (pageId === 'pageLists') { renderMethodList(); renderReferenceList(); renderPresetList(); }
  if (pageId === 'pageSpecies') {
    // Every visit starts over: all sites, all years, all months, no search.
    speciesSite = ''; speciesYear = ''; speciesMonth = ''; speciesQuery = ''; speciesShown = 50;
    const speciesSearchEl = document.getElementById('speciesSearch');
    if (speciesSearchEl) speciesSearchEl.value = '';
    renderSpeciesPage();
    loadRecordsIfNeeded().then(renderSpeciesPage).catch(() => {});
  }
  if (pageId === 'pageAdd') loadRecordsIfNeeded().catch(() => {});
  if (pageId === 'pageAdd') setTimeout(() => {     // start typing straight away: vernacular name first
    const c = formControl('common').readOnly ? formControl('taxon') : formControl('common');
    if (!c.readOnly) c.focus();
  }, 0);
}
// Methods, references and presets live on the Lists page. The menu entries and the Settings
// chips open it at the card they name.
function scrollToListsCard(sectionId) {
  const card = document.getElementById(sectionId);
  if (!card) return;
  const heading = card.querySelector('h3');
  const calm = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
  card.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
}
function openLists(sectionId) {
  const menuButton = document.querySelector(`#headerMenu [data-lists-section="${sectionId}"]`);
  if (menuButton) showPage(menuButton, null);
  scrollToListsCard(sectionId);
}
document.querySelectorAll(PAGE_TRIGGERS).forEach(btn => {
  btn.onclick = event => {
    if (btn.dataset.listsSection) { showPage(btn, null); scrollToListsCard(btn.dataset.listsSection); return; }
    showPage(btn, event);
  };
});
document.querySelectorAll('#pageLists [data-lists-jump]').forEach(b => {
  b.onclick = () => scrollToListsCard(b.dataset.listsJump);
});

const adminState = { user: null, offset: 0, count: 0, limit: 50 };

// Asks for the 6-digit authenticator code in a proper dialog rather than window.prompt.
// Resolves to the code, or null if the admin cancels or presses Escape.
function askAdminCode() {
  return new Promise(resolve => {
    const overlay = document.getElementById('adminCodeModal');
    const form = document.getElementById('adminCodeForm');
    const input = document.getElementById('adminCodeInput');
    const error = document.getElementById('adminCodeError');
    const cancel = document.getElementById('adminCodeCancel');
    input.value = ''; error.textContent = '';
    overlay.hidden = false;
    input.focus();
    const finish = code => {
      overlay.hidden = true;
      form.onsubmit = null; cancel.onclick = null;
      resolve(code);
    };
    cancel.onclick = () => finish(null);
    form.onsubmit = event => {
      event.preventDefault();
      const code = input.value.trim();
      if (!/^\d{6}$/.test(code)) {
        error.textContent = 'Enter the 6-digit code from your authenticator app.';
        input.focus();
        return;
      }
      finish(code);
    };
  });
}
// Sensitive admin actions need a code from the authenticator app. The window lasts a few
// minutes, so a run of actions only asks once.
async function adminReconfirm() {
  const code = await askAdminCode();
  if (code === null) throw new Error('Action cancelled.');
  // authFetch, not fetch: if the access token has just expired this renews it instead of failing.
  const res = await authFetch('/api/auth/mfa/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not confirm that code.');
  if (data.access_token) {
    auth = { access_token: data.access_token, refresh_token: data.refresh_token, expires_at: data.expires_at, user: data.user };
    storeAuth(auth);
  }
  return true;
}
async function adminRequest(url, options = {}) {
  let response = await authFetch(url, options);
  let data = await response.json().catch(() => ({}));
  if (!response.ok && data.code === 'ADMIN_MFA_RECONFIRM_REQUIRED') {
    await adminReconfirm();
    response = await authFetch(url, options);
    data = await response.json().catch(() => ({}));
  }
  if (!response.ok) throw new Error(data.error || 'The admin request failed.');
  return data;
}
// The signed-in user's own MFA state and sessions.
async function loadMfaState() {
  const state = document.getElementById('mfaState');
  const enable = document.getElementById('mfaEnable');
  const disable = document.getElementById('mfaDisable');
  try {
    const data = await adminRequest('/api/auth/mfa');
    if (data.enrolled) {
      state.textContent = 'An authenticator app is on for this account.';
      enable.hidden = true;
      disable.hidden = auth.user.role !== 'admin';
      if (auth.user.role === 'admin') disable.title = 'Admin accounts must keep an authenticator app.';
    } else {
      state.textContent = auth.user.role === 'admin'
        ? 'No authenticator app yet. Set one up to open the admin panel.'
        : 'No authenticator app yet. Adding one makes your account much harder to break into.';
      enable.hidden = false;
      disable.hidden = true;
    }
  } catch (error) { state.textContent = error.message; }
}
async function loadSessions() {
  const list = document.getElementById('sessionList');
  const status = document.getElementById('sessionStatus');
  try {
    const data = await adminRequest('/api/auth/sessions');
    list.innerHTML = (data.sessions || []).map(session => {
      const seen = session.refreshed_at || session.created_at;
      const when = seen ? new Date(seen).toLocaleString() : 'unknown time';
      return `<div class="session-row" data-session="${escapeHtml(session.id)}">
        <div><p class="session-current">${session.current ? 'This device' : 'Signed-in device'}</p>
        <p class="session-agent">${escapeHtml(session.user_agent || 'Unknown browser')}</p>
        <p class="subtle">Last active ${escapeHtml(when)}${session.aal === 'aal2' ? ' · authenticator used' : ''}</p></div>
        ${session.current ? '' : '<button type="button" class="btn-secondary" data-session-revoke="1">Sign out</button>'}
      </div>`;
    }).join('') || '<p class="subtle">No active sessions found.</p>';
    list.onclick = async event => {
      const button = event.target.closest('[data-session-revoke]');
      const row = button && button.closest('[data-session]');
      if (!button || !row) return;
      if (!window.confirm('Sign that device out?')) return;
      button.disabled = true;
      try {
        await adminRequest('/api/auth/sessions/revoke', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: row.dataset.session })
        });
        flash(status, 'That device has been signed out.');
        await loadSessions();
      } catch (error) { flash(status, error.message, true); }
      finally { button.disabled = false; }
    };
    flash(status, `${(data.sessions || []).length} active session${(data.sessions || []).length === 1 ? '' : 's'}.`);
  } catch (error) { flash(status, error.message, true); }
}
function renderAdminUsers(users) {
  const target = document.getElementById('adminUsers');
  target.innerHTML = users.map(user => {
    const self = user.id === auth.user.id;
    const standardAccount = user.role === 'user' && !self;
    const deletionDate = user.deletion_requested_at
      ? new Date(new Date(user.deletion_requested_at).getTime() + ACCOUNT_RECOVERY_MS).toLocaleDateString()
      : '';
    const state = user.deletion_requested_at
      ? `Deletion scheduled; recovery ends ${escapeHtml(deletionDate)}.`
      : user.suspended_at
        ? `Suspended${user.suspension_reason ? ': ' + escapeHtml(user.suspension_reason) : ''}.`
        : user.role === 'admin' ? 'Administrator account.' : 'Active account.';
    return `<article class="admin-user" data-admin-user="${escapeHtml(user.id)}">
      <div><strong>${escapeHtml(user.username || 'Unnamed account')}</strong><span class="admin-user-id">${escapeHtml(user.id)}</span><p class="subtle">${state}</p></div>
      <div class="set-actions">
        ${!self ? '<button type="button" class="btn-secondary" data-admin-action="view">View records</button>' : ''}
        ${!self ? '<button type="button" class="btn-secondary" data-admin-action="sessions">Sessions</button>' : ''}
        ${standardAccount ? `<button type="button" class="btn-secondary" data-admin-action="${user.suspended_at ? 'reactivate' : 'suspend'}">${user.suspended_at ? 'Reactivate' : 'Suspend'}</button>` : ''}
        ${standardAccount ? '<button type="button" class="btn-secondary" data-admin-action="promote">Make admin</button>' : ''}
        ${user.role === 'admin' && !self ? '<button type="button" class="btn-secondary" data-admin-action="demote">Remove admin</button>' : ''}
        ${!self && !user.deletion_requested_at ? '<button type="button" class="btn-secondary" data-admin-action="reset">Send password reset</button>' : ''}
        ${!self && !user.deletion_requested_at ? '<button type="button" class="btn-secondary" data-admin-action="temp-password">Set temporary password</button>' : ''}
        ${!self && !user.deletion_requested_at ? `<button type="button" class="btn-danger" data-admin-action="delete">${user.role === 'admin' ? 'Delete admin account' : 'Schedule deletion'}</button>` : ''}
        ${self ? '<span class="subtle">This is you</span>' : ''}
      </div>
    </article>`;
  }).join('');
  if (!users.length) target.innerHTML = '<p class="subtle">No matching accounts.</p>';
}
async function loadBackupStatus() {
  const state = document.getElementById('adminBackupState');
  const list = document.getElementById('adminBackupList');
  if (!state || !list) return;
  try {
    const data = await adminRequest('/api/admin/backups');
    state.dataset.state = data.state;
    state.textContent = data.message || 'Backups are up to date, and the newest one has been through a restore check.';
    const when = iso => iso ? new Date(iso).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '';
    const size = n => Number(n) > 0 ? (Number(n) / 1048576).toFixed(1) + ' MB' : '';
    list.innerHTML = [
      data.dump ? `<li><span>Newest backup: ${escapeHtml(data.dump.file_name || 'unnamed dump')} ${escapeHtml(size(data.dump.bytes))}</span><span>${escapeHtml(when(data.dump.created_at))}</span></li>` : '',
      data.restore ? `<li><span>Last restore check: ${data.restore.ok ? 'passed' : 'failed'} (${Number(data.restore.tables_checked) || 0} tables)</span><span>${escapeHtml(when(data.restore.created_at))}</span></li>` : ''
    ].join('');
  } catch (error) {
    state.dataset.state = 'failed';
    state.textContent = error.message;
    list.innerHTML = '';
  }
}
async function searchAdminAccounts() {
  const query = document.getElementById('adminUserQuery').value.trim();
  const status = document.getElementById('adminSearchStatus');
  const button = document.getElementById('adminSearchButton');
  if (!query) { flash(status, 'Enter a username or account ID.', true); return; }
  button.disabled = true; flash(status, 'Searching...');
  try {
    const data = await adminRequest('/api/admin/users?q=' + encodeURIComponent(query));
    renderAdminUsers(data.users || []);
    document.getElementById('adminRecordsPanel').hidden = true;
    flash(status, `${(data.users || []).length} account${data.users && data.users.length === 1 ? '' : 's'} found.`);
  } catch (error) {
    flash(status, error.message, true);
  } finally {
    button.disabled = false;
  }
}
async function loadAdminRecords(offset = 0) {
  const user = adminState.user;
  if (!user) return;
  const status = document.getElementById('adminRecordStatus');
  const list = document.getElementById('adminRecordList');
  const panel = document.getElementById('adminRecordsPanel');
  panel.hidden = false;
  list.innerHTML = '';
  flash(status, 'Loading records...');
  try {
    const data = await adminRequest(`/api/admin/users/${encodeURIComponent(user.id)}/records?offset=${offset}&limit=${adminState.limit}`);
    adminState.offset = data.offset;
    adminState.count = data.count;
    document.getElementById('adminRecordsHeading').textContent = `Records for ${user.username || 'account'}`;
    document.getElementById('adminViewingName').textContent = user.username || user.id;
    document.getElementById('adminRecordSummary').textContent = `${data.count.toLocaleString()} active records.`;
    const fields = [
      ['Date', 'date'], ['Taxon', 'taxon'], ['Common name', 'common'], ['Code', 'code'],
      ['Site', 'location'], ['Grid reference', 'grid_reference'], ['Vice county', 'vice_county'],
      ['Quantity', 'quantity'], ['Life stage', 'stage'], ['Status', 'status'], ['Sex', 'sex'],
      ['Recorder', 'recorder'], ['Determiner', 'determiner'], ['Method', 'method'],
      ['Reference', 'reference'], ['Notes', 'comment'], ['Source', 'source'], ['Group', 'record_group']
    ];
    list.innerHTML = (data.records || []).map(record => {
      const title = [record.date, record.taxon || record.common || 'Unnamed record', record.location].filter(Boolean).join(' · ');
      const details = fields.filter(([, key]) => record[key] !== null && record[key] !== undefined && String(record[key]) !== '')
        .map(([label, key]) => `<dt>${label}</dt><dd>${escapeHtml(record[key])}</dd>`).join('');
      return `<details class="admin-record"><summary>${escapeHtml(title)}</summary><dl>${details}</dl></details>`;
    }).join('');
    if (!data.records || !data.records.length) list.innerHTML = '<p class="subtle">No active records on this page.</p>';
    document.getElementById('adminRecordsPrevious').disabled = offset <= 0;
    document.getElementById('adminRecordsNext').disabled = offset + (data.records || []).length >= data.count;
    flash(status, data.records && data.records.length ? `Showing ${offset + 1}-${offset + data.records.length} of ${data.count}.` : 'No records to show.');
  } catch (error) {
    flash(status, error.message, true);
  }
}
if (isAdmin) {
  document.getElementById('adminUserSearchForm').addEventListener('submit', event => {
    event.preventDefault();
    void searchAdminAccounts();
  });
  document.getElementById('adminCreateForm').addEventListener('submit', async event => {
    event.preventDefault();
    const status = document.getElementById('adminCreateStatus');
    const button = document.getElementById('adminCreateSubmit');
    const email = document.getElementById('adminNewEmail').value.trim();
    const username = document.getElementById('adminNewUsername').value.trim();
    const password = document.getElementById('adminNewPassword').value;
    button.disabled = true;
    flash(status, 'Creating the account...');
    try {
      const result = await adminRequest('/api/admin/users', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, username, password })
      });
      document.getElementById('adminCreateForm').reset();
      flash(status, `Account "${result.user.username}" created. Give them the email address and the temporary password yourself; they will choose their own password when they first sign in.`);
    } catch (error) {
      flash(status, error.message, true);
    } finally {
      button.disabled = false;
    }
  });
  document.getElementById('adminUsers').addEventListener('click', async event => {
    const button = event.target.closest('[data-admin-action]');
    const row = button && button.closest('[data-admin-user]');
    if (!button || !row) return;
    const userId = row.dataset.adminUser;
    const action = button.dataset.adminAction;
    const query = document.getElementById('adminUserQuery').value.trim();
    if (action === 'view') {
      adminState.user = { id: userId, username: row.querySelector('strong').textContent };
      await loadAdminRecords(0);
      return;
    }
    if (action === 'suspend') {
      const reason = window.prompt('Enter a brief reason for suspension. Do not include personal or sensitive information.');
      if (reason === null) return;
      if (!reason.trim()) { flash(document.getElementById('adminSearchStatus'), 'A brief reason is required.', true); return; }
      button.disabled = true;
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/suspension`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ suspended: true, reason })
        });
        flash(document.getElementById('adminSearchStatus'), 'Account suspended.');
        document.getElementById('adminUserQuery').value = query;
        await searchAdminAccounts();
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
      return;
    }
    if (action === 'reactivate') {
      if (!window.confirm('Reactivate this account?')) return;
      button.disabled = true;
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/suspension`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ suspended: false })
        });
        flash(document.getElementById('adminSearchStatus'), 'Account reactivated.');
        await searchAdminAccounts();
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
      return;
    }
    if (action === 'sessions') {
      flash(document.getElementById('adminSearchStatus'), 'Loading sessions...');
      try {
        const data = await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/sessions`);
        const sessions = data.sessions || [];
        if (!sessions.length) { flash(document.getElementById('adminSearchStatus'), 'That account has no active sessions.'); return; }
        const answer = window.confirm(`That account has ${sessions.length} active session(s). Sign out all of them now?`);
        if (!answer) { flash(document.getElementById('adminSearchStatus'), 'Sessions left unchanged.'); return; }
        button.disabled = true;
        const result = await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/sessions/revoke`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
        });
        flash(document.getElementById('adminSearchStatus'), `Signed out ${result.revoked} session(s).`);
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
      return;
    }
    if (action === 'promote' || action === 'demote') {
      const makingAdmin = action === 'promote';
      const question = makingAdmin
        ? 'Give this account full admin access? It will need an authenticator app at next sign-in.'
        : 'Remove admin access from this account? Their sessions stay signed in but without admin rights.';
      if (!window.confirm(question)) return;
      button.disabled = true;
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: makingAdmin ? 'admin' : 'user' })
        });
        flash(document.getElementById('adminSearchStatus'), makingAdmin ? 'Account is now an admin.' : 'Admin access removed.');
        await searchAdminAccounts();
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
      return;
    }
    if (action === 'temp-password') {
      const pw = window.prompt('Enter a new temporary password (at least 8 characters). Their existing sessions will be signed out, and they will choose their own password at next sign-in.');
      if (pw === null) return;
      if (pw.length < 8) { flash(document.getElementById('adminSearchStatus'), 'The temporary password must be at least 8 characters.', true); return; }
      button.disabled = true;
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/temporary-password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: pw }) });
        flash(document.getElementById('adminSearchStatus'), 'Temporary password set. Pass it on yourself; they will choose their own password when they next sign in.');
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
      return;
    }
    if (action === 'reset') {
      if (!window.confirm('Send this account a password reset email? You will never see the new password.')) return;
      button.disabled = true;
      try {
        const result = await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/password-reset`, { method: 'POST' });
        const notSent = result.reason === 'no_email' ? 'No email address on that account.'
          : result.reason === 'throttled' ? 'The email service is limiting how often messages can be sent. No reset email went out; try again later.'
          : 'The reset email could not be sent. Please try again later.';
        flash(document.getElementById('adminSearchStatus'), result.sent ? 'Reset email sent.' : notSent, !result.sent);
        await searchAdminAccounts();
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
      return;
    }
    if (action === 'delete') {
      const targetIsAdmin = Boolean(button.closest('[data-admin-user]').querySelector('[data-admin-action="demote"]'));
      const message = targetIsAdmin
        ? 'Delete this admin account? Admin rights and all sessions are removed immediately, then the account and its records are kept 30 days before permanent deletion.'
        : 'Schedule this account and its records for deletion? They are kept 30 days and the owner can recover them by signing in.';
      if (!window.confirm(message)) return;
      button.disabled = true;
      try {
        await adminRequest(`/api/admin/users/${encodeURIComponent(userId)}/delete`, { method: 'POST' });
        flash(document.getElementById('adminSearchStatus'), 'Account deletion scheduled; recoverable for 30 days.');
        document.getElementById('adminRecordsPanel').hidden = true;
        await searchAdminAccounts();
      } catch (error) { flash(document.getElementById('adminSearchStatus'), error.message, true); }
      finally { button.disabled = false; }
    }
  });
  document.getElementById('adminViewingExit').onclick = () => {
    adminState.user = null;
    document.getElementById('adminRecordsPanel').hidden = true;
    document.getElementById('adminRecordList').innerHTML = '';
  };
  document.getElementById('adminRecordsPrevious').onclick = () => loadAdminRecords(Math.max(0, adminState.offset - adminState.limit));
  document.getElementById('adminRecordsNext').onclick = () => loadAdminRecords(adminState.offset + adminState.limit);
  document.getElementById('adminExportRecords').onclick = async event => {
    const button = event.currentTarget;
    if (!adminState.user) return;
    button.disabled = true;
    const status = document.getElementById('adminRecordStatus');
    flash(status, 'Preparing record export...');
    try {
      const data = await adminRequest(`/api/admin/users/${encodeURIComponent(adminState.user.id)}/export`);
      if (!data.records || !data.records.length) { flash(status, 'This account has no active records to download.', true); return; }
      await downloadRows(data.records, false, 'adminRecordStatus');
    } catch (error) {
      flash(status, error.message, true);
    } finally { button.disabled = false; }
  };
}

// ========== ADD RECORD FORM ==========
const addForm = document.getElementById('addForm');
const LOCK_KEY = NS + 'locks';
let locked = {};                             // { fieldName: lockedValue }. Kept only while this page stays open
try { localStorage.removeItem(LOCK_KEY); } catch {}   // locks from an older version never survive a refresh / new tab
let siteAutoLocked = false;                  // true while site/grid/VC are locked because a saved site is chosen
const formControl = name => addForm.elements.namedItem(name);

function setRecordEditMode(editing) {
  document.getElementById('addHeading').textContent = editing ? 'Edit biological record' : 'New biological record';
  addForm.querySelector('button[type="submit"]').textContent = editing ? 'Save changes' : 'Save record';
  document.getElementById('btnClearForm').hidden = editing;
  document.getElementById('btnCancelEdit').hidden = !editing;
  // Recorder and determiner are required on a new record. When editing a record that was
  // imported without one, it stays optional: otherwise the browser would block the save
  // and the only way through would be to invent a name.
  const original = editingRecordId === null ? null
    : allRecords.find(r => String(r.id) === String(editingRecordId));
  for (const name of ['recorder', 'determiner']) {
    formControl(name).required = !(original && !String(original[name] || '').trim());
  }
}

function startEditRecord(id) {
  const record = allRecords.find(r => String(r.id) === String(id));
  if (!record) {
    toast('That record is no longer available. Reload your records and try again.', { type: 'error' });
    return;
  }
  addForm.reset();
  editingRecordId = String(record.id);
  editingRecordVersion = Number.isInteger(record.version) ? record.version : null;
  locked = {};
  siteAutoLocked = false;
  setGroup(record.record_group || 'Moths');
  for (const field of addForm.elements) {
    if (!field.name || field.name === 'record_group' || record[field.name] === undefined || record[field.name] === null) continue;
    field.value = String(record[field.name]);
  }
  document.getElementById('datePicker').value = '';
  resetAutofillState();
  fillMissingSpeciesFields();
  applyLockUI();
  refreshSpeciesLinks();
  setRecordEditMode(true);
  clearAddErrors();
  document.getElementById('addStatus').textContent = '';
  document.getElementById('btnAdd').click();
  formControl('taxon').focus();
}

// Some imported records hold a name but no recording code or vernacular name. On opening such
// a record, look the name up in the species reference and fill only the boxes that are empty.
// Nothing already in the form is replaced, and the name itself is never changed.
async function fillMissingSpeciesFields() {
  const taxon = formControl('taxon').value.trim();
  const common = formControl('common').value.trim();
  const code = formControl('code').value.trim();
  if ((taxon && code && common) || (!taxon && !common)) return;
  const idAtStart = editingRecordId, seq = lookupSeq;
  try {
    const res = await authFetch('/api/species-search?q=' + encodeURIComponent(taxon || common) +
      '&group=' + encodeURIComponent(formControl('record_group').value));
    if (!res.ok || editingRecordId !== idAtStart || lookupSeq !== seq) return;   // form moved on
    const rows = await res.json();
    const lc = v => String(v || '').toLowerCase();
    const hit = (Array.isArray(rows) ? rows : []).find(r =>
      (taxon && lc(r.taxon) === lc(taxon)) || (!taxon && lc(r.vernacular) === lc(common)));
    if (!hit) return;
    if (isFree('code') && !formControl('code').value.trim() && hit.code) {
      formControl('code').value = hit.code; autoFilled.code = hit.code;
    }
    if (isFree('common') && !formControl('common').value.trim() && hit.vernacular) {
      formControl('common').value = hit.vernacular; autoFilled.common = hit.vernacular;
    }
  } catch { /* the boxes simply stay as they are */ }
}

document.getElementById('btnCancelEdit').onclick = () => {
  editingRecordId = null;
  editingRecordVersion = null;
  addForm.reset();
  setRecordEditMode(false);
  document.getElementById('btnAll').click();
};

const lockIcon = on => on
  ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>'
  : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 7.5-2"/></svg>';

function applyLockUI() {
  document.querySelectorAll('#addForm .lock-btn').forEach(btn => {
    const name = btn.dataset.name;
    const on = Object.prototype.hasOwnProperty.call(locked, name);
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Locked: cannot be edited and kept after saving. Click to unlock' : 'Click to lock: keep this value after saving';
    btn.innerHTML = lockIcon(on);
    const ctl = formControl(name);
    if (ctl) { ctl.classList.toggle('locked', on); ctl.readOnly = on; if (ctl.tagName === 'SELECT') ctl.disabled = on; }   // locked = cannot be edited
    btn.disabled = siteAutoLocked && (name === 'grid_reference' || name === 'vice_county');
  });
  // the date shortcuts must not change a locked date either
  const dateLocked = Object.prototype.hasOwnProperty.call(locked, 'date');
  document.querySelectorAll('.chip[data-date]').forEach(c => { c.disabled = dateLocked; });
  const cal = document.getElementById('calBtn');
  if (cal) cal.disabled = dateLocked;
}

function toggleLock(name) {
  if (Object.prototype.hasOwnProperty.call(locked, name)) delete locked[name];
  else locked[name] = formControl(name).value;
  // unlocking the site releases the grid reference and vice county too (values are kept)
  if (name === 'location' && siteAutoLocked && !Object.prototype.hasOwnProperty.call(locked, 'location')) {
    // the site is being changed, so the old site's grid reference and vice county no longer apply
    delete locked.grid_reference; delete locked.vice_county;
    formControl('grid_reference').value = ''; formControl('vice_county').value = '';
    siteAutoLocked = false;
  }
  applyLockUI();
  // locking a site that is in your saved list locks its grid reference and vice county too
  if (name === 'location' && Object.prototype.hasOwnProperty.call(locked, 'location') && !siteAutoLocked) syncSiteLock();
}

// A box is "valid" for locking when it has a value that makes sense for that box
function isValidForLock(name) {
  const ctl = formControl(name);
  if (!ctl) return false;
  const v = String(ctl.value ?? '').trim();
  if (!v) return false;
  if (name === 'date') { const p = parseDateParts(v); return !!(p && p.d && p.m && p.y); }
  if (name === 'grid_reference') return OS_GRID_RE.test(v.replace(/\s+/g, '').toUpperCase());
  if (name === 'quantity') return /^\d+$/.test(v);
  return true;
}
function lockAllValid() {
  let n = 0;
  document.querySelectorAll('#addForm .lock-btn').forEach(btn => {
    const name = btn.dataset.name;
    if (name === 'quantity') return;   // Lock all never locks the quantity
    if (Object.prototype.hasOwnProperty.call(locked, name)) return;
    // notes lock even when empty; every other box needs a valid value (the determiner is mandatory, so an empty one is not locked)
    if (name !== 'comment' && !isValidForLock(name)) return;
    locked[name] = formControl(name).value;
    n++;
  });
  applyLockUI();
  const status = document.getElementById('addStatus');
  status.textContent = n ? `Locked ${n} box${n === 1 ? '' : 'es'}. Click a padlock to unlock one, or Unlock all.`
                         : 'Nothing new to lock: fill in some boxes first (a date needs day, month and year).';
  status.className = 'status';
}
function unlockAll() {
  Object.keys(locked).forEach(n => delete locked[n]);
  siteAutoLocked = false;
  applyLockUI();
  const status = document.getElementById('addStatus');
  status.textContent = 'All boxes unlocked (their values are kept).';
  status.className = 'status';
}
document.getElementById('btnLockAll').onclick = lockAllValid;
document.getElementById('btnUnlockAll').onclick = unlockAll;

// put a padlock button beside every field label
document.querySelectorAll('#addForm .field').forEach(field => {
  const ctl = field.querySelector('input[name], textarea[name], select[name]');
  const label = field.querySelector('label');
  if (!ctl || !label || field.dataset.nolock) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'lock-btn';
  btn.dataset.name = ctl.name;
  btn.onclick = () => toggleLock(ctl.name);
  let row = label.parentElement.classList.contains('label-row') ? label.parentElement : null;
  if (!row) {
    row = document.createElement('div');
    row.className = 'label-row';
    label.before(row);
    row.appendChild(label);
  }
  (row.querySelector('.chips') || row).appendChild(btn);
});

// keep the remembered value of a locked field up to date as you type
addForm.addEventListener('input', (e) => {
  const name = e.target.name;
  if (name && Object.prototype.hasOwnProperty.call(locked, name)) {
    locked[name] = e.target.value;
  }
});

// Clear form: unlock every box and put every box back to its starting value
addForm.addEventListener('reset', () => {
  editingRecordId = null;
  editingRecordVersion = null;
  setRecordEditMode(false);
  Object.keys(locked).forEach(n => delete locked[n]);
  siteAutoLocked = false;
  presetSite = null;
  lastSite = '';
  vcByHand = false; setMsg(vcMsg, '');
  resetAutofillState();
  closeSuggest();
  clearAddErrors();
  document.getElementById('addStatus').textContent = '';
  setTimeout(() => { applyLockUI(); refreshSpeciesLinks(); }, 0);   // after the browser has reset the values
});
// Save: empty every box that isn't locked, including ones that start with a default (stage, method, sex).
// Locked boxes keep their value for the next record. (Clear form still puts the defaults back.)
function clearUnlockedFields() {
  presetSite = null;
  vcByHand = false; setMsg(vcMsg, '');
  [...addForm.elements].forEach(el => {
    if (!el.name || el.name === 'record_group' || Object.prototype.hasOwnProperty.call(locked, el.name)) return;
    if (el.tagName === 'SELECT') { el.selectedIndex = Math.max(0, [...el.options].findIndex(o => o.defaultSelected)); return; }   // dropdowns go back to Not recorded
    el.value = '';
  });
  document.getElementById('datePicker').value = '';
  resetAutofillState();
  closeSuggest();
  if (typeof applyDefaults === 'function') applyDefaults();
  refreshSpeciesLinks();
}

applyLockUI();

// ========== SITES ==========
const SITES_KEY = NS + 'sites';
let sites = loadJSON(SITES_KEY, {});   // { "Back garden, Ware": { grid: "TL345142", vc: "VC20 Hertfordshire" } }
let sitesLoadPromise = null, sitesLoaded = false;
function siteFromServer(site) {
  return {
    id: site.id,
    grid: site.grid_reference || '',
    vc: site.vice_county || '',
    latitude: site.latitude,
    longitude: site.longitude
  };
}
async function siteRequest(path, method, body) {
  const options = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) options.body = JSON.stringify(body);
  const response = await authFetch(path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Server error: ${response.status}`);
  return data;
}
async function mergeBrowserSites() {
  const localSites = sites;
  const entries = Object.entries(localSites).map(([name, site]) => {
    const grid = String(site.grid || '').replace(/\s+/g, '').toUpperCase();
    const point = gridRefToLatLon(grid);
    return {
      name,
      grid_reference: grid,
      vice_county: site.vc || '',
      latitude: point ? point.lat : null,
      longitude: point ? point.lng : null
    };
  });
  const result = await siteRequest('/api/sites/sync', 'POST', { sites: entries });
  const merged = {};
  (result.sites || []).forEach(site => { merged[site.name] = siteFromServer(site); });
  const conflicts = new Set((result.conflicts || []).map(name => name.toLowerCase()));
  const invalid = new Set((result.invalid || []).map(name => name.toLowerCase()));
  if (conflicts.size) saveJSON(SITES_KEY + ':legacy', localSites);
  entries.forEach(site => {
    const key = site.name.toLowerCase();
    const existing = Object.keys(merged).find(name => name.toLowerCase() === key);
    if (conflicts.has(key) && existing) {
      const base = `${site.name} (browser copy)`.slice(0, 120);
      let copyName = base, suffix = 2;
      while (Object.keys(merged).some(name => name.toLowerCase() === copyName.toLowerCase())) {
        copyName = `${base.slice(0, 115)} ${suffix++}`;
      }
      merged[copyName] = { grid: site.grid_reference, vc: site.vice_county, localOnly: true };
    } else if (invalid.has(key) && !existing) {
      merged[site.name] = { grid: site.grid_reference, vc: site.vice_county, localOnly: true };
    }
  });
  sites = merged;
  saveJSON(SITES_KEY, sites);
  sitesLoaded = true;
  const status = document.getElementById('siteSyncStatus');
  if (conflicts.size || invalid.size) {
    status.textContent = [
      conflicts.size ? `${conflicts.size} local site name${conflicts.size === 1 ? '' : 's'} conflicted with account sites; both versions are kept, with the local copy listed separately.` : '',
      invalid.size ? `${invalid.size} local site${invalid.size === 1 ? '' : 's'} could not be uploaded and remain browser-only.` : ''
    ].filter(Boolean).join(' ');
    status.className = 'status error';
  } else {
    status.textContent = 'Sites are synced to your account.';
    status.className = 'status success';
  }
  renderSiteList();
  renderSiteOptions();
  updateDashboard();
  return true;
}
function loadServerSites() {
  if (!sitesLoadPromise) {
    sitesLoadPromise = mergeBrowserSites().catch(error => {
      const status = document.getElementById('siteSyncStatus');
      status.textContent = 'Could not sync account sites: ' + error.message + ' Your browser copy is unchanged.';
      status.className = 'status error';
      return false;
    }).then(result => {
      if (!result) sitesLoadPromise = null;
      return result;
    });
  }
  return sitesLoadPromise;
}

function renderSiteOptions() {
  const dl = document.getElementById('dl-site');
  const names = new Set(Object.keys(sites));
  allRecords.forEach(r => { if (r.location) names.add(r.location); });
  dl.innerHTML = [...names].sort().map(v => `<option value="${escapeHtml(v)}">`).join('');
  renderMultiFilterOptions(MULTI_FILTERS.find(filter => filter.field === 'location'));
}
const SITE_SORTS = {
  name:  { label: 'Site name', type: 'text' },
  grid:  { label: 'Grid reference', type: 'text' },
  vc:    { label: 'Vice county', type: 'text' },
  count: { label: 'Records', type: 'number' }
};
let siteSort = loadJSON(NS + 'siteSort', { field: 'name', dir: 'asc' });
let siteQuery = '';
// How many of your records belong to each site: the ones linked to the site entry, plus older
// records saved before sites were stored, which are matched on the place name they carry.
function siteRecordCounts() {
  const counts = new Map();
  if (!recordsLoaded) return null;
  allRecords.forEach(r => {
    const key = r.site_id ? 'id:' + r.site_id : String(r.location || '').trim().toLowerCase();
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  });
  return counts;
}
function siteRecordCount(name, counts = siteRecordCounts()) {
  if (!counts) return null;
  const site = sites[name] || {};
  return (site.id ? counts.get('id:' + site.id) || 0 : 0) + (counts.get(String(name || '').trim().toLowerCase()) || 0);
}
// Records keep their own copy of the place name and grid reference, so a site change never edits them.
// This sentence says that plainly, and how many records are affected.
function siteKeepSentence(count) {
  if (count === null) return 'Any records you have already saved keep the place name and grid reference they were recorded with.';
  if (count === 0) return 'No records use this site yet.';
  if (count === 1) return '1 record you have already saved keeps the place name and grid reference it was recorded with.';
  return `${count.toLocaleString()} records you have already saved keep the place names and grid references they were recorded with.`;
}
function renderSiteList() {
  const tbody = document.getElementById('siteList');
  if (!tbody) return;
  const counts = siteRecordCounts();
  const q = siteQuery.trim().toLowerCase();
  const rows = Object.entries(sites).map(([name, s]) => ({
    name,
    s,
    grid: s.grid || '',
    vc: s.vc || '',
    count: recordsLoaded ? siteRecordCount(name, counts) : null
  })).filter(row => !q || [row.name, row.grid, row.vc].some(v => String(v).toLowerCase().includes(q)));
  rows.sort((a, b) => {
    const type = SITE_SORTS[siteSort.field] ? SITE_SORTS[siteSort.field].type : 'text';
    const c = type === 'number'
      ? (a.count || 0) - (b.count || 0)
      : String(a[siteSort.field] || '').localeCompare(String(b[siteSort.field] || ''), 'en-GB', { sensitivity: 'base', numeric: true });
    const sign = siteSort.dir === 'desc' ? -1 : 1;
    return sign * (c || a.name.localeCompare(b.name, 'en-GB'));
  });
  tbody.innerHTML = rows.length ? rows.map(({ name, s, grid, vc, count }) => {
    const coords = Number.isFinite(s.latitude) && Number.isFinite(s.longitude)
      ? `${s.latitude.toFixed(4)}, ${s.longitude.toFixed(4)}`
      : 'Not set';
    const shown = count === null ? 'Loading' : count.toLocaleString();
    return `<tr${s.localOnly ? ' class="local-only"' : ''}>` +
      `<td data-label="Site"><strong>${escapeHtml(name)}</strong>${s.localOnly ? ' <em>(browser-only)</em>' : ''}</td>` +
      `<td data-label="Grid reference">${escapeHtml(grid || 'Not set')}</td>` +
      `<td data-label="Vice county">${escapeHtml(vc || 'Not set')}</td>` +
      `<td data-label="Coordinates" class="c-coords">${escapeHtml(coords)}</td>` +
      `<td data-label="Records" class="c-count">${shown}</td>` +
      `<td data-label="Actions" class="c-actions"><button type="button" class="row-edit" data-edit="${escapeHtml(name)}">Edit</button><button type="button" class="row-del" data-site="${escapeHtml(name)}">Remove</button></td>` +
      `</tr>`;
  }).join('') : '<tr><td colspan="6" class="empty">No sites saved yet. Add one above, and it will fill in the grid reference and vice county next time you use it.</td></tr>';
  tbody.querySelectorAll('button[data-edit]').forEach(btn => { btn.onclick = () => startEditSite(btn.dataset.edit); });
  tbody.querySelectorAll('button[data-site]').forEach(btn => {
    btn.onclick = async () => {
      const name = btn.dataset.site;
      const site = sites[name];
      const keeps = siteKeepSentence(siteRecordCount(name));
      if (!window.confirm(`Remove “${name}” from your saved sites?\n\n${keeps} Nothing else changes.`)) return;
      btn.disabled = true;
      try {
        if (site && site.id) await siteRequest('/api/sites/' + encodeURIComponent(site.id), 'DELETE');
        delete sites[name];
        saveJSON(SITES_KEY, sites);
        if (editingSite === name) resetSiteForm();
        renderSiteList(); renderSiteOptions(); syncSiteLock();
        document.getElementById('siteSaveStatus').textContent = 'Site removed.';
        document.getElementById('siteSaveStatus').className = 'status success';
      } catch (error) {
        document.getElementById('siteSaveStatus').textContent = 'Could not remove the site: ' + error.message;
        document.getElementById('siteSaveStatus').className = 'status error';
        btn.disabled = false;
      }
    };
  });
  const fieldEl = document.getElementById('siteSortField');
  if (fieldEl) {
    fieldEl.value = siteSort.field;
    const type = (SITE_SORTS[siteSort.field] || SITE_SORTS.name).type;
    document.getElementById('siteSortDir').textContent = type === 'number'
      ? (siteSort.dir === 'asc' ? 'Low to high' : 'High to low')
      : (siteSort.dir === 'asc' ? 'A to Z' : 'Z to A');
  }
  const searchEl = document.getElementById('siteSearch');
  if (searchEl && searchEl.dataset.wired !== 'yes') {
    searchEl.dataset.wired = 'yes';
    searchEl.oninput = () => { siteQuery = searchEl.value; renderSiteList(); };
  }
}
{
  const fieldEl = document.getElementById('siteSortField');
  fieldEl.innerHTML = Object.entries(SITE_SORTS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  fieldEl.onchange = () => {
    siteSort = { field: fieldEl.value, dir: (SITE_SORTS[fieldEl.value] || {}).type === 'number' ? 'desc' : 'asc' };
    saveJSON(NS + 'siteSort', siteSort);
    renderSiteList();
  };
  document.getElementById('siteSortDir').onclick = () => {
    siteSort.dir = siteSort.dir === 'asc' ? 'desc' : 'asc';
    saveJSON(NS + 'siteSort', siteSort);
    renderSiteList();
  };
}
// Editing: Edit loads a saved site into the boxes above; "Save changes" stores it (a new name renames the site).
let editingSite = null, editingGrid = '';
function resetSiteForm() {
  editingSite = null; editingGrid = '';
  document.getElementById('site-name').value = '';
  siteGridInput.value = ''; siteVcInput.value = ''; siteVcAuto = true;
  setMsg(siteGridMsg, ''); setMsg(siteVcMsg, '');
  document.getElementById('btnAddSite').textContent = 'Add / update site';
  document.getElementById('btnCancelSiteEdit').hidden = true;
}
function startEditSite(name) {
  const s = sites[name]; if (!s) return;
  editingSite = name; editingGrid = (s.grid || '').trim();
  document.getElementById('site-name').value = name;
  siteGridInput.value = s.grid || ''; siteVcInput.value = s.vc || '';
  siteVcAuto = false;   // keep the saved vice county unless the grid reference is changed
  setMsg(siteGridMsg, ''); setMsg(siteVcMsg, '');
  document.getElementById('btnAddSite').textContent = 'Save changes';
  document.getElementById('btnCancelSiteEdit').hidden = false;
  document.getElementById('site-name').focus();
  const editor = document.querySelector('.site-editor');
  if (editor) editor.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
document.getElementById('btnCancelSiteEdit').onclick = resetSiteForm;
document.getElementById('btnSitesFromRecords').onclick = async event => {
  const button = event.currentTarget;
  const status = document.getElementById('siteSaveStatus');
  button.disabled = true;
  status.className = 'status';
  status.textContent = 'Looking through your records\u2026';
  try {
    const result = await siteRequest('/api/sites/from-records', 'POST', {});
    const created = Number(result.created) || 0;
    const already = Number(result.already) || 0;
    status.className = 'status success';
    status.textContent = created
      ? `${created} site${created === 1 ? '' : 's'} saved from your records. ${already ? `${already} place name${already === 1 ? ' was' : 's were'} already saved.` : ''}`
      : (already ? 'Every place name in your records is already a saved site.' : 'No place names found in your records yet.');
    if (created) { await loadServerSites(); renderSiteList(); }
  } catch (err) {
    status.className = 'status error';
    status.textContent = err.message;
  } finally {
    button.disabled = false;
  }
};

document.getElementById('btnManageSites').onclick = async () => {
  document.getElementById('btnSites').click();
  closeHeaderMenu();
  if (!sitesLoaded) await loadServerSites();
  renderSiteList();
};
// ========== GRID REFERENCE CONVERTER ==========
// Accepts an OS grid reference (left alone), a Google Maps link or "lat, long", and turns it into an
// Ordnance Survey National Grid reference. It also finds the vice county for the location.
const GRID_FIGURES = 6;   // total digits: 6 = 100 m square (TL345142), 8 = 10 m, 10 = 1 m
const OS_GRID_RE = /^[A-Z]{2}(\d\d|\d{4}|\d{6}|\d{8}|\d{10})$/;

function latLonToGridRef(latDeg, lonDeg, figures) {
  // The OS grid only covers Great Britain. Reject Ireland, France etc. that would otherwise project to a bogus reference.
  if (!(latDeg >= 49.8 && latDeg <= 61.0 && lonDeg >= -8.8 && lonDeg <= 1.8)) return null;
  if (latDeg >= 51.3 && latDeg <= 55.25 && lonDeg <= -5.45) return null;   // island of Ireland
  const rad = Math.PI / 180;
  // 1. WGS84 latitude/longitude -> 3D coordinates
  const a1 = 6378137, b1 = 6356752.314245, e2a = 1 - (b1 * b1) / (a1 * a1);
  const phi1 = latDeg * rad, lam1 = lonDeg * rad;
  const nu1 = a1 / Math.sqrt(1 - e2a * Math.sin(phi1) * Math.sin(phi1));
  const x1 = nu1 * Math.cos(phi1) * Math.cos(lam1);
  const y1 = nu1 * Math.cos(phi1) * Math.sin(lam1);
  const z1 = (1 - e2a) * nu1 * Math.sin(phi1);
  // 2. Helmert shift WGS84 -> OSGB36
  const tx = -446.448, ty = 125.157, tz = -542.060, sc = 20.4894 / 1e6 + 1;
  const rx = (-0.1502 / 3600) * rad, ry = (-0.2470 / 3600) * rad, rz = (-0.8421 / 3600) * rad;
  const x2 = tx + x1 * sc - y1 * rz + z1 * ry;
  const y2 = ty + x1 * rz + y1 * sc - z1 * rx;
  const z2 = tz - x1 * ry + y1 * rx + z1 * sc;
  // 3. 3D coordinates -> latitude/longitude on the Airy 1830 ellipsoid
  const a = 6377563.396, b = 6356256.909, e2 = 1 - (b * b) / (a * a);
  const p = Math.sqrt(x2 * x2 + y2 * y2);
  let phi = Math.atan2(z2, p * (1 - e2));
  for (let i = 0; i < 12; i++) {
    const sn = Math.sin(phi), nu = a / Math.sqrt(1 - e2 * sn * sn);
    const next = Math.atan2(z2 + e2 * nu * sn, p);
    const done = Math.abs(next - phi) < 1e-12;
    phi = next;
    if (done) break;
  }
  const lam = Math.atan2(y2, x2);
  // 4. Transverse Mercator projection -> eastings/northings
  const F0 = 0.9996012717, phi0 = 49 * rad, lam0 = -2 * rad, N0 = -100000, E0 = 400000;
  const n = (a - b) / (a + b), n2 = n * n, n3 = n * n * n;
  const sin = Math.sin(phi), cos = Math.cos(phi), tan = Math.tan(phi);
  const nu = a * F0 / Math.sqrt(1 - e2 * sin * sin);
  const rho = a * F0 * (1 - e2) / Math.pow(1 - e2 * sin * sin, 1.5);
  const eta2 = nu / rho - 1;
  const Ma = (1 + n + (5 / 4) * n2 + (5 / 4) * n3) * (phi - phi0);
  const Mb = (3 * n + 3 * n2 + (21 / 8) * n3) * Math.sin(phi - phi0) * Math.cos(phi + phi0);
  const Mc = ((15 / 8) * n2 + (15 / 8) * n3) * Math.sin(2 * (phi - phi0)) * Math.cos(2 * (phi + phi0));
  const Md = (35 / 24) * n3 * Math.sin(3 * (phi - phi0)) * Math.cos(3 * (phi + phi0));
  const M = b * F0 * (Ma - Mb + Mc - Md);
  const cos3 = cos * cos * cos, cos5 = cos3 * cos * cos, tan2 = tan * tan, tan4 = tan2 * tan2;
  const I = M + N0, II = (nu / 2) * sin * cos, III = (nu / 24) * sin * cos3 * (5 - tan2 + 9 * eta2);
  const IIIA = (nu / 720) * sin * cos5 * (61 - 58 * tan2 + tan4);
  const IV = nu * cos, V = (nu / 6) * cos3 * (nu / rho - tan2);
  const VI = (nu / 120) * cos5 * (5 - 18 * tan2 + tan4 + 14 * eta2 - 58 * tan2 * eta2);
  const dl = lam - lam0, dl2 = dl * dl, dl3 = dl2 * dl, dl4 = dl3 * dl, dl5 = dl4 * dl, dl6 = dl5 * dl;
  const N = I + II * dl2 + III * dl4 + IIIA * dl6;
  const E = E0 + IV * dl + V * dl3 + VI * dl5;
  if (!(E >= 0 && E < 700000 && N >= 0 && N < 1300000)) return null;   // off the grid
  // 5. eastings/northings -> letters + digits
  const e100k = Math.floor(E / 100000), n100k = Math.floor(N / 100000);
  let l1 = (19 - n100k) - (19 - n100k) % 5 + Math.floor((e100k + 10) / 5);
  let l2 = ((19 - n100k) * 5) % 25 + e100k % 5;
  if (l1 > 7) l1++;
  if (l2 > 7) l2++;
  const letters = String.fromCharCode(l1 + 65, l2 + 65);
  const d = Math.floor((figures || GRID_FIGURES) / 2);
  const pad = v => String(Math.floor(v) % 100000).padStart(5, '0').slice(0, d);
  return letters + pad(E) + pad(N);
}

// Centre of the grid square -> WGS84 latitude/longitude (needed to look the vice county up). Returns null if invalid.
function gridRefToLatLon(ref) {
  const m = String(ref || '').replace(/\s+/g, '').toUpperCase().match(/^([A-Z])([A-Z])(\d*)$/);
  if (!m || m[3].length % 2) return null;
  let l1 = m[1].charCodeAt(0) - 65, l2 = m[2].charCodeAt(0) - 65;
  if (l1 > 7) l1--;
  if (l2 > 7) l2--;
  const e100 = ((l1 - 2) % 5) * 5 + (l2 % 5);
  const n100 = (19 - Math.floor(l1 / 5) * 5) - Math.floor(l2 / 5);
  if (e100 < 0 || e100 > 6 || n100 < 0 || n100 > 12) return null;
  const d = m[3].length / 2, size = Math.pow(10, 5 - d);
  const E = e100 * 100000 + (d ? parseInt(m[3].slice(0, d), 10) * size : 0) + size / 2;
  const N = n100 * 100000 + (d ? parseInt(m[3].slice(d), 10) * size : 0) + size / 2;
  const rad = Math.PI / 180;
  // eastings/northings -> latitude/longitude on the Airy 1830 ellipsoid
  const a = 6377563.396, b = 6356256.909, F0 = 0.9996012717, phi0 = 49 * rad, lam0 = -2 * rad, N0 = -100000, E0 = 400000;
  const e2 = 1 - (b * b) / (a * a), n = (a - b) / (a + b), n2 = n * n, n3 = n2 * n;
  let phi = phi0, M = 0, guard = 0;
  do {
    phi = (N - N0 - M) / (a * F0) + phi;
    const Ma = (1 + n + (5 / 4) * n2 + (5 / 4) * n3) * (phi - phi0);
    const Mb = (3 * n + 3 * n2 + (21 / 8) * n3) * Math.sin(phi - phi0) * Math.cos(phi + phi0);
    const Mc = ((15 / 8) * n2 + (15 / 8) * n3) * Math.sin(2 * (phi - phi0)) * Math.cos(2 * (phi + phi0));
    const Md = (35 / 24) * n3 * Math.sin(3 * (phi - phi0)) * Math.cos(3 * (phi + phi0));
    M = b * F0 * (Ma - Mb + Mc - Md);
  } while (Math.abs(N - N0 - M) >= 0.00001 && ++guard < 50);
  const sin = Math.sin(phi), cos = Math.cos(phi), tan = Math.tan(phi), sec = 1 / cos;
  const nu = a * F0 / Math.sqrt(1 - e2 * sin * sin);
  const rho = a * F0 * (1 - e2) / Math.pow(1 - e2 * sin * sin, 1.5);
  const eta2 = nu / rho - 1;
  const tan2 = tan * tan, tan4 = tan2 * tan2, tan6 = tan4 * tan2;
  const nu3 = nu * nu * nu, nu5 = nu3 * nu * nu, nu7 = nu5 * nu * nu;
  const VII = tan / (2 * rho * nu);
  const VIII = tan / (24 * rho * nu3) * (5 + 3 * tan2 + eta2 - 9 * tan2 * eta2);
  const IX = tan / (720 * rho * nu5) * (61 + 90 * tan2 + 45 * tan4);
  const X = sec / nu, XI = sec / (6 * nu3) * (nu / rho + 2 * tan2);
  const XII = sec / (120 * nu5) * (5 + 28 * tan2 + 24 * tan4);
  const XIIA = sec / (5040 * nu7) * (61 + 662 * tan2 + 1320 * tan4 + 720 * tan6);
  const dE = E - E0, dE2 = dE * dE, dE3 = dE2 * dE, dE4 = dE2 * dE2, dE5 = dE3 * dE2, dE6 = dE4 * dE2, dE7 = dE5 * dE2;
  const phiO = phi - VII * dE2 + VIII * dE4 - IX * dE6;
  const lamO = lam0 + X * dE - XI * dE3 + XII * dE5 - XIIA * dE7;
  // OSGB36 -> WGS84 (Helmert shift)
  const nuA = a / Math.sqrt(1 - e2 * Math.sin(phiO) * Math.sin(phiO));
  const x1 = nuA * Math.cos(phiO) * Math.cos(lamO), y1 = nuA * Math.cos(phiO) * Math.sin(lamO), z1 = (1 - e2) * nuA * Math.sin(phiO);
  const tx = 446.448, ty = -125.157, tz = 542.060, sc = -20.4894 / 1e6 + 1;
  const rx = (0.1502 / 3600) * rad, ry = (0.2470 / 3600) * rad, rz = (0.8421 / 3600) * rad;
  const x2 = tx + x1 * sc - y1 * rz + z1 * ry, y2 = ty + x1 * rz + y1 * sc - z1 * rx, z2 = tz - x1 * ry + y1 * rx + z1 * sc;
  const aW = 6378137, bW = 6356752.314245, e2W = 1 - (bW * bW) / (aW * aW);
  const pW = Math.sqrt(x2 * x2 + y2 * y2);
  let phiW = Math.atan2(z2, pW * (1 - e2W));
  for (let i = 0; i < 12; i++) {
    const sn = Math.sin(phiW), nW = aW / Math.sqrt(1 - e2W * sn * sn);
    const next = Math.atan2(z2 + e2W * nW * sn, pW);
    const done = Math.abs(next - phiW) < 1e-12;
    phiW = next;
    if (done) break;
  }
  return { lat: phiW / rad, lng: Math.atan2(y2, x2) / rad };
}

// Returns { grid, ll } on success or { error } on failure. Never throws.
async function convertToGridRef(raw) {
  const s = String(raw || '').trim();
  if (!s) return { grid: '' };
  const compact = s.replace(/\s+/g, '').toUpperCase();
  if (OS_GRID_RE.test(compact)) {                                       // already a grid reference
    const ll = gridRefToLatLon(compact);
    return ll ? { grid: compact, ll } : { error: "That isn't a valid grid reference." };
  }
  let ll = null, mapLink = null;
  const gUrl = s.match(/(?:https?:\/\/)?(?:maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs|(?:www\.|maps\.)?google\.[a-z.]{2,10}\/maps|maps\.google\.[a-z.]{2,10})[^\s]*/i);
  const llm = s.match(/^(-?\d{1,2}\.\d+)\s*[,\s]\s*(-?\d{1,3}\.\d+)$/);
  if (gUrl) mapLink = gUrl[0];
  else if (llm) ll = { lat: parseFloat(llm[1]), lng: parseFloat(llm[2]) };
  else return { error: "Couldn't recognise that. Enter a grid reference (e.g. TL345142) or paste a Google Maps link." };
  if (mapLink) {
    try {
      const r = await authFetch('/api/resolve-map?url=' + encodeURIComponent(mapLink));
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return { error: j.error || 'Could not read that Google Maps link.' };
      ll = { lat: j.lat, lng: j.lng };
    } catch (e) {
      return { error: 'Could not reach the server to read that link. Please try again.' };
    }
  }
  const grid = latLonToGridRef(ll.lat, ll.lng, GRID_FIGURES);
  if (!grid) return { error: 'That location is outside Great Britain (Northern Ireland and the Channel Islands use different grids), so it has no OS National Grid reference.' };
  return { grid, ll };
}

async function fetchViceCounty(ll) {
  try {
    const r = await authFetch(`/api/vice-county?lat=${ll.lat.toFixed(5)}&lng=${ll.lng.toFixed(5)}`);
    const j = await r.json().catch(() => ({}));
    return r.ok ? j : { error: j.error || "Couldn't look up the vice county. Type it in by hand." };
  } catch (e) {
    return { error: "Couldn't look up the vice county. Type it in by hand." };
  }
}

// Wires the conversion to the Grid reference and Vice county boxes in the Add site panel.
const siteGridInput = document.getElementById('site-grid');
const siteGridMsg = document.getElementById('site-grid-msg');
const siteVcInput = document.getElementById('site-vc');
const siteVcMsg = document.getElementById('site-vc-msg');
let siteGridToken = 0;
let siteVcAuto = true;   // true while the vice county box is empty or holds a value we filled in
function setMsg(el, text, isErr) { el.textContent = text || ''; el.classList.toggle('err', !!isErr); }
// Returns the grid reference to save ('' if empty) or null if the box holds something that could not be converted.
async function convertSiteGrid() {
  const typed = siteGridInput.value;
  const token = ++siteGridToken;
  const isGrid = OS_GRID_RE.test(typed.replace(/\s+/g, '').toUpperCase());
  if (!isGrid && typed.trim()) setMsg(siteGridMsg, 'Converting\u2026');
  const result = await convertToGridRef(typed);
  if (token !== siteGridToken) return null;           // box was edited while we were converting
  if (result.error) { setMsg(siteGridMsg, result.error, true); return null; }
  if (result.grid !== typed.trim()) { siteGridInput.value = result.grid; setMsg(siteGridMsg, 'Converted to ' + result.grid); }
  else setMsg(siteGridMsg, '');
  if (!result.grid) {
    if (siteVcAuto) { siteVcInput.value = ''; setMsg(siteVcMsg, ''); }
    return '';
  }
  if (siteVcAuto && result.ll) {
    setMsg(siteVcMsg, 'Looking up vice county\u2026');
    const vc = await fetchViceCounty(result.ll);
    if (token !== siteGridToken) return null;
    if (vc.error) setMsg(siteVcMsg, vc.error, true);
    else {
      siteVcInput.value = vc.number ? String(vc.number) : vc.name;
      setMsg(siteVcMsg, 'Vice county ' + (vc.number ? vc.number + ' \u2013 ' : '') + vc.name);
    }
  }
  return result.grid;
}
siteGridInput.addEventListener('change', convertSiteGrid);
siteGridInput.addEventListener('paste', () => setTimeout(convertSiteGrid, 0));
siteGridInput.addEventListener('input', () => { siteGridToken++; setMsg(siteGridMsg, ''); });
let siteVcByHandEdit = false;   // true once a vice county has been typed while editing a site
siteGridInput.addEventListener('input', () => {
  // changing the grid reference of a site being edited: its old vice county no longer applies, so look it up again
  if (editingSite !== null && siteGridInput.value.trim() !== editingGrid && !siteVcByHandEdit) { siteVcInput.value = ''; siteVcAuto = true; }
});
siteVcInput.addEventListener('input', () => { siteVcByHandEdit = siteVcInput.value.trim() !== '' && editingSite !== null; });
siteVcInput.addEventListener('input', () => { siteVcAuto = siteVcInput.value.trim() === ''; setMsg(siteVcMsg, ''); });

document.getElementById('btnAddSite').onclick = async () => {
  const name = document.getElementById('site-name').value.trim();
  if (!name) return;
  const gridRef = await convertSiteGrid();   // turns a Google Maps link into an OS grid reference and fills in the vice county
  if (gridRef === null) return;               // couldn't convert: the message under the box says why
  const current = editingSite === null ? null : sites[editingSite];
  const point = gridRefToLatLon(gridRef);
  const payload = {
    name,
    grid_reference: gridRef,
    vice_county: siteVcInput.value.trim(),
    latitude: point ? point.lat : null,
    longitude: point ? point.lng : null
  };
  const button = document.getElementById('btnAddSite');
  const status = document.getElementById('siteSaveStatus');
  // Renaming or moving a saved site changes the entry used for new records. Records already saved
  // carry their own copy of the place name and grid reference, so say how many and ask first.
  if (current && current.id) {
    const changes = [];
    if (name.toLowerCase() !== editingSite.trim().toLowerCase()) changes.push(`name from “${editingSite}” to “${name}”`);
    const oldGrid = String(current.grid || '').replace(/\s+/g, '').toUpperCase();
    const newGrid = String(gridRef || '').replace(/\s+/g, '').toUpperCase();
    if (oldGrid !== newGrid) changes.push(`grid reference from “${current.grid || 'not set'}” to “${gridRef || 'not set'}”`);
    if (changes.length) {
      const keeps = siteKeepSentence(siteRecordCount(editingSite));
      if (!window.confirm(`Change this site's ${changes.join(' and ')}?\n\n${keeps} Only the saved site entry, and records you add from now on, use the new details.`)) return;
    }
  }
  button.disabled = true;
  status.textContent = 'Saving site...';
  status.className = 'status';
  try {
    const result = current && current.id
      ? await siteRequest('/api/sites/' + encodeURIComponent(current.id), 'PATCH', payload)
      : await siteRequest('/api/sites', 'POST', payload);
    if (editingSite !== null && editingSite !== name) {
      delete sites[editingSite];
      presets.forEach(p => { if (p.site && p.site.trim().toLowerCase() === editingSite.trim().toLowerCase()) p.site = name; });
      saveJSON(PRESETS_KEY, presets);
      if (typeof renderPresetList === 'function') { renderPresetList(); renderPresetBar(); }
    }
    sites[name] = siteFromServer(result.site);
    saveJSON(SITES_KEY, sites);
    resetSiteForm();
    renderSiteList();
    renderSiteOptions();
    syncSiteLock();
    status.textContent = 'Site saved to your account.';
    status.className = 'status success';
  } catch (error) {
    status.textContent = 'Could not save the site: ' + error.message;
    status.className = 'status error';
  } finally {
    button.disabled = false;
  }
};
// Choosing a saved site fills AND locks site name, grid reference and vice county.
// Changing to another saved site swaps in that site's values; a site that isn't saved unlocks them.
let lastSite = '';       // the last site name that grid reference / vice county were matched to
let presetSite = null;   // lower-case site name while a preset's (still editable) site, grid reference and vice county are in the form
function syncSiteLock() {
  const siteCtl = formControl('location'), grid = formControl('grid_reference'), vc = formControl('vice_county');
  const name = siteCtl.value.trim();
  if (presetSite !== null) {
    if (name.toLowerCase() === presetSite) { applyLockUI(); return; }   // keep whatever the preset filled in / the user edited
    presetSite = null;                                                 // the site was changed by hand: normal saved-site behaviour
  }
  const saved = Object.prototype.hasOwnProperty.call(sites, name) ? sites[name] : null;
  const siteChanged = !!name && lastSite !== '' && name.toLowerCase() !== lastSite.toLowerCase();
  if (name) lastSite = name;
  if (saved) {
    grid.value = saved.grid || '';
    vc.value = saved.vc || '';
    locked.location = siteCtl.value; locked.grid_reference = grid.value; locked.vice_county = vc.value;
    siteAutoLocked = true;
  } else if (siteAutoLocked) {
    delete locked.location; delete locked.grid_reference; delete locked.vice_county;
    grid.value = ''; vc.value = '';
    siteAutoLocked = false;
  } else if (siteChanged) {
    // a different, unsaved site: the old grid reference and vice county no longer apply, even if they were locked
    delete locked.grid_reference; delete locked.vice_county;
    grid.value = ''; vc.value = '';
  }
  applyLockUI();
}
// A site counts as chosen when you pick it from the list or leave the box, not on every keystroke
// (typing "Ware" must not lock the box before you have finished typing "Ware Park").
formControl('location').addEventListener('input', (e) => {
  if (e.inputType === undefined || e.inputType === 'insertReplacementText') syncSiteLock();   // picked from the list
});
formControl('location').addEventListener('change', syncSiteLock);
renderSiteOptions();
syncSiteLock();

// ---- Vice county from the grid reference: works with or without a saved site ----
const gridCtl = formControl('grid_reference'), vcCtl = formControl('vice_county');
const vcMsg = document.getElementById('f-vc-msg');
let vcByHand = false;   // true once you have typed your own vice county (it is then left alone)
let vcToken = 0;
async function fillViceCountyFromGrid() {
  const token = ++vcToken;
  const has = n => Object.prototype.hasOwnProperty.call(locked, n);
  if (has('vice_county')) return;                                        // a locked box is never changed here
  const ref = gridCtl.value.replace(/\s+/g, '').toUpperCase();
  if (!ref) { if (!vcByHand) vcCtl.value = ''; setMsg(vcMsg, ''); return; }
  if (!OS_GRID_RE.test(ref)) { setMsg(vcMsg, ''); return; }
  if (vcByHand && vcCtl.value.trim()) return;
  const ll = gridRefToLatLon(ref);
  if (!ll) { setMsg(vcMsg, 'That grid reference is not on the OS National Grid.', true); return; }
  setMsg(vcMsg, 'Looking up vice county\u2026');
  const vc = await fetchViceCounty(ll);
  if (token !== vcToken || has('vice_county')) return;
  if (vc.error) { setMsg(vcMsg, vc.error, true); return; }
  vcCtl.value = vc.number ? String(vc.number) : vc.name;
  vcByHand = false;
  setMsg(vcMsg, 'Vice county ' + (vc.number ? vc.number + ' \u2013 ' : '') + vc.name);
}
let vcTimer = null;
gridCtl.addEventListener('change', fillViceCountyFromGrid);
gridCtl.addEventListener('input', () => {
  clearTimeout(vcTimer);
  setMsg(vcMsg, '');
  if (OS_GRID_RE.test(gridCtl.value.replace(/\s+/g, '').toUpperCase())) vcTimer = setTimeout(fillViceCountyFromGrid, 600);
});
vcCtl.addEventListener('input', () => { vcByHand = vcCtl.value.trim() !== ''; setMsg(vcMsg, ''); });

let locationCapture = null, locationRequestToken = 0;
const locationStatus = document.getElementById('locationStatus');
gridCtl.addEventListener('input', () => {
  if (locationCapture && gridCtl.value.replace(/\s+/g, '').toUpperCase() !== locationCapture.grid) {
    locationCapture = null;
    locationStatus.textContent = 'Grid reference changed; the previous location accuracy no longer applies.';
  }
});
addForm.addEventListener('reset', () => {
  locationRequestToken++;
  locationCapture = null;
  locationStatus.textContent = '';
  const prompt = document.getElementById('siteDecision');
  if (prompt.open) prompt.close();
});
document.getElementById('useMyLocation').onclick = () => {
  const button = document.getElementById('useMyLocation');
  if (!window.isSecureContext || !navigator.geolocation) {
    locationStatus.textContent = 'Location is unavailable here. Use a grid reference instead.';
    locationStatus.className = 'grid-msg err';
    return;
  }
  if (gridCtl.readOnly || formControl('location').readOnly) {
    locationStatus.textContent = 'Unlock the site and grid reference fields before using your location.';
    locationStatus.className = 'grid-msg err';
    return;
  }
  if ((gridCtl.value.trim() || formControl('location').value.trim()) &&
      !confirm('Replace the current site or grid reference with your current location?')) return;

  const token = ++locationRequestToken;
  button.disabled = true;
  locationStatus.className = 'grid-msg';
  locationStatus.textContent = 'Waiting for location permission...';
  navigator.geolocation.getCurrentPosition(position => {
    button.disabled = false;
    if (token !== locationRequestToken || !document.getElementById('pageAdd').classList.contains('active')) return;
    const { latitude, longitude, accuracy } = position.coords;
    const grid = latLonToGridRef(latitude, longitude, GRID_FIGURES);
    if (!grid) {
      locationStatus.textContent = 'This location is outside the area covered by the OS National Grid. Enter a grid reference instead.';
      locationStatus.className = 'grid-msg err';
      return;
    }
    gridCtl.value = grid;
    if (!Object.prototype.hasOwnProperty.call(locked, 'vice_county')) vcCtl.value = '';
    vcByHand = false;
    locationCapture = { latitude, longitude, accuracy, grid };
    locationStatus.className = 'grid-msg';
    locationStatus.textContent = `Grid reference ${grid}; device accuracy about ${Math.round(accuracy)} m. Coordinates are used only to check your account's nearby sites and, if you add one, save that site.`;
  }, error => {
    button.disabled = false;
    if (token !== locationRequestToken) return;
    const message = error.code === error.PERMISSION_DENIED
      ? 'Location permission was denied. Allow it in your browser settings or enter a grid reference.'
      : error.code === error.POSITION_UNAVAILABLE
        ? 'Your device could not determine a location. Try again or enter a grid reference.'
        : error.code === error.TIMEOUT
          ? 'The location request timed out. Try again or enter a grid reference.'
          : 'Could not get your location. Enter a grid reference instead.';
    locationStatus.textContent = message;
    locationStatus.className = 'grid-msg err';
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
};

// ========== PRESETS ==========
// A preset remembers method, site name, recorder and WHICH day to use (today or yesterday). It does not store a
// date: the date is worked out from the clock each time the preset is applied. Grid reference and vice county
// are read from the saved site (Manage sites) at that moment, so they always match the site's current details.
const PRESETS_KEY = NS + 'presets';
let presets = loadJSON(PRESETS_KEY, []);
if (!Array.isArray(presets)) presets = [];
let editingPresetId = null;

function presetDateString(mode) {
  const d = new Date();                                   // read the clock now, every time
  d.setDate(d.getDate() - (mode === 'yesterday' ? 1 : 0));   // calendar arithmetic: safe across month ends, leap years and clock changes
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
}
function findSavedSite(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  const hit = Object.keys(sites).find(n => n.trim().toLowerCase() === key);
  return hit ? { name: hit, ...sites[hit] } : null;
}
function renderPresetBar() {
  const bar = document.getElementById('presetBar');
  if (!presets.length) {
    bar.innerHTML = '<span class="preset-empty">No presets yet. Use <strong>Manage presets</strong> to make one that fills in method, site, recorder and date in one click.</span>';
    return;
  }
  bar.innerHTML = '<span class="preset-label">Presets:</span>' + presets.map(p =>
    `<button type="button" class="chip preset-btn" data-preset="${escapeHtml(p.id)}" title="${escapeHtml(presetSummary(p))}">${escapeHtml(p.name)}</button>`).join('');
  bar.querySelectorAll('button[data-preset]').forEach(b => {
    b.onclick = () => { const p = presets.find(x => x.id === b.dataset.preset); if (p) applyPreset(p); };
  });
}
function presetSummary(p) {
  return [p.method, p.site, p.recorder, p.determiner, p.sex, p.stage, p.status, p.date === 'yesterday' ? 'yesterday' : 'today'].filter(Boolean).join(' \u00b7 ');
}
function renderPresetList() {
  const ul = document.getElementById('presetList');
  ul.innerHTML = presets.map(p =>
    `<li><span><strong>${escapeHtml(p.name)}</strong>: ${escapeHtml(presetSummary(p))}</span><span class="row-actions"><button type="button" class="edit" data-edit="${escapeHtml(p.id)}">Edit</button><button type="button" data-del="${escapeHtml(p.id)}">Remove</button></span></li>`
  ).join('') || '<li>No presets saved yet.</li>';
  ul.querySelectorAll('button[data-del]').forEach(btn => {
    btn.onclick = () => {
      presets = presets.filter(p => p.id !== btn.dataset.del);
      saveJSON(PRESETS_KEY, presets);
      if (editingPresetId === btn.dataset.del) resetPresetForm();
      renderPresetList(); renderPresetBar();
    };
  });
  ul.querySelectorAll('button[data-edit]').forEach(btn => {
    btn.onclick = () => {
      const p = presets.find(x => x.id === btn.dataset.edit);
      if (!p) return;
      editingPresetId = p.id;
      document.getElementById('preset-name').value = p.name;
      document.getElementById('preset-method').value = p.method || '';
      document.getElementById('preset-site').value = p.site || '';
      document.getElementById('preset-recorder').value = p.recorder || '';
      document.getElementById('preset-determiner').value = p.determiner || '';
      document.getElementById('preset-sex').value = p.sex || '';
      document.getElementById('preset-stage').value = p.stage || '';
      document.getElementById('preset-status').value = p.status || '';
      document.getElementById('preset-date').value = p.date === 'yesterday' ? 'yesterday' : 'today';
      document.getElementById('btnSavePreset').textContent = 'Update preset';
      document.getElementById('btnCancelPresetEdit').hidden = false;
      setMsg(document.getElementById('preset-msg'), '');
      document.getElementById('preset-name').focus();   // the form sits above the list, so bring it into view
    };
  });
}
function resetPresetForm() {
  editingPresetId = null;
  ['preset-name', 'preset-method', 'preset-site', 'preset-recorder', 'preset-determiner', 'preset-sex', 'preset-stage', 'preset-status'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('preset-date').value = 'today';
  document.getElementById('btnSavePreset').textContent = 'Save preset';
  document.getElementById('btnCancelPresetEdit').hidden = true;
}
document.getElementById('btnCancelPresetEdit').onclick = () => { resetPresetForm(); setMsg(document.getElementById('preset-msg'), ''); };
document.getElementById('btnSavePreset').onclick = () => {
  const msg = document.getElementById('preset-msg');
  const name = document.getElementById('preset-name').value.trim();
  if (!name) { setMsg(msg, 'Give the preset a name.', true); return; }
  const p = {
    id: editingPresetId || ('p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)),
    name,
    method: document.getElementById('preset-method').value.trim(),
    site: document.getElementById('preset-site').value.trim(),
    recorder: document.getElementById('preset-recorder').value.trim(),
    determiner: document.getElementById('preset-determiner').value.trim(),
    sex: document.getElementById('preset-sex').value.trim(),
    stage: document.getElementById('preset-stage').value,
    status: document.getElementById('preset-status').value,
    date: document.getElementById('preset-date').value === 'yesterday' ? 'yesterday' : 'today'
  };
  if (!p.method && !p.site && !p.recorder && !p.determiner && !p.sex && !p.stage && !p.status) { setMsg(msg, 'Fill in at least a method, site, recorder, determiner, sex, life stage or status.', true); return; }
  const dupe = presets.find(x => x.id !== p.id && x.name.toLowerCase() === name.toLowerCase());
  if (dupe) { setMsg(msg, 'You already have a preset with that name.', true); return; }
  const i = presets.findIndex(x => x.id === p.id);
  if (i >= 0) presets[i] = p; else presets.push(p);
  saveJSON(PRESETS_KEY, presets);
  const warn = p.site && !findSavedSite(p.site) ? ' Note: this site is not in Manage sites yet, so the grid reference and vice county will not fill in until you add it.' : '';
  resetPresetForm();
  setMsg(msg, 'Preset saved.' + warn);
  renderPresetList(); renderPresetBar();
};

function applyPreset(p) {
  // Presets overwrite these boxes, even ones that were padlocked, then lock whatever they filled in.
  const PRESET_BOXES = ['method', 'location', 'grid_reference', 'vice_county', 'recorder', 'determiner', 'sex', 'date'];
  PRESET_BOXES.forEach(n => { delete locked[n]; });
  siteAutoLocked = false;
  presetSite = null;
  const set = (name, v) => { formControl(name).value = v; };
  if (p.method) set('method', p.method);
  if (p.recorder) set('recorder', p.recorder);
  if (p.determiner) set('determiner', p.determiner);
  if (p.sex) set('sex', p.sex);
  // life stage and status are only touched when the preset sets them; they are then locked like the other boxes
  ['stage', 'status'].forEach(n => { if (p[n]) { delete locked[n]; set(n, p[n]); locked[n] = formControl(n).value; } });
  let note = '';
  if (p.site) {
    const saved = findSavedSite(p.site);
    set('location', saved ? saved.name : p.site);
    set('grid_reference', saved ? (saved.grid || '') : '');
    set('vice_county', saved ? (saved.vc || '') : '');
    presetSite = (saved ? saved.name : p.site).trim().toLowerCase();
    lastSite = (saved ? saved.name : p.site).trim();
    if (!saved) note = ` Site "${p.site}" is not in Manage sites, so grid reference and vice county were left blank.`;
  }
  set('date', presetDateString(p.date));   // calculated now, at the moment of use
  document.getElementById('datePicker').value = '';
  PRESET_BOXES.forEach(n => {
    if (isValidForLock(n)) locked[n] = formControl(n).value;
  });
  applyLockUI();
  const status = document.getElementById('addStatus');
  status.textContent = `Preset "${p.name}" applied and its boxes are locked. Click a padlock to change one, or Unlock all.` + note;
  status.className = 'status';
  const taxon = formControl('taxon');
  if (!taxon.readOnly) taxon.focus();
}
renderPresetBar();

// ========== METHODS ==========
const METHODS_KEY = NS + 'methods';
let methods = loadJSON(METHODS_KEY, ['MV light trap', 'Actinic light trap', 'Sugar/wine rope', 'Pheromone lure', 'Daytime sighting']);

function renderMethodOptions() {
  const dl = document.getElementById('dl-method');
  const names = new Set(methods);
  allRecords.forEach(r => { if (r.method) names.add(r.method); });
  dl.innerHTML = [...names].sort().map(v => `<option value="${escapeHtml(v)}">`).join('');
  renderMultiFilterOptions(MULTI_FILTERS.find(filter => filter.field === 'method'));
}
function renderMethodList() {
  const ul = document.getElementById('methodList');
  ul.innerHTML = methods.slice().sort().map(m =>
    `<li><span>${escapeHtml(m)}</span><button type="button" data-method="${escapeHtml(m)}">Remove</button></li>`
  ).join('') || '<li>No methods saved yet.</li>';
  ul.querySelectorAll('button[data-method]').forEach(btn => {
    btn.onclick = () => { methods = methods.filter(m => m !== btn.dataset.method); saveJSON(METHODS_KEY, methods); renderMethodList(); renderMethodOptions(); };
  });
}
document.getElementById('btnAddMethod').onclick = () => {
  const m = document.getElementById('method-name').value.trim();
  if (!m) return;
  if (!methods.includes(m)) methods.push(m);
  saveJSON(METHODS_KEY, methods);
  document.getElementById('method-name').value = '';
  renderMethodList();
  renderMethodOptions();
};
renderMethodOptions();

// ========== REFERENCES (managed the same way as methods) ==========
const REFERENCES_KEY = NS + 'references';
let references = loadJSON(REFERENCES_KEY, []);
if (!Array.isArray(references)) references = [];

function referenceNames() {
  const names = new Set(references);
  allRecords.forEach(r => { const v = String(r.reference ?? '').trim(); if (v) names.add(v); });
  return [...names].sort((a, b) => a.localeCompare(b));
}
function renderReferenceOptions() {
  const names = referenceNames();
  document.getElementById('dl-reference').innerHTML = names.map(v => `<option value="${escapeHtml(v)}">`).join('');
  renderMultiFilterOptions(MULTI_FILTERS.find(filter => filter.field === 'reference'));
}
function renderReferenceList() {
  const ul = document.getElementById('referenceList');
  ul.innerHTML = references.slice().sort((a, b) => a.localeCompare(b)).map(m =>
    `<li><span>${escapeHtml(m)}</span><button type="button" data-reference="${escapeHtml(m)}">Remove</button></li>`
  ).join('') || '<li>No references saved yet.</li>';
  ul.querySelectorAll('button[data-reference]').forEach(btn => {
    btn.onclick = () => { references = references.filter(m => m !== btn.dataset.reference); saveJSON(REFERENCES_KEY, references); renderReferenceList(); renderReferenceOptions(); };
  });
}
function addReferenceFromBox() {
  const box = document.getElementById('reference-name');
  const m = box.value.trim();
  if (!m) return;
  if (!references.includes(m)) references.push(m);
  saveJSON(REFERENCES_KEY, references);
  box.value = '';
  renderReferenceList();
  renderReferenceOptions();
}
document.getElementById('btnAddReference').onclick = addReferenceFromBox;
document.getElementById('reference-name').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); addReferenceFromBox(); } };
renderReferenceOptions();

// ========== TAXON LOOKUP + SUGGESTIONS (ABH checklist + licence-checked NBN Atlas, via the server) ==========
const LOOKUP_FIELDS = ['taxon', 'common', 'code'];
let lookupTimer = null, lookupSeq = 0, sourceSeq = 0, lastAutoSource = '', currentMatch = null;
const autoFilled = {};     // what we last put in each box ourselves
const isFree = n => !Object.prototype.hasOwnProperty.call(locked, n);
const matchValue = (m, f) => (f === 'taxon' ? m.taxon : f === 'common' ? m.vernacular : m.code) || '';

const speciesSearchCache = new Map();   // group|query -> results, so retyping a prefix is instant
async function nbnSearch(q, group = formControl('record_group').value || 'Moths') {
  if (!q || q.length < 2) return [];
  const key = group + '|' + q.toLowerCase();
  if (speciesSearchCache.has(key)) return speciesSearchCache.get(key);
  try {
    const res = await authFetch('/api/species-search?q=' + encodeURIComponent(q) + '&group=' + encodeURIComponent(group));
    if (!res.ok) return [];
    const data = await res.json();
    speciesSearchCache.set(key, data);
    if (speciesSearchCache.size > 200) speciesSearchCache.delete(speciesSearchCache.keys().next().value);
    return data;
  } catch { return []; }
}

// Source box: only overwritten while it is empty or still holds the text we filled in
function setSource(text) {
  const c = formControl('source');
  if (!c.value || c.value === lastAutoSource) { c.value = text || ''; lastAutoSource = text || ''; }
}
async function fetchSourceFor(m) {
  const mine = ++sourceSeq;
  if (m.source) { setSource(m.source); return; }
  setSource('');
  if (!m.taxon) return;
  try {
    const r = await authFetch('/api/taxon-source?taxon=' + encodeURIComponent(m.taxon));
    if (!r.ok) return;
    const j = await r.json();
    if (mine === sourceSeq && j.source) setSource(j.source);
  } catch {}
}

// A box we fill in ourselves is replaced when the match changes. It is left alone if you typed your own text in it,
// unless that text is still the value of the previous match.
function setDerived(name, value) {
  if (!isFree(name)) return;
  const c = formControl(name);
  const prevMatch = currentMatch ? matchValue(currentMatch, name) : null;
  if (!c.value || c.value === autoFilled[name] || (prevMatch && c.value === prevMatch)) {
    c.value = value || '';
    autoFilled[name] = value || '';
  }
}
function applyMatch(m, driver) {
  LOOKUP_FIELDS.forEach(f => { if (f !== driver) setDerived(f, matchValue(m, f)); });
  currentMatch = m;
  fetchSourceFor(m);
  refreshSpeciesLinks();
}
// The name you are typing no longer matches anything, so empty the boxes we filled in
function clearDerived(driver) {
  LOOKUP_FIELDS.forEach(f => {
    if (f === driver || !isFree(f)) return;
    const c = formControl(f);
    if (c.value && c.value === autoFilled[f]) { c.value = ''; autoFilled[f] = ''; }
  });
  sourceSeq++;
  setSource('');
  refreshSpeciesLinks();
}
function resetAutofillState() {
  clearTimeout(lookupTimer);
  lookupSeq++; sourceSeq++;
  Object.keys(autoFilled).forEach(k => delete autoFilled[k]);
  lastAutoSource = '';
  currentMatch = null;
}

// ----- suggestion dropdown (arrow keys + Enter) -----
const sg = { items: [], active: 0, driver: null };
const sgEl = document.getElementById('suggestList');
function closeSuggest() { sgEl.hidden = true; sg.items = []; sg.driver = null; }
function renderSuggest() {
  sgEl.innerHTML = sg.items.map((r, i) =>
    `<div class="sg-item${i === sg.active ? ' active' : ''}" role="option" data-i="${i}"><span class="sg-latin">${escapeHtml(r.taxon)}</span>` +
    (r.vernacular ? `<span class="sg-common">${escapeHtml(r.vernacular)}</span>` : '') +
    (r.matchedSynonym ? `<span class="sg-common">Matched synonym: ${escapeHtml(r.matchedSynonym)}</span>` : '') +
    (r.code ? `<span class="sg-code">${escapeHtml(r.code)}</span>` : '') + '</div>').join('');
  const act = sgEl.querySelector('.active');
  if (act) act.scrollIntoView({ block: 'nearest' });
}
function showSuggest(results, which) {
  sg.items = results.slice(0, 12); sg.active = 0; sg.driver = which;
  if (!sg.items.length) { closeSuggest(); return; }
  const f = addForm.getBoundingClientRect(), r = formControl(which).getBoundingClientRect();
  const w = Math.min(Math.max(r.width, 380), f.width);
  let left = r.left - f.left;
  if (left + w > f.width) left = f.width - w;
  sgEl.style.left = left + 'px'; sgEl.style.top = (r.bottom - f.top + 2) + 'px'; sgEl.style.width = w + 'px';
  sgEl.hidden = false;
  renderSuggest();
}
function chooseSuggest(i) {
  const m = sg.items[i];
  if (!m) return;
  closeSuggest();
  clearTimeout(lookupTimer); lookupSeq++;
  LOOKUP_FIELDS.forEach(f => {
    if (!isFree(f)) return;
    const c = formControl(f);
    c.value = matchValue(m, f);
    autoFilled[f] = c.value;
  });
  currentMatch = m;
  fetchSourceFor(m);
  refreshSpeciesLinks();
}
sgEl.addEventListener('mousedown', (e) => {
  e.preventDefault();                                   // keep focus in the box
  const item = e.target.closest('.sg-item');
  if (item) chooseSuggest(parseInt(item.dataset.i, 10));
});

// which = 'taxon' | 'common' | 'code' : the box the person is typing in
function lookup(q, which) {
  clearTimeout(lookupTimer);
  const seq = ++lookupSeq;
  if (q.length < 2) { closeSuggest(); clearDerived(which); return; }
  lookupTimer = setTimeout(async () => {
    const results = await nbnSearch(q);
    if (seq !== lookupSeq) return;                       // a newer keystroke superseded this one
    if (document.activeElement === formControl(which)) showSuggest(results, which); else closeSuggest();
    const key = which === 'taxon' ? 'taxon' : which === 'common' ? 'vernacular' : 'code';
    const lq = q.toLowerCase();
    const exact = results.find(r => String(r[key] || '').toLowerCase() === lq);
    if (exact) applyMatch(exact, which); else clearDerived(which);
  }, 250);
}
LOOKUP_FIELDS.forEach(f => {
  const ctl = formControl(f);
  ctl.addEventListener('input', (e) => lookup(e.target.value.trim(), f));
  ctl.addEventListener('keydown', (e) => {
    if (sgEl.hidden || sg.driver !== f || !sg.items.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); sg.active = (sg.active + 1) % sg.items.length; renderSuggest(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); sg.active = (sg.active - 1 + sg.items.length) % sg.items.length; renderSuggest(); }
    else if (e.key === 'Enter') { e.preventDefault(); chooseSuggest(sg.active); }
    else if (e.key === 'Escape') { e.preventDefault(); closeSuggest(); }
  });
  ctl.addEventListener('blur', closeSuggest);
});

// ========== LINKS TO MORE INFORMATION (never saved with the record) ==========
const enc = encodeURIComponent;
const siteSearch = (domains, term) => 'https://www.google.com/search?q=' +
  enc('(' + domains.map(d => 'site:' + d).join(' OR ') + ') "' + term + '"');
// Prefer direct species pages; use a site-scoped search when a page cannot be resolved.
//  - UKMoths and the NBN Atlas have predictable species addresses.
//  - Suffolk Moths and Norfolk Moths address a species as /?bf=<B&F number x 10>; the number is looked up by the
//    server (/api/bf-number) the first time you click.
//  - iNaturalist needs a taxon id, which is looked up from its public API on click.
// If a lookup fails, Suffolk Moths and Norfolk Moths fall back to a search for that species.
const isBinomial = latin => /^[A-Za-z-]+ [a-z-]+$/.test(latin);
const BF_SITES = { suffolk: 'https://www.suffolkmoths.co.uk/', norfolk: 'https://www.norfolkmoths.co.uk/' };
const LINK_SITES = [
  { name: 'UKMoths', note: 'Photos, identification and flight times',
    url: (latin, term) => isBinomial(latin) ? `https://www.ukmoths.org.uk/species/${latin.toLowerCase().replace(/ /g, '-')}/` : siteSearch(['ukmoths.org.uk'], term) },
  { name: 'Suffolk Moths', note: 'Suffolk status and distribution', resolve: 'suffolk', url: (latin, term) => siteSearch(['suffolkmoths.co.uk'], latin || term) },
  { name: 'Norfolk Moths', note: 'Norfolk status and distribution', resolve: 'norfolk', url: (latin, term) => siteSearch(['norfolkmoths.co.uk'], latin || term) },
  { name: 'NBN Atlas', note: 'UK distribution map and records',
    url: (latin, term) => isBinomial(latin) ? 'https://species.nbnatlas.org/species/' + enc(latin) : 'https://species.nbnatlas.org/search?q=' + enc(term) },
  { name: 'iNaturalist', note: 'Photos and observations', resolve: 'inat', url: (l, term) => 'https://www.inaturalist.org/taxa/search?q=' + enc(term) },
  { name: 'Google Images', note: 'More photos', url: (l, term) => 'https://www.google.com/search?tbm=isch&q=' + enc(term + ' moth') }
];
const groupNoun = g => g === 'Plants' ? 'plant' : g === 'Other wildlife' ? 'species' : 'moth';
function linkSitesFor(g) {
  if (g !== 'Plants' && g !== 'Other wildlife') return LINK_SITES;
  const keep = LINK_SITES.filter(l => l.name === 'NBN Atlas' || l.name === 'iNaturalist');
  if (g === 'Plants') keep.push({ name: 'BSBI Plant Atlas', note: 'Distribution and identification help', url: (l, term) => siteSearch(['plantatlas.brc.ac.uk', 'bsbi.org'], term) });
  keep.push({ name: 'Google Images', note: 'More photos', url: (l, term) => 'https://www.google.com/search?tbm=isch&q=' + enc(term + (g === 'Plants' ? ' plant' : '')) });
  return keep;
}
const resolvedLinks = new Map();
async function resolveSpeciesUrl(kind, latin) {
  const key = kind + '|' + latin.toLowerCase();
  if (resolvedLinks.has(key)) return resolvedLinks.get(key);
  let url = null;
  if (kind === 'inat') {
    const r = await fetch('https://api.inaturalist.org/v1/taxa?rank=species&per_page=5&q=' + enc(latin));
    if (r.ok) {
      const j = await r.json();
      const hit = (j.results || []).find(t => String(t.name || '').toLowerCase() === latin.toLowerCase());
      if (hit) url = 'https://www.inaturalist.org/taxa/' + hit.id;
    }
  } else {
    const r = await authFetch('/api/bf-number?taxon=' + enc(latin));
    if (r.ok) { const j = await r.json(); if (j.bf) url = BF_SITES[kind] + '?bf=' + j.bf; }
  }
  if (url) resolvedLinks.set(key, url);
  return url;
}
document.getElementById('linksList').addEventListener('click', async (e) => {
  const a = e.target.closest('a[data-resolve]');
  if (!a) return;
  e.preventDefault();
  const w = window.open('about:blank', '_blank');   // opened straight away so the browser doesn't block it
  let url = null;
  try { url = await resolveSpeciesUrl(a.dataset.resolve, a.dataset.latin); } catch { /* fall back below */ }
  const target = url || a.href;
  if (w) { try { w.opener = null; } catch {} w.location.href = target; }
  else window.open(target, '_blank');
});
function refreshSpeciesLinks() {
  const latin = formControl('taxon').value.trim(), common = formControl('common').value.trim();
  const term = latin || common;
  const list = document.getElementById('linksList'), sp = document.getElementById('linksSp'), note = document.getElementById('linksNote');
  if (term.length < 3) {
    sp.textContent = 'Type a ' + groupNoun(formControl('record_group').value) + ' name and links to learn more about it appear here.';
    list.innerHTML = ''; note.textContent = '';
    return;
  }
  sp.innerHTML = latin ? `<i>${escapeHtml(latin)}</i>${common ? ' \u00b7 ' + escapeHtml(common) : ''}` : escapeHtml(common);
  list.innerHTML = linkSitesFor(formControl('record_group').value).map(l =>
    `<li><a href="${escapeHtml(l.url(latin, term))}"${l.resolve && isBinomial(latin) ? ` data-resolve="${l.resolve}" data-latin="${escapeHtml(latin)}"` : ''} target="_blank" rel="noopener noreferrer"><span class="ln">${escapeHtml(l.name)}</span><span class="ld">${escapeHtml(l.note)}</span></a></li>`).join('');
  note.textContent = 'Opens in a new tab, on this ' + groupNoun(formControl('record_group').value) + '\u2019s own page where the site has one. These links are not saved with the record.';
}
addForm.addEventListener('input', (e) => { if (e.target.name === 'taxon' || e.target.name === 'common') refreshSpeciesLinks(); });

// ========== TAB THROUGH ADD RECORD, SKIPPING LOCKED FIELDS ==========
function tabbableAddFields() {
  return [...addForm.querySelectorAll('.form-grid input, .form-grid textarea, .form-grid select')]
    .filter(el => !el.disabled && el.type !== 'hidden' && el.tabIndex !== -1 && !el.closest('dialog'));
}
addForm.querySelectorAll('.form-grid input, .form-grid textarea, .form-grid select').forEach(el => {
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const fields = tabbableAddFields();
    const i = fields.indexOf(e.target);
    if (i === -1) return;
    let next = i;
    do {
      next += e.shiftKey ? -1 : 1;
    } while (next >= 0 && next < fields.length && Object.prototype.hasOwnProperty.call(locked, fields[next].name));
    if (next >= 0 && next < fields.length) {
      e.preventDefault();
      fields[next].focus();
      if (fields[next].select) fields[next].select();
    }
    // otherwise let the browser do its default tab (e.g. off the form)
  });
});

// Field errors: each message sits beside its field, is tied to it with aria-describedby and
// aria-invalid, and is listed in the summary at the top of the form, which takes focus.
const ADD_FIELD_LABELS = { taxon: 'Taxon', date: 'Observation date', quantity: 'Quantity', recorder: 'Recorder', determiner: 'Determiner' };
const ADD_REQUIRED = ['taxon', 'date', 'recorder', 'determiner'];
function setAddFieldError(name, message) {
  const ctl = formControl(name);
  if (!ctl) return;
  const field = ctl.closest('.field');
  let note = field.querySelector('.field-error');
  if (!note) {
    note = document.createElement('p');
    note.className = 'field-error';
    note.id = ctl.id + '-error';
    field.appendChild(note);
  }
  const ids = (ctl.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
  if (message) {
    note.textContent = message;
    note.hidden = false;
    ctl.setAttribute('aria-invalid', 'true');
    if (!ids.includes(note.id)) ctl.setAttribute('aria-describedby', [...ids, note.id].join(' '));
  } else {
    note.textContent = '';
    note.hidden = true;
    ctl.removeAttribute('aria-invalid');
    const rest = ids.filter(id => id !== note.id);
    if (rest.length) ctl.setAttribute('aria-describedby', rest.join(' ')); else ctl.removeAttribute('aria-describedby');
  }
}
function clearAddErrors() {
  Object.keys(ADD_FIELD_LABELS).forEach(name => setAddFieldError(name, ''));
  const summary = document.getElementById('addErrorSummary');
  summary.hidden = true;
  summary.querySelector('ul').innerHTML = '';
}
function showAddErrors(problems) {
  const summary = document.getElementById('addErrorSummary');
  summary.querySelector('ul').innerHTML = problems.map(({ name, message }) =>
    `<li><a href="#${formControl(name).id}">${escapeHtml(message)}</a></li>`).join('');
  problems.forEach(({ name, message }) => setAddFieldError(name, message));
  summary.hidden = false;
  summary.focus();
}
addForm.addEventListener('input', e => {
  const name = e.target.name;
  if (!name || !ADD_FIELD_LABELS[name]) return;
  setAddFieldError(name, '');
  const summary = document.getElementById('addErrorSummary');
  summary.querySelectorAll(`a[href="#${formControl(name).id}"]`).forEach(a => a.closest('li').remove());
  if (!summary.querySelector('li')) summary.hidden = true;
});
// Summary links move focus to the field instead of changing the address hash.
document.getElementById('addErrorSummary').addEventListener('click', e => {
  const link = e.target.closest('a[href^="#"]');
  if (!link) return;
  e.preventDefault();
  const ctl = document.getElementById(link.getAttribute('href').slice(1));
  if (ctl) ctl.focus();
});

addForm.onsubmit = async (e) => {
  e.preventDefault();
  syncSiteLock();   // make sure a typed saved site has its own grid reference and vice county
  const form = e.target;
  const status = document.getElementById('addStatus');
  status.textContent = '';
  status.className = 'status';

  const val = name => form.elements.namedItem(name).value.trim();
  // A record that was imported without a recorder or determiner must still be editable:
  // only ask for those fields when the record had them, so saving never invents a name.
  const original = editingRecordId === null ? null
    : allRecords.find(r => String(r.id) === String(editingRecordId));
  const problems = ADD_REQUIRED
    .filter(name => !val(name) && !(original && (name === 'recorder' || name === 'determiner') && !String(original[name] || '').trim()))
    .map(name => ({
      name,
      message: `${ADD_FIELD_LABELS[name]} is required.` + (Object.prototype.hasOwnProperty.call(locked, name)
        ? ' A locked box cannot be edited: click its padlock to unlock it.' : '')
    }));
  // The form uses novalidate so the messages above can be shown; check the quantity here too.
  const qty = val('quantity');
  if (qty && !/^\d+$/.test(qty)) {
    problems.push({ name: 'quantity', message: 'Quantity must be a whole number of 0 or more.' });
  }
  const dateText = val('date'), dp = parseDateParts(dateText);
  if (dateText && !(dp && dp.d && dp.m && dp.y)) problems.push({ name: 'date', message: 'Enter a real date, like 17/12/2025.' });
  if (problems.length) {
    showAddErrors(problems);
    return;
  }
  clearAddErrors();
  await fillViceCountyFromGrid();   // a grid reference with no vice county gets one before saving
  const record = {
    code: val('code'),
    taxon: val('taxon'),
    common: val('common'),
    location: val('location'),
    grid_reference: val('grid_reference'),
    vice_county: val('vice_county'),
    quantity: parseQty(val('quantity')),
    stage: val('stage') || 'Not recorded',
    status: val('status') || 'Not recorded',
    sex: val('sex') || 'Not Recorded',
    date: parseDate(val('date')),
    recorder: val('recorder'),
    determiner: val('determiner'),
    method: val('method'),
    reference: val('reference'),
    comment: val('comment'),
    source: val('source'),
    record_group: val('record_group') || 'Moths'
  };

  // a manually entered record that matches one you already have is held back until you confirm
  if (allRecords.some(r => String(r.id) !== String(editingRecordId) && recordKey(r) === recordKey(record))) {
    pendingRecord = record;
    document.getElementById('dupWarn').hidden = false;
    document.getElementById('dupDontSave').focus();
    return;
  }
  await saveSubmittedRecord(record);
};

let pendingRecord = null;
function hideDupWarn() { pendingRecord = null; document.getElementById('dupWarn').hidden = true; }
async function saveSubmittedRecord(record) {
  if (editingRecordId === null) return prepareNewRecord(record);
  const id = editingRecordId;
  const status = document.getElementById('addStatus');
  const submit = addForm.querySelector('button[type="submit"]');
  submit.disabled = true;
  status.textContent = 'Saving changes...';
  status.className = 'status';
  try {
    const result = await updateRecord(id, record, editingRecordVersion);
    const current = allRecords.find(r => String(r.id) === id) || {};
    const updated = { ...current, ...record, id, version: result.version ?? current.version };
    allRecords = allRecords.map(r => String(r.id) === id ? updated : r);
    selectedRecords.delete(id);
    editingRecordId = null;
    editingRecordVersion = null;
    addForm.reset();
    setRecordEditMode(false);
    updateDashboard();
    renderAllRecords();
    document.getElementById('btnAll').click();
    toast('Record updated.');
    refreshAfterWrite().catch(err => toast('Record updated, but the list could not refresh: ' + err.message, { type: 'error' }));
  } catch (err) {
    status.textContent = 'Could not update: ' + err.message;
    status.className = 'status error';
    if (err.conflict) {
      // someone changed this record first; reload so the form is based on current values
      refreshAfterWrite().catch(() => {});
    }
  } finally {
    submit.disabled = false;
  }
}
let pendingSiteRecord = null, pendingSiteNearest = null, pendingSitePoint = null;
function closeSiteDecision() {
  const prompt = document.getElementById('siteDecision');
  if (prompt.open) prompt.close();
  pendingSiteRecord = null;
  pendingSiteNearest = null;
  pendingSitePoint = null;
}
// Escape closes the native dialog itself; tidy the pending state so nothing stale is reused.
document.getElementById('siteDecision').addEventListener('close', () => {
  pendingSiteRecord = null;
  pendingSiteNearest = null;
  pendingSitePoint = null;
});
function openSiteDecision(record, point, nearest, lookupError, thresholdM) {
  pendingSiteRecord = record;
  pendingSiteNearest = nearest;
  pendingSitePoint = point;
  const status = document.getElementById('siteDecisionStatus');
  const addButton = document.getElementById('siteDecisionAdd');
  const useButton = document.getElementById('siteDecisionUse');
  const capture = locationCapture && locationCapture.grid === record.grid_reference ? locationCapture : null;
  const accuracy = capture ? ` Device accuracy was about ${Math.round(capture.accuracy)} m.` : '';
  // The server's match distance is configurable (NEARBY_SITE_RADIUS_M), so the wording uses the
  // number it sent rather than a fixed one.
  const within = thresholdM || 100;
  if (lookupError) {
    status.textContent = `Nearby sites could not be checked: ${lookupError}. You can save the record without a site.${accuracy}`;
    addButton.hidden = true;
  } else if (nearest) {
    status.textContent = `A saved site is about ${Math.round(nearest.distance_m)} m away, within the ${within} m match distance.${accuracy} Add a new site, use the nearby site, or save without a site.`;
    addButton.hidden = false;
  } else {
    status.textContent = `No saved site was found within ${within} m.${accuracy} Add this as a new site or save without a site.`;
    addButton.hidden = false;
  }
  useButton.hidden = !nearest;
  document.getElementById('siteDecisionName').value = record.location || '';
  document.getElementById('siteDecisionGrid').value = record.grid_reference || '';
  const prompt = document.getElementById('siteDecision');
  if (!prompt.open) prompt.showModal();
  (nearest ? useButton : addButton.hidden ? document.getElementById('siteDecisionSkip') : document.getElementById('siteDecisionName')).focus();
}
async function prepareNewRecord(record) {
  await loadServerSites();
  const chosen = Object.entries(sites).find(([name, site]) => site.id && name.toLowerCase() === String(record.location || '').trim().toLowerCase());
  if (chosen) {
    if (!confirmLocationAccuracy(record)) return false;
    record.location = chosen[0];
    record.grid_reference = chosen[1].grid || '';
    record.vice_county = chosen[1].vc || '';
    return persistRecord(record, chosen[1].id, null);
  }
  const grid = String(record.grid_reference || '').replace(/\s+/g, '').toUpperCase();
  const point = locationCapture && locationCapture.grid === grid
    ? { lat: locationCapture.latitude, lng: locationCapture.longitude }
    : gridRefToLatLon(grid);
  if (!point) return persistRecord(record, null, null);
  const status = document.getElementById('addStatus');
  status.textContent = 'Checking for nearby saved sites...';
  status.className = 'status';
  let nearest = null, lookupError = null, thresholdM = null;
  try {
    const result = await siteRequest('/api/sites/nearest', 'POST', { latitude: point.lat, longitude: point.lng });
    nearest = result.nearest || null;
    thresholdM = Number(result.threshold_m) || null;
  } catch (error) {
    lookupError = error.message;
  }
  openSiteDecision(record, point, nearest, lookupError, thresholdM);
}
function confirmLocationAccuracy(record) {
  const grid = String(record.grid_reference || '').replace(/\s+/g, '').toUpperCase();
  const capture = locationCapture && locationCapture.grid === grid ? locationCapture : null;
  return !capture || capture.accuracy <= 100 ||
    confirm(`Your device accuracy is about ${Math.round(capture.accuracy)} m. Save this approximate location?`);
}
async function persistRecord(record, siteId, newSite) {
  const status = document.getElementById('addStatus');
  record.record_uuid = record.record_uuid || newUuid();
  // Clear the form straight away so the next record can be typed while this one saves. If the save fails,
  // every box you haven't touched since is put back.
  const before = [...addForm.elements].filter(el => el.name).map(el => [el, el.value]);
  clearUnlockedFields();   // locked boxes keep their value, everything else is cleared
  const after = before.map(([el]) => [el, el.value]);
  const firstFree = tabbableAddFields().find(el => isFree(el.name));
  if (firstFree) firstFree.focus();
  status.textContent = 'Saving...';
  status.className = 'status';
  try {
    const saved = await createRecordWithSite(record, siteId, newSite);
    if (saved.record_id !== undefined) record.id = saved.record_id;
    record.record_uuid = saved.record_uuid;
    record.site_id = saved.site_id || siteId || null;
    if (newSite && saved.site_id) {
      sites[newSite.name] = {
        id: saved.site_id,
        grid: newSite.grid_reference,
        vc: newSite.vice_county,
        latitude: newSite.latitude,
        longitude: newSite.longitude
      };
      saveJSON(SITES_KEY, sites);
      renderSiteList();
      renderSiteOptions();
    }
    status.textContent = 'Record saved.';
    status.className = 'status success';
    allRecords.push({ ...record });                 // so a duplicate is spotted straight away
    if (document.getElementById('siteDecision').open) closeSiteDecision();
    locationCapture = null;
    refreshAfterWrite().catch(err => toast('Record saved, but the lists could not refresh: ' + err.message, { type: 'error' }));
    return true;
  } catch (err) {
    before.forEach(([el, v], k) => { if (el.value === after[k][1]) el.value = v; });
    status.textContent = 'Could not save: ' + err.message;
    status.className = 'status error';
    return false;
  }
}
document.getElementById('siteDecisionAdd').onclick = async () => {
  if (!pendingSiteRecord) return;
  const name = document.getElementById('siteDecisionName').value.trim();
  const grid = document.getElementById('siteDecisionGrid').value.replace(/\s+/g, '').toUpperCase();
  const status = document.getElementById('siteDecisionStatus');
  if (!name) {
    status.textContent = 'Enter a name for the new site.';
    document.getElementById('siteDecisionName').focus();
    return;
  }
  if (!OS_GRID_RE.test(grid)) {
    status.textContent = 'Enter a valid OS grid reference for the site.';
    document.getElementById('siteDecisionGrid').focus();
    return;
  }
  const gridPoint = gridRefToLatLon(grid);
  if (!gridPoint) {
    status.textContent = 'That grid reference is not on the OS National Grid.';
    document.getElementById('siteDecisionGrid').focus();
    return;
  }
  if (!confirmLocationAccuracy(pendingSiteRecord)) return;
  const capture = locationCapture && locationCapture.grid === pendingSiteRecord.grid_reference ? locationCapture : null;
  const record = {
    ...pendingSiteRecord,
    location: name,
    grid_reference: grid,
    vice_county: grid === pendingSiteRecord.grid_reference ? pendingSiteRecord.vice_county : ''
  };
  const newSite = {
    name,
    grid_reference: grid,
    vice_county: record.vice_county,
    latitude: capture && grid === capture.grid ? capture.latitude : gridPoint.lat,
    longitude: capture && grid === capture.grid ? capture.longitude : gridPoint.lng
  };
  const button = document.getElementById('siteDecisionAdd');
  button.disabled = true;
  try {
    await persistRecord(record, null, newSite);
  } finally {
    button.disabled = false;
  }
};
document.getElementById('siteDecisionUse').onclick = async () => {
  if (!pendingSiteRecord || !pendingSiteNearest) return;
  if (!confirmLocationAccuracy(pendingSiteRecord)) return;
  const record = {
    ...pendingSiteRecord,
    location: pendingSiteNearest.name,
    grid_reference: pendingSiteNearest.grid_reference || '',
    vice_county: pendingSiteNearest.vice_county || ''
  };
  const button = document.getElementById('siteDecisionUse');
  button.disabled = true;
  try {
    await persistRecord(record, pendingSiteNearest.site_id, null);
  } finally {
    button.disabled = false;
  }
};
document.getElementById('siteDecisionSkip').onclick = async () => {
  if (!pendingSiteRecord) return;
  if (!confirmLocationAccuracy(pendingSiteRecord)) return;
  const record = pendingSiteRecord;
  const button = document.getElementById('siteDecisionSkip');
  button.disabled = true;
  try {
    await persistRecord(record, null, null);
  } finally {
    button.disabled = false;
  }
};
// Escape cancels: the dialog closes and nothing is saved, so the filled-in form stays as it was.
document.getElementById('siteDecision').addEventListener('cancel', event => {
  event.preventDefault();
  closeSiteDecision();
  const status = document.getElementById('addStatus');
  status.textContent = 'Record not saved.';
  status.className = 'status';
});
addForm.addEventListener('reset', closeSiteDecision);
document.getElementById('dupSave').onclick = async () => {
  const rec = pendingRecord;
  hideDupWarn();
  if (rec) await saveSubmittedRecord(rec);
};
document.getElementById('dupDontSave').onclick = () => {
  hideDupWarn();
  const status = document.getElementById('addStatus');
  status.textContent = 'Record not saved.';
  status.className = 'status';
};
// editing the form, or clearing it, withdraws the warning
addForm.addEventListener('input', hideDupWarn);
addForm.addEventListener('reset', hideDupWarn);

// Quick date chips
document.querySelectorAll('.chip[data-date]').forEach(chip => {
  chip.onclick = () => {
    const offset = parseInt(chip.dataset.date, 10);
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const dateInput = document.getElementById('f-date');
    dateInput.value = `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
    dateInput.dispatchEvent(new Event('input', { bubbles: true }));   // clears any date error
  };
});

// Calendar picker link
document.getElementById('calBtn').onclick = () => {
  const picker = document.getElementById('datePicker');
  try { picker.showPicker(); } catch { picker.click(); }
};
document.getElementById('datePicker').onchange = (e) => {
  const dateInput = document.getElementById('f-date');
  dateInput.value = e.target.value.split('-').reverse().join('/');
  dateInput.dispatchEvent(new Event('input', { bubbles: true }));   // clears any date error
};

// ========== DOWNLOAD (same tab-separated layout as the file you import) ==========
const EXPORT_COLUMNS = [
  ['Code', 'code'], ['Taxon', 'taxon'], ['Vernacular', 'common'], ['Site', 'location'], ['Gridref', 'grid_reference'],
  ['Vice County', 'vice_county'], ['Quantity', 'quantity'], ['Stage', 'stage'], ['Date', 'date'],
  ['Recorder', 'recorder'], ['Determiner', 'determiner'], ['Method', 'method'], ['Comment', 'comment'], ['Sex', 'sex'],
  ['Status', 'status'], ['Reference', 'reference'], ['Group', 'record_group']
];
const MON3 = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function exportDate(v) {
  const p = parseDateParts(v);
  return p && p.d && p.m && p.y ? `${pad2(p.d)} ${MON3[p.m - 1]} ${p.y}` : String(v ?? '').trim();   // 03 Mar 2025
}
function exportCell(key, r) {
  if (key === 'date') return exportDate(r.date);
  if (key === 'quantity') return String(qtyOf(r));
  if (key === 'record_group') return r.record_group || 'Moths';
  return String(r[key] ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}
// Ask for a file name before any download. Resolves to the cleaned name (with extension) or null if cancelled.
function askFileName(defaultBase, ext) {
  return new Promise(resolve => {
    const modal = document.getElementById('fileNameModal');
    const input = document.getElementById('fileNameInput');
    document.getElementById('fileNameExt').textContent = ext;
    input.value = defaultBase;
    modal.hidden = false;
    input.focus(); input.select();
    const finish = (val) => {
      modal.hidden = true;
      input.onkeydown = null;
      document.getElementById('fileNameOk').onclick = null;
      document.getElementById('fileNameCancel').onclick = null;
      modal.onclick = null;
      resolve(val);
    };
    const accept = () => {
      let base = input.value.trim();
      if (base.toLowerCase().endsWith(ext.toLowerCase())) base = base.slice(0, -ext.length);
      base = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
      if (!base) base = defaultBase;
      finish(base + ext);
    };
    document.getElementById('fileNameOk').onclick = accept;
    document.getElementById('fileNameCancel').onclick = () => finish(null);
    modal.onclick = (e) => { if (e.target === modal) finish(null); };
    input.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); accept(); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(null); }
    };
  });
}
function saveBlobAs(blob, filename) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 2000);
}

// Where the browser supports it (Chrome, Edge, Opera) the standard "Save as" window opens so you can pick the folder
// and file name. Other browsers (Firefox, Safari) cannot do this from a web page, so they use the name box below
// and save to their normal downloads folder.
const CAN_PICK_SAVE_LOCATION = typeof window.showSaveFilePicker === 'function';
async function pickSaveHandle(suggestedName) {
  try {
    return await window.showSaveFilePicker({
      suggestedName,
      types: [{ description: 'Tab-separated text', accept: { 'text/plain': ['.txt'] } }]
    });
  } catch (err) {
    if (err && err.name === 'AbortError') return null;   // you closed the window: nothing is saved
    return undefined;                                    // not allowed here: fall back to a normal download
  }
}
document.getElementById('fileNameHint').hidden = CAN_PICK_SAVE_LOCATION;

// Tab-separated files open straight back in MothMate and match a MapMate export. CSV is for
// spreadsheets; a cell is quoted when it holds a comma, a quote or a line break.
const savedFormat = loadJSON(NS + 'exportFormat', 'tsv');
let exportFormat = ['tsv', 'csv', 'nbn'].includes(savedFormat) ? savedFormat : 'tsv';

// NBN Exchange Format: the comma-separated file county recorders and iRecord import.
// Column names follow the published v1 set. If a recorder's import rejects this, the fix is
// this one list, not the logic below. Dates are ISO, and the record key is our stable UUID so
// a re-sent file updates the same record instead of duplicating it.
const NBN_COLUMNS = [
  'RecordKey', 'Taxon', 'Common_Name', 'Taxon_Group', 'Site_Name', 'Grid_Reference', 'Vice_County',
  'Latitude', 'Longitude', 'Date', 'Recorded_By', 'Determiner', 'Life_Stage', 'Sex', 'Quantity',
  'Comment', 'Record_Source'
];
function isoDate(v) {
  const p = parseDateParts(v);
  return p && p.d && p.m && p.y ? `${p.y}-${pad2(p.m)}-${pad2(p.d)}` : '';
}
function nbnQuote(value) {
  const text = String(value ?? '').trim();
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}
function nbnNote(r) {
  // The format has no columns for these, so they travel in the notes rather than being lost.
  const extra = [r.method && `Method: ${r.method}`, r.reference && `Ref: ${r.reference}`,
    r.status && r.status !== 'Not recorded' && `Status: ${r.status}`].filter(Boolean);
  return [r.comment, ...extra].filter(Boolean).join(' | ');
}
function nbnRow(r) {
  const lat = r.site_latitude, lon = r.site_longitude;
  return [
    r.record_uuid, r.taxon, r.common, r.record_group || 'Moths',
    r.location || r.site_name, r.grid_reference || r.site_grid_reference, r.vice_county || r.site_vice_county,
    lat === null || lat === undefined ? '' : lat, lon === null || lon === undefined ? '' : lon,
    isoDate(r.date), r.recorder, r.determiner,
    r.stage === 'Not recorded' ? '' : r.stage, r.sex === 'Not Recorded' ? '' : r.sex,
    qtyOf(r), nbnNote(r), r.source || 'MothMate'
  ];
}
function nbnHead() { return NBN_COLUMNS.join(','); }
function nbnLine(r) { return nbnRow(r).map(nbnQuote).join(','); }

function exportFile() {
  if (exportFormat === 'nbn') return { csv: true, ext: '.csv', type: 'text/csv;charset=utf-8', head: nbnHead(), line: nbnLine };
  const csv = exportFormat === 'csv';
  const sep = csv ? ',' : '\t';
  const cell = value => {
    const text = String(value ?? '');
    return csv && /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  return { csv, ext: csv ? '.csv' : '.txt', type: csv ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8',
    line: r => EXPORT_COLUMNS.map(([, k]) => cell(exportCell(k, r))).join(sep),
    head: EXPORT_COLUMNS.map(c => cell(c[0])).join(sep) };
}
async function downloadRows(rows, filtered, noteId) {   // rows: every record to save, in the order wanted (not just the rows on screen)
  if (!rows.length) return;
  const now = new Date();
  const stamp = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const format = exportFile();
  const defaultBase = exportFormat === 'nbn'
    ? `Mothmate_NBN_${stamp}`
    : `Mothmate_records${filtered && hasActiveFilters() ? '_filtered' : ''}_${stamp}`;
  const note = document.getElementById(noteId || 'deleteStatus');
  const buildBlob = () => {
    const lines = [format.head];
    rows.forEach(r => lines.push(format.line(r)));
    // the byte-order mark is what makes Excel read the file as UTF-8 rather than mojibake
    return new Blob([(format.csv ? '\ufeff' : '') + lines.join('\r\n') + '\r\n'], { type: format.type });
  };

  if (CAN_PICK_SAVE_LOCATION) {
    // opened straight from the click, which the browser requires
    const handle = await pickSaveHandle(defaultBase + format.ext);
    if (handle === null) return;   // cancelled
    if (handle) {
      try {
        const w = await handle.createWritable();
        await w.write(buildBlob());
        await w.close();
        note.textContent = `Saved ${handle.name}.`;
        note.className = 'status success';
      } catch (err) {
        note.textContent = 'Could not save the file: ' + (err && err.message ? err.message : err);
        note.className = 'status error';
      }
      return;
    }
  }
  const filename = await askFileName(defaultBase, format.ext);
  if (!filename) return;   // cancelled
  saveBlobAs(buildBlob(), filename);
}
document.getElementById('downloadFiltered').onclick = () => downloadRows(getFilteredRecords(), true);

// ========== SEARCH & CLEAR ==========
let _renderTimer = null;
function debouncedRender() { clearTimeout(_renderTimer); _renderTimer = setTimeout(renderAllRecords, 200); }
SEARCH_FIELDS.filter(f => f.type !== 'multi').forEach(f => {
  document.getElementById(f.input).oninput = debouncedRender;
});

document.getElementById('btnShowMore').onclick = () => { renderLimit += RENDER_STEP; renderAllRecords(); };
document.getElementById('btnShowAll').onclick = () => {
  showAllRecords = true;
  renderAllRecords();
};
document.getElementById('btnShowLatest').onclick = () => {
  showAllRecords = false;
  renderAllRecords();
  window.scrollTo({ top: 0 });
};

document.getElementById('exactNames').checked = exactNames;
document.getElementById('exactNames').onchange = (e) => {
  exactNames = e.target.checked;
  saveJSON(NS + 'exactNames', exactNames);
  renderAllRecords();
};
document.getElementById('clearSearch').onclick = () => {
  SEARCH_FIELDS.forEach(f => {
    if (f.type === 'multi') {
      selectedMultiFilters.get(f.field).clear();
      const filter = MULTI_FILTERS.find(item => item.field === f.field);
      document.getElementById(filter.search).value = '';
      renderMultiFilterOptions(filter);
    } else {
      document.getElementById(f.input).value = '';
      if (f.type === 'name') {
        const config = SEARCH_NAME_FIELDS.find(item => item.input === f.input);
        renderSearchNameOptions(config, '');
      }
    }
  });
  renderAllRecords();
};

// Select all / deselect all
document.getElementById('selectAll').onchange = document.getElementById('selectAllHead').onchange = (e) => {
  const checked = e.target.checked;
  const filtered = getFilteredRecords();   // every record matching the current filters (all records if none), shown or not
  if (checked) {
    filtered.forEach(r => selectedRecords.add(String(r.id)));
  } else {
    filtered.forEach(r => selectedRecords.delete(String(r.id)));
  }
  renderAllRecords();
};

// Delete selected. A typed count stands in for a plain confirm(): a stray click (or a
// mis-aimed keyboard shortcut) cannot clear a large selection.
const bulkDeleteModal = document.getElementById('bulkDeleteModal');
const bulkDeleteInput = document.getElementById('bulkDeleteCount');
const bulkDeleteGo = document.getElementById('bulkDeleteConfirm');
let pendingBulkDelete = 0;

function closeBulkDelete() {
  bulkDeleteModal.hidden = true;
  bulkDeleteInput.value = '';
  bulkDeleteGo.disabled = true;
  pendingBulkDelete = 0;
}

document.getElementById('deleteSelected').onclick = () => {
  const count = selectedRecords.size;
  if (!count) return;
  const noun = count === 1 ? 'record' : 'records';
  pendingBulkDelete = count;
  document.getElementById('bulkDeleteMessage').textContent =
    `You have selected ${count} ${noun}. You will be able to undo this for a few seconds.`;
  document.getElementById('bulkDeleteDetail').textContent = `Type ${count} in the box to confirm.`;
  bulkDeleteInput.value = '';
  bulkDeleteGo.disabled = true;
  bulkDeleteModal.hidden = false;
  bulkDeleteInput.focus();
};
bulkDeleteInput.oninput = () => {
  bulkDeleteGo.disabled = bulkDeleteInput.value.trim() !== String(pendingBulkDelete);
};
bulkDeleteInput.onkeydown = (e) => {
  if (e.key === 'Enter' && !bulkDeleteGo.disabled) bulkDeleteGo.click();
  if (e.key === 'Escape') closeBulkDelete();
};
document.getElementById('bulkDeleteCancel').onclick = closeBulkDelete;
bulkDeleteGo.onclick = async () => {
  if (bulkDeleteGo.disabled || bulkDeleteInput.value.trim() !== String(pendingBulkDelete)) return;
  bulkDeleteGo.disabled = true;
  closeBulkDelete();
  await deleteSelectedRecords();
};

// Deleting should feel instant: take the rows out of the list straight away and hand back a
// function that puts the exact same objects back if the server refuses. The server stays the
// authority; this only avoids a wait that usually succeeds.
function optimisticallyRemove(ids) {
  const snapshot = allRecords;
  const gone = new Set([...ids].map(String));
  allRecords = allRecords.filter(r => !gone.has(String(r.id)));
  if (recordsLoaded) renderAllRecords();
  return () => { allRecords = snapshot; if (recordsLoaded) renderAllRecords(); };
}

async function deleteSelectedRecords() {
  const status = document.getElementById('deleteStatus');
  status.textContent = 'Deleting...';
  status.className = 'status';
  const removed = allRecords.filter(r => selectedRecords.has(String(r.id)));   // kept so Undo can put them back
  const putBack = optimisticallyRemove(removed.map(r => r.id));

  try {
    await deleteRecords(selectedRecords);
    selectedRecords.clear();
    status.textContent = 'Deleted.';
    status.className = 'status success';
    offerUndo(removed);
    await refreshAfterWrite();
  } catch (err) {
    putBack();
    status.textContent = 'Delete failed: ' + err.message;
    status.className = 'status error';
    toast('Delete failed: ' + err.message, { type: 'error' });
  }
}

// Confirm single delete
document.getElementById('confirmCancel').onclick = () => {
  document.getElementById('confirmModal').hidden = true;
  pendingDeleteId = null;
};
document.getElementById('confirmOk').onclick = async () => {
  document.getElementById('confirmModal').hidden = true;
  if (!pendingDeleteId) return;
  const id = pendingDeleteId;
  pendingDeleteId = null;                        // a second click on Delete does nothing
  const removed = allRecords.filter(r => String(r.id) === String(id));
  const putBack = optimisticallyRemove([id]);

  try {
    await deleteRecord(id);
    selectedRecords.delete(id);
    offerUndo(removed);
    await refreshAfterWrite();
  } catch (err) {
    putBack();
    toast('Delete failed: ' + err.message, { type: 'error' });
  }
};

// ========== IMPORT FILE PARSING ==========
// Quote-aware parser, so a site like "Back garden, Ware" stays in one column
function parseDelimited(text, sep) {
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === sep) {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim() !== ''));
}

// Default column order of a MapMate export; if the file has a header row the columns are found by name instead
const IMPORT_COLUMNS = [
  { key: 'code',           names: ['code', 'species code', 'taxon code'] },
  { key: 'taxon',          names: ['taxon', 'species', 'scientific name', 'latin name', 'latin', 'scientificname'] },
  { key: 'common',         names: ['vernacular', 'vernacular name', 'common name', 'common', 'english name'] },
  { key: 'location',       names: ['site', 'site name', 'location', 'locality', 'sitename'] },
  { key: 'grid_reference', names: ['gridref', 'grid ref', 'grid reference', 'grid', 'os grid ref', 'osgr', 'gridreference'] },
  { key: 'vice_county',    names: ['vice county', 'vice-county', 'vc', 'vicecounty'] },
  { key: 'quantity',       names: ['quantity', 'qty', 'count', 'number', 'abundance', 'no', 'no.'] },
  { key: 'stage',          names: ['stage', 'life stage', 'lifestage'] },
  { key: 'date',           names: ['date', 'observation date', 'recorded date', 'date recorded', 'record date'] },
  { key: 'recorder',       names: ['recorder', 'observer', 'recorded by'] },
  { key: 'determiner',     names: ['determiner', 'determined by', 'identified by'] },
  { key: 'method',         names: ['method', 'sampling method', 'trap'] },
  { key: 'comment',        names: ['comment', 'comments', 'notes', 'note', 'remarks'] },
  { key: 'sex',            names: ['sex', 'gender'] },
  { key: 'status',         names: ['status', 'record status', 'breeding status'] },
  { key: 'reference',      names: ['reference', 'references', 'ref', 'source reference'] },
  { key: 'record_group',   names: ['group', 'record group', 'taxon group', 'recording group'] }
];

// ---- readers: every format ends up as rows of cells, which recordsFromRows() turns into records ----
function rowsFromJson(text) {
  const t = text.trim();
  if (!t || (t[0] !== '[' && t[0] !== '{')) return null;
  let data;
  try { data = JSON.parse(t); } catch { return null; }
  if (!Array.isArray(data) && data && typeof data === 'object') {
    data = data.records || data.data || data.rows || Object.values(data).find(Array.isArray);
  }
  if (!Array.isArray(data) || !data.length) return null;
  if (Array.isArray(data[0])) return data;
  if (typeof data[0] !== 'object' || data[0] === null) return null;
  const keys = [];
  data.slice(0, 200).forEach(o => Object.keys(o || {}).forEach(k => { if (!keys.includes(k)) keys.push(k); }));
  return [keys, ...data.map(o => keys.map(k => (o && o[k] != null) ? o[k] : ''))];
}

function rowsFromDelimitedText(text) {
  text = text.replace(/^\uFEFF/, '');
  const eol = text.search(/[\r\n]/);
  const firstLine = eol === -1 ? text : text.slice(0, eol);
  const count = ch => firstLine.split(ch).length - 1;
  let sep = ',';
  if (count('\t') > 0) sep = '\t';
  else if (count(';') > count(',')) sep = ';';
  else if (count('|') > count(',')) sep = '|';
  return parseDelimited(text, sep);
}

// bytes -> text: handles UTF-16 (Excel "Unicode text"), UTF-8 and older Windows-1252 files
function decodeBytes(buf) {
  const b = new Uint8Array(buf);
  if (b.length >= 2 && b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(b);
  if (b.length >= 2 && b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch { return new TextDecoder('windows-1252').decode(b); }
}

// Excel reading uses the pinned, self-hosted read-excel-file library, loaded only for .xlsx imports
function loadXlsx() {
  if (window.readXlsxFile) return Promise.resolve(window.readXlsxFile);
  return Promise.reject(new Error('Could not load the spreadsheet reader. Refresh the page and try again, or save the sheet as CSV.'));
}

// Spreadsheet date cells are day numbers (days since 30 Dec 1899); show them as dd/mm/yyyy
function excelSerialToDate(n) {
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000);
  return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

const headerLabel = h => String(h ?? '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.:]+$/, '');
// True when a and b differ by no more than one inserted, missing or changed letter.
function oneLetterOff(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}
// The record field a header cell names: an exact name first, then a one-letter typo in a longer
// single-word name (a hand-typed "venacular" still finds "vernacular").
function headerField(cell) {
  const h = headerLabel(cell);
  if (!h) return null;
  for (const c of IMPORT_COLUMNS) if (c.names.includes(h)) return c.key;
  if (h.length < 5 || /\s/.test(h)) return null;
  for (const c of IMPORT_COLUMNS) if (c.names.some(n => n.length >= 5 && !/\s/.test(n) && oneLetterOff(h, n))) return c.key;
  return null;
}
// Maps a row of headings to record fields. Returns the column index for each field and how many
// fields were found.
function headerMapping(row) {
  const byName = {};
  let matched = 0;
  IMPORT_COLUMNS.forEach(c => {
    let i = row.findIndex(h => c.names.includes(headerLabel(h)));
    if (i < 0) i = row.findIndex(h => headerField(h) === c.key);
    if (i >= 0) { byName[c.key] = i; matched++; }
  });
  return { byName, matched };
}
const HEADER_NAMES = new Set(IMPORT_COLUMNS.flatMap(c => c.names));
// Quick test for the common case: at least two cells are spelled exactly like column names.
// Keeps the full check below off the thousands of ordinary data rows in a large file.
const mightBeHeader = row => row.filter(cell => HEADER_NAMES.has(headerLabel(cell))).length >= 2;
// A row of headings sitting among the data (typed by hand, or left at the bottom of a sheet)
// has several column names and no dates or plain numbers. A real record can hold a word that
// doubles as a column name, but then its date or quantity gives it away.
function isHeaderRow(row) {
  if (!mightBeHeader(row) || headerMapping(row).matched < 3) return false;
  return !row.some(cell => typeof cell === 'number' || cell instanceof Date ||
    /^\d{1,4}[\/.-]\d{1,2}[\/.-]\d{1,4}$/.test(String(cell ?? '').trim()));
}

// Turns rows of cells into records. Uses the header row to find columns by name when there is
// one, skips any further heading rows, and otherwise reads the columns in MapMate's own order.
function recordsFromRows(rows) {
  rows = rows.filter(r => Array.isArray(r) && r.some(x => String(x ?? '').trim() !== ''));
  if (rows.length === 0) return [];

  const headerAt = rows.findIndex(r => {
    if (!mightBeHeader(r)) return false;
    const h = headerMapping(r);
    return h.matched >= 3 && (h.byName.taxon !== undefined || h.byName.common !== undefined);
  });

  let idx, dataRows;
  if (headerAt >= 0) {
    idx = headerMapping(rows[headerAt]).byName;
    dataRows = rows.slice(headerAt + 1);
  } else {
    idx = {};
    IMPORT_COLUMNS.forEach((c, i) => { idx[c.key] = i; });
    dataRows = rows;
  }
  dataRows = dataRows.filter(row => !isHeaderRow(row));

  const records = [];
  for (const row of dataRows) {
    const get = key => {
      const v = idx[key] === undefined ? '' : row[idx[key]];
      if (v === null || v === undefined) return '';
      if (typeof v === 'number') return (key === 'date' && v > 20000 && v < 80000) ? excelSerialToDate(v) : String(v);
      if (v instanceof Date) return `${pad2(v.getDate())}/${pad2(v.getMonth() + 1)}/${v.getFullYear()}`;
      return String(v).trim();
    };
    if (!get('taxon') && !get('common')) continue;
    records.push({
      code: get('code'),
      taxon: get('taxon'),
      common: get('common'),
      location: get('location'),
      grid_reference: get('grid_reference'),
      vice_county: get('vice_county'),
      quantity: parseQty(get('quantity')),
      stage: get('stage') || 'Adult',
      status: get('status') || 'Not recorded',
      reference: get('reference'),
      date: parseDate(get('date')),
      recorder: get('recorder'),
      determiner: get('determiner'),
      method: get('method'),
      comment: get('comment'),
      sex: get('sex'),
      record_group: (g => /plant|flora|botan/i.test(g) ? 'Plants' : /other|wildlife|bird|mammal|insect|fung/i.test(g) ? 'Other wildlife' : 'Moths')(get('record_group'))
    });
  }
  return records;
}

// Text files: JSON, or tab / comma / semicolon / pipe separated
function parseFileContent(text) {
  const jsonRows = rowsFromJson(text);
  return recordsFromRows(jsonRows || rowsFromDelimitedText(text));
}

// Spreadsheet import uses read-excel-file and .xlsx files. read-excel-file 8 and later hands back
// every sheet as { sheet: name, data: rows }; plain rows are still accepted in case that changes.
// Reads every sheet and keeps the one with the most records.
async function parseWorkbook(buf) {
  const readXlsxFile = await loadXlsx();
  const result = await readXlsxFile(buf);
  const sheets = Array.isArray(result) && result.length && result.every(s => s && Array.isArray(s.data))
    ? result.map(s => ({ name: String(s.sheet ?? ''), rows: s.data }))
    : [{ name: '', rows: Array.isArray(result) ? result : [] }];
  let best = { name: '', records: [] };
  for (const s of sheets) {
    const records = recordsFromRows(s.rows || []);
    if (records.length > best.records.length) best = { name: s.name, records };
  }
  return { records: best.records, sheet: best.name, sheetNames: sheets.map(s => s.name).filter(Boolean) };
}

// What makes two records "the same record". NOTE: the Code column is NOT used — in a MapMate export it
// is the species code, so every record of a species shares it.
// `base` is the sighting itself; `recorder` and `determiner` are kept apart so the importer can
// tell an exact duplicate from a row that only differs in who found or named it.
function recordFields(r) {
  const clean = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return {
    base: [
      parseDate(r.date),
      r.taxon || r.common,
      r.location,
      String(r.grid_reference ?? '').replace(/\s+/g, ''),
      qtyOf(r),
      r.stage,
      r.method,
      /^(not recorded)?$/i.test(String(r.sex ?? '').trim()) ? '' : r.sex
    ].map(clean).join('|'),
    recorder: clean(r.recorder),
    determiner: clean(r.determiner)
  };
}
const fullRecordKey = f => f.base + '|' + f.recorder + '|' + f.determiner;
// The Add form's "looks like a duplicate" nudge uses the sighting and recorder only, as before.
function recordKey(r) { const f = recordFields(r); return f.base + '|' + f.recorder; }

// Splits file rows into ones to add, ones already in the library, and near matches: rows that
// agree with a saved record on date, species, site, grid reference, quantity, stage, method and
// sex but differ in recorder or determiner. Near matches are returned separately so the caller
// can ask what to do with them rather than deciding silently. It counts matches, so if you have
// 2 identical rows in your library and the file has 3, one is added.
function splitNewAndExisting(records) {
  const pool = new Map();   // base -> remaining saved records with that sighting
  allRecords.forEach(r => {
    const f = recordFields(r);
    if (!pool.has(f.base)) pool.set(f.base, []);
    pool.get(f.base).push(fullRecordKey(f));
  });
  const fresh = [], existing = [], near = [];
  records.forEach(r => {
    const f = recordFields(r);
    const keys = pool.get(f.base) || [];
    const same = keys.indexOf(fullRecordKey(f));
    if (same >= 0) { keys.splice(same, 1); existing.push(r); }
    else if (keys.length) near.push(r);
    else fresh.push(r);
  });
  return { fresh, existing, near };
}

// File input / dropzone handling
const SPREADSHEET_EXT = /\.xlsx$/i;
function isSpreadsheetBytes(buf) {
  const b = new Uint8Array(buf.slice(0, 4));
  return b[0] === 0x50 && b[1] === 0x4B && b[2] === 0x03 && b[3] === 0x04;
}

async function handleFile(file) {
  const status = document.getElementById('importStatus');
  status.textContent = `Reading ${file.name}...`;
  status.className = 'status';
  document.getElementById('importPreview').hidden = true;
  try {
    const buf = await file.arrayBuffer();
    let records, sheetNote = '';
    let emptyNote = 'No records found in file. Check that it has a Taxon or Vernacular name column.';
    if (SPREADSHEET_EXT.test(file.name) || isSpreadsheetBytes(buf)) {
      const out = await parseWorkbook(buf);
      records = out.records;
      if (out.sheet) sheetNote = ` (sheet "${out.sheet}")`;
      if (out.sheetNames.length > 1) {
        emptyNote = `No records found in any of the sheets (${out.sheetNames.map(n => `"${n}"`).join(', ')}). ` +
          'Check that one has a Taxon or Vernacular name column.';
      }
    } else {
      records = parseFileContent(decodeBytes(buf));
    }
    previewRecords = records;

    if (previewRecords.length === 0) {
      status.textContent = emptyNote;
      status.className = 'status error';
      return;
    }
    status.textContent = '';

    const { existing, near } = splitNewAndExisting(previewRecords);

    document.getElementById('previewSummary').textContent =
      `${file.name}${sheetNote}: ${previewRecords.length} record(s) found (${existing.length} already in your library will be skipped)`;

    // Near matches are never skipped or added without being asked: every file starts on Skip.
    document.getElementById('importNear').hidden = !near.length;
    document.getElementById('importNearSkip').checked = true;
    if (near.length) document.getElementById('importNearText').textContent =
      `${near.length} row${near.length === 1 ? '' : 's'} match${near.length === 1 ? 'es' : ''} a record already in your library on date, species, site, grid reference, quantity, stage, method and sex, but ${near.length === 1 ? 'has' : 'have'} a different recorder or determiner.`;

    const previewRows = previewRecords.slice(0, 5).map(r => `
      <tr>
        <td>${escapeHtml(r.date)}</td>
        <td>${escapeHtml(r.taxon || r.common)}</td>
        <td>${escapeHtml(r.location)}</td>
        <td>${r.quantity}</td>
        <td>${escapeHtml(r.stage)}</td>
        <td>${escapeHtml(r.recorder)}</td>
      </tr>
    `).join('');

    document.getElementById('previewBody').innerHTML = previewRows;
    document.getElementById('previewMore').textContent =
      previewRecords.length > 5 ? `...and ${previewRecords.length - 5} more` : '';

    document.getElementById('importPreview').hidden = false;
  } catch (err) {
    previewRecords = [];
    status.textContent = 'Could not read that file: ' + err.message;
    status.className = 'status error';
  }
}

document.getElementById('fileInput').onchange = (e) => {
  if (e.target.files[0]) handleFile(e.target.files[0]);
  e.target.value = '';   // so choosing the same file again still triggers a fresh read
};

const dropZone = document.getElementById('dropZone');
dropZone.onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); document.getElementById('fileInput').click(); }
};
dropZone.ondragover = (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
};
dropZone.ondragleave = () => dropZone.classList.remove('dragover');
dropZone.ondragend = () => dropZone.classList.remove('dragover');
dropZone.ondrop = (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
};

// Cancel import
document.getElementById('cancelImport').onclick = () => {
  document.getElementById('importPreview').hidden = true;
  document.getElementById('fileInput').value = '';
  previewRecords = [];
  document.getElementById('import-reference').value = '';
  document.getElementById('importStatus').textContent = '';
};

// Do import
document.getElementById('doImport').onclick = async () => {
  const status = document.getElementById('importStatus');
  const btn = document.getElementById('doImport');
  if (previewRecords.length === 0) return;

  status.textContent = 'Saving...';
  status.className = 'status';
  btn.disabled = true;
  const importUuids = new Set();   // filled before the first request, so a part-saved import can still be undone

  try {
    await fetchRecordsQuiet();   // work from what is really in the database right now

    const { fresh, existing, near } = splitNewAndExisting(previewRecords);
    const skipNear = document.getElementById('importNearSkip').checked;
    const nearSkipped = skipNear ? near.length : 0;
    if (!skipNear) fresh.push(...near);

    if (fresh.length === 0) {
      status.textContent = `No new records to add. All ${existing.length + nearSkipped} already in your library` +
        (nearSkipped ? ' (the near matches were skipped by your choice; untick Skip to add them).' : '.');
      status.className = 'status success';
      return;
    }

    // a reference typed above goes on every new record that doesn't already have one, and is remembered in Manage references
    const importRef = document.getElementById('import-reference').value.trim();
    if (importRef) {
      fresh.forEach(r => { if (!String(r.reference ?? '').trim()) r.reference = importRef; });
      if (!references.includes(importRef)) { references.push(importRef); saveJSON(REFERENCES_KEY, references); }
    }

    // Each new row gets its UUID here, not on the server, so this exact import can be found and
    // undone afterwards. The server keeps a valid UUID it is given, so the marks survive the trip.
    fresh.forEach(r => {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(r.record_uuid || ''))) r.record_uuid = newUuid();
      importUuids.add(String(r.record_uuid).toLowerCase());
    });

    // Send in chunks so a big file doesn't become one enormous request. 5,000 keeps each
    // database transaction well inside its timeout (measured: about 3.4 s). The server will
    // split a chunk further if one is ever too big.
    const CHUNK = 5000;
    const result = { saved: 0, skipped: 0 };
    try {
      for (let i = 0; i < fresh.length; i += CHUNK) {
        status.textContent = `Saving... ${Math.min(i, fresh.length).toLocaleString()} of ${fresh.length.toLocaleString()}`;
        const part = await saveRecords(fresh.slice(i, i + CHUNK));
        result.saved += part.saved || 0;
        result.skipped += part.skipped || 0;
      }
    } catch (saveErr) {
      // A later chunk failed (a dropped connection or the rate limit, say). Earlier chunks are
      // already in the library, so show them and offer Undo instead of leaving a half import
      // sitting there with no way back.
      if (!result.saved) throw saveErr;
      await refreshAfterWrite().catch(() => {});
      const added = allRecords.filter(r => importUuids.has(String(r.record_uuid || '').toLowerCase()));
      if (added.length) offerImportUndo(added);
      status.textContent = `Saved ${result.saved.toLocaleString()} record(s), then the upload stopped: ${saveErr.message}` +
        (added.length ? ' Use Undo import to take the saved records back out.' : '');
      status.className = 'status error';
      return;
    }
    const skipped = existing.length + nearSkipped + (result.skipped || 0);
    status.textContent = `${result.saved} record(s) saved` + (skipped ? `, ${skipped} skipped (already in your library).` : '.');
    status.className = 'status success';

    document.getElementById('importPreview').hidden = true;
    document.getElementById('fileInput').value = '';
    document.getElementById('import-reference').value = '';
    previewRecords = [];

    // Any place name in the imported records becomes a saved site, so the Sites page and the
    // dashboard map fill themselves in without extra typing.
    let sitesSaved = 0;
    try {
      const made = await siteRequest('/api/sites/from-records', 'POST', {});
      sitesSaved = Number(made.created) || 0;
      if (sitesSaved) await loadServerSites();
    } catch (siteErr) {
      console.warn('Could not save sites from the import:', siteErr);
    }
    if (sitesSaved) status.textContent += ` ${sitesSaved} new site${sitesSaved === 1 ? '' : 's'} saved from those records.`;

    await refreshAfterWrite();

    // Undo puts this import in the recovery bin; nothing is erased and it can be restored for 30 days.
    const added = allRecords.filter(r => importUuids.has(String(r.record_uuid || '').toLowerCase()));
    if (added.length) offerImportUndo(added);
  } catch (err) {
    status.textContent = 'Could not save: ' + err.message;
    status.className = 'status error';
  } finally {
    btn.disabled = false;
  }
};

// ========== INITIAL LOAD ==========
refreshSpeciesLinks();
// The record list is fetched the first time it is needed (All Records or Add Record), not
// on sign-in, so a large account does not have to download everything to see the dashboard.
function loadRecordsIfNeeded() {
  if (recordsLoaded) { markRecordsReady(); return Promise.resolve(); }
  if (recordsPromise) return recordsPromise;
  const allBody = document.getElementById('allList');
  allBody.setAttribute('aria-busy', 'true');
  recordsLoading = true; recordsLoadFailed = false;
  renderAllRecords();
  recordsPromise = loadAllRecords()
    .catch(err => {
      console.error('Failed to load records:', err);
      recordsLoadFailed = true;
    })
    .finally(() => {
      recordsLoading = false; recordsPromise = null;
      allBody.removeAttribute('aria-busy');
      markRecordsReady();
      renderAllRecords();
    });
  return recordsPromise;
}

function initialLoad() {
  // Never leave the loading screen covering the app if a request stalls.
  loadScreenTimer = setTimeout(markRecordsReady, 30000);
  // The dashboard paints from its own endpoint first so it is never held up by the record
  // list. The list then loads straight after, in the background, so opening All Records
  // shows the real totals at once instead of an empty table.
  updateDashboard()
    .catch(err => console.error('Failed to load the dashboard:', err))
    .finally(() => { loadRecordsIfNeeded().catch(() => {}); });
}
if (auth) {
  syncSettingsFromAccount();
  loadServerSites().then(synced => {
    if (!synced) toast('Could not sync your saved sites. Open Manage sites to retry.', { type: 'error' });
  });
  initialLoad();
}

// ========== SHARED AUTOCOMPLETE AND SELECT DROPDOWNS ==========
(function setupComboMenus() {
  const menu = document.createElement('div');
  menu.id = 'combo-menu'; menu.className = 'combo-menu'; menu.hidden = true; menu.setAttribute('role', 'listbox');
  document.body.appendChild(menu);
  let owner = null, shown = [], active = -1;
  const optionsOf = input => {
    const dl = document.getElementById(input.dataset.list);
    return dl ? [...dl.options].map(o => ({ value: o.value, label: o.label || o.value })).filter(o => o.value) : [];
  };
  function close() {
    if (owner) { owner.setAttribute('aria-expanded', 'false'); owner.removeAttribute('aria-activedescendant'); }
    menu.hidden = true; owner = null; shown = []; active = -1;
  }
  function position(element) {
    const r = element.getBoundingClientRect();
    menu.style.left = r.left + 'px'; menu.style.top = r.bottom + 'px'; menu.style.width = r.width + 'px';
    menu.style.maxHeight = Math.max(120, Math.min(320, window.innerHeight - r.bottom - 10)) + 'px';
  }
  function paint() {
    menu.innerHTML = shown.map((item, i) => `<div id="combo-option-${i}" role="option" aria-selected="${i === active}"${item.disabled ? ' aria-disabled="true"' : ''} data-i="${i}" class="${[i === active ? 'active' : '', item.disabled ? 'disabled' : ''].filter(Boolean).join(' ')}">${escapeHtml(item.label)}</div>`).join('');
    const el = menu.children[active];
    if (owner) {
      if (el) { owner.setAttribute('aria-activedescendant', el.id); el.scrollIntoView({ block: 'nearest' }); }
      else owner.removeAttribute('aria-activedescendant');
    }
  }
  function show(element, items, selected = -1) {
    if (!items.some(item => !item.disabled)) return close();
    if (owner && owner !== element) close();
    owner = element; shown = items; active = selected;
    element.setAttribute('aria-controls', menu.id);
    element.setAttribute('aria-expanded', 'true');
    position(element); menu.hidden = false; paint();
  }
  function openInput(input, all) {
    if (input.readOnly || input.disabled) return close();
    const q = all ? '' : input.value.trim().toLowerCase();
    const opts = optionsOf(input);
    const matches = (q ? opts.filter(item => `${item.value} ${item.label}`.toLowerCase().includes(q)) : opts).slice(0, 300);
    if (!matches.length || (q && matches.length === 1 && matches[0].value.toLowerCase() === q)) return close();
    show(input, matches.map(item => ({ ...item, disabled: false })));
  }
  function openSelect(select, highlightCurrent = false) {
    if (select.disabled) return close();
    const options = [...select.options].map((option, index) => ({
      value: option.value,
      label: option.textContent.trim(),
      index,
      disabled: option.disabled || Boolean(option.parentElement.disabled)
    }));
    if (!options.length) return close();
    let selected = options.findIndex(item => item.index === select.selectedIndex && !item.disabled);
    if (selected < 0) selected = options.findIndex(item => !item.disabled);
    show(select, options, highlightCurrent ? selected : -1);
  }
  function move(direction) {
    let i = active;
    do {
      i = i < 0 ? (direction > 0 ? 0 : shown.length - 1) : i + direction;
      if (i < 0 || i >= shown.length) return;
    } while (shown[i].disabled);
    active = i; paint();
  }
  function choose(item) {
    const element = owner;
    if (!element || !item || item.disabled) return;
    if (element.tagName === 'SELECT') {
      const changed = element.selectedIndex !== item.index;
      element.selectedIndex = item.index;
      if (changed) {
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } else {
      element.value = item.value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
      element.dispatchEvent(new Event('change', { bubbles: true }));
    }
    close();
  }
  function onKeydown(element, e, isSelect) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const direction = e.key === 'ArrowDown' ? 1 : -1;
      if (menu.hidden || owner !== element) {
        if (isSelect) openSelect(element, true);
        else openInput(element, true);
        if (menu.hidden) return;
      }
      e.preventDefault(); move(direction);
    } else if (isSelect && (e.key === 'Home' || e.key === 'End')) {
      if (menu.hidden || owner !== element) openSelect(element);
      if (menu.hidden) return;
      e.preventDefault();
      active = e.key === 'Home'
        ? shown.findIndex(item => !item.disabled)
        : shown.map(item => !item.disabled).lastIndexOf(true);
      paint();
    } else if (isSelect && (e.key === ' ' || e.key === 'Enter') && (menu.hidden || owner !== element)) {
      e.preventDefault(); openSelect(element, true);
    } else if ((e.key === 'Enter' || (isSelect && e.key === ' ')) && !menu.hidden && owner === element && active >= 0) {
      e.preventDefault(); choose(shown[active]);
    } else if (e.key === 'Escape' && !menu.hidden && owner === element) {
      e.preventDefault(); close();
    }
  }
  document.querySelectorAll('input[data-list]').forEach(input => {
    input.addEventListener('input', () => openInput(input, false));
    input.addEventListener('click', () => { if (owner === input && !menu.hidden) close(); else openInput(input, true); });
    input.addEventListener('combo:refresh', () => { if (document.activeElement === input) openInput(input, false); });
    input.addEventListener('blur', close);
    input.addEventListener('keydown', e => onKeydown(input, e, false));
  });
  document.querySelectorAll('select').forEach(select => {
    select.addEventListener('pointerdown', e => {
      if (e.button !== 0 || select.disabled) return;
      e.preventDefault();
      select.focus({ preventScroll: true });
      if (owner === select && !menu.hidden) close(); else openSelect(select);
    });
    select.addEventListener('click', e => e.preventDefault());
    select.addEventListener('blur', close);
    select.addEventListener('keydown', e => onKeydown(select, e, true));
  });
  menu.addEventListener('mousedown', e => e.preventDefault());   // keep focus in the box
  menu.addEventListener('click', e => { const d = e.target.closest('[data-i]'); if (d && menu.contains(d)) choose(shown[+d.dataset.i]); });
  window.addEventListener('scroll', e => {
    if (!owner || menu.contains(e.target)) return;
    const r = owner.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= window.innerHeight) close();
    else position(owner);
  }, true);
  window.addEventListener('resize', close);
})();


// ========== SETTINGS ==========
const PREFS_KEY = NS + 'prefs';
const prefs = Object.assign({ group: 'Moths', recorder: '', determiner: '', method: '', density: 'comfortable', size: 'normal' }, loadJSON(PREFS_KEY, {}));
delete prefs.idle;   // an old per-device sign-out choice: the 30-minute limit is fixed on the server
const savePrefs = () => saveJSON(PREFS_KEY, prefs);
const $s = id => document.getElementById(id);
function flash(el, text, isErr) { el.textContent = text || ''; el.className = 'status' + (text ? (isErr ? ' error' : ' success') : ''); }

// ----- the Moths / Plants / Other wildlife switch on Add Record -----
const stageSel = formControl('stage'), STAGE_MOTH_HTML = stageSel.innerHTML;
const STAGE_PLANT_HTML = ['Not recorded', 'Seedling', 'Vegetative', 'Flowering', 'Fruiting', 'Seeding', 'Dormant', 'Dead']
  .map((v, i) => `<option value="${v}"${i === 0 ? ' selected' : ''}>${v}</option>`).join('');
const GROUP_TEXT = {
  'Moths': { taxon: 'Scientific name', common: 'Common name', qty: 'Quantity' },
  'Plants': { taxon: 'Scientific name', common: 'Common name', qty: 'Count' },
  'Other wildlife': { taxon: 'Scientific name', common: 'Common name', qty: 'Count' }
};
function setGroup(g) {
  if (!GROUP_TEXT[g]) g = 'Moths';
  const prev = formControl('record_group').value;
  formControl('record_group').value = g;
  document.querySelectorAll('.group-row .seg').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.group === g)));
  const t = GROUP_TEXT[g];
  formControl('taxon').placeholder = t.taxon; formControl('common').placeholder = t.common;
  document.querySelector('label[for="f-qty"]').textContent = t.qty;
  const sexField = formControl('sex').closest('.field');
  sexField.hidden = g === 'Plants';
  if (g === 'Plants' && isFree('sex')) formControl('sex').value = 'Not Recorded';
  if (g === 'Moths' && !formControl('sex').value && isFree('sex')) formControl('sex').value = 'Not Recorded';
  const wantPlants = g === 'Plants', havePlants = stageSel.dataset.kind === 'plants';
  if (wantPlants !== havePlants && isFree('stage')) {
    stageSel.innerHTML = wantPlants ? STAGE_PLANT_HTML : STAGE_MOTH_HTML;
    stageSel.dataset.kind = wantPlants ? 'plants' : 'moths';
    stageSel.selectedIndex = Math.max(0, [...stageSel.options].findIndex(o => o.defaultSelected));
  }
  if (g !== 'Moths' && isFree('method') && formControl('method').value === 'MV light trap') formControl('method').value = '';
  if (prev !== g) { resetAutofillState(); closeSuggest(); }
  refreshSpeciesLinks();
}
document.querySelectorAll('.group-row .seg').forEach(b => { b.onclick = () => setGroup(b.dataset.group); });

// ----- defaults filled into every new record -----
function applyDefaults() {
  ['recorder', 'determiner', 'method'].forEach(n => {
    const c = formControl(n);
    if (prefs[n] && c && isFree(n) && !c.value) c.value = prefs[n];
  });
}

// ----- display options -----
function applyDisplay() {
  document.body.classList.toggle('compact', prefs.density === 'compact');
  document.body.style.zoom = prefs.size === 'xlarge' ? '1.25' : prefs.size === 'large' ? '1.1' : '';
}

// ----- wire up the Settings page -----
// (Signing out after 30 minutes without activity is fixed on the server, so the page's own
// gate timer above is the only idle timer; there is no per-device choice to honour.)
(function setupSettings() {
  if (!auth) return;
  $s('setUser').textContent = auth.user.username ? auth.user.username + (auth.user.email ? ' (' + auth.user.email + ')' : '') : (auth.user.email || '');
  $s('pf-group').value = prefs.group; $s('pf-recorder').value = prefs.recorder; $s('pf-determiner').value = prefs.determiner; $s('pf-method').value = prefs.method;
  $s('pf-density').value = prefs.density; $s('pf-size').value = prefs.size;
  applyDisplay();
  setGroup(prefs.group);
  applyDefaults();

  $s('pfSave').onclick = () => {
    prefs.group = $s('pf-group').value;
    ['recorder', 'determiner', 'method'].forEach(n => { prefs[n] = $s('pf-' + n).value.trim().slice(0, 300); });
    savePrefs(); applyDefaults(); setGroup(formControl('record_group').value);
    flash($s('pfStatus'), 'Saved. New records will start with these.');
  };
  [['pf-density', 'density'], ['pf-size', 'size']].forEach(([id, key]) => {
    $s(id).onchange = () => { prefs[key] = $s(id).value; savePrefs(); applyDisplay(); flash($s('lookStatus'), 'Saved.'); };
  });

  $s('setSignOut').onclick = () => $s('btnSignOut').click();
  $s('setSignOutAll').onclick = () => signOut('/api/auth/signout-everywhere');
  $s('changePasswordForm').addEventListener('submit', async e => {
    e.preventDefault();
    const st = $s('cpStatus'), cur = $s('cp-current').value, nw = $s('cp-new').value;
    if (!cur || !nw) { flash(st, 'Enter your current password and a new one.', true); return; }
    if (nw.length < 8) { flash(st, 'The new password must be at least 8 characters.', true); return; }
    $s('cpSave').disabled = true; flash(st, '');
    try {
      const res = await authFetch('/api/auth/change-password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ current: cur, password: nw }) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.error || 'Could not change the password.');
      flash(st, 'Password changed. Please sign in again with the new one.');
      setTimeout(() => signOut(), 1800);
    } catch (e) { flash(st, e.message, true); $s('cpSave').disabled = false; }
  });
  document.querySelectorAll('#pageSettings .pw-toggle').forEach(b => {
    b.onclick = () => {
      const i = $s(b.dataset.for), on = i.type === 'password';
      i.type = on ? 'text' : 'password'; b.textContent = on ? 'Hide' : 'Show';
      b.setAttribute('aria-pressed', String(on)); b.setAttribute('aria-label', (on ? 'Hide' : 'Show') + ' password');
    };
  });

  // lists live on the Lists page: take the person there, at the card they chose
  document.querySelectorAll('#pageSettings [data-page]').forEach(b => {
    b.onclick = () => $s(b.dataset.page).click();
  });
  document.querySelectorAll('#pageSettings [data-lists-section]').forEach(b => {
    b.onclick = () => openLists(b.dataset.listsSection);
  });
  $s('listsBackup').onclick = () => {
    const out = { app: 'MothMate', version: 1, sites: loadJSON(SITES_KEY, {}), methods: loadJSON(METHODS_KEY, []), references: loadJSON(REFERENCES_KEY, []), presets: loadJSON(PRESETS_KEY, []), prefs };
    const d = new Date();
    saveBlobAs(new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' }), `Mothmate_lists_${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}.json`);
    flash($s('listsStatus'), 'Backup downloaded.');
  };
  $s('listsRestore').onclick = () => $s('listsFile').click();
  $s('listsFile').onchange = async () => {
    const f = $s('listsFile').files[0]; $s('listsFile').value = '';
    if (!f) return;
    try {
      if (f.size > 2 * 1024 * 1024) throw new Error('That file is too big to be a MothMate backup.');
      const d = JSON.parse(await f.text());
      if (!d || d.app !== 'MothMate') throw new Error('That does not look like a MothMate backup.');
      const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
      if (isObj(d.sites)) saveJSON(SITES_KEY, d.sites);
      if (Array.isArray(d.methods)) saveJSON(METHODS_KEY, d.methods.filter(x => typeof x === 'string').slice(0, 500));
      if (Array.isArray(d.references)) saveJSON(REFERENCES_KEY, d.references.filter(x => typeof x === 'string').slice(0, 500));
      if (Array.isArray(d.presets)) saveJSON(PRESETS_KEY, d.presets);
      if (isObj(d.prefs)) {
        ['group', 'recorder', 'determiner', 'method', 'density', 'size'].forEach(k => { if (typeof d.prefs[k] === 'string') prefs[k] = d.prefs[k].slice(0, 300); });
        savePrefs();
      }
      flash($s('listsStatus'), 'Restored. Reloading...');
      setTimeout(() => location.reload(), 900);
    } catch (e) { flash($s('listsStatus'), e.message || 'Could not read that file.', true); }
  };

  const formatSel = $s('exportFormat');
  formatSel.value = exportFormat;
  formatSel.onchange = () => { exportFormat = ['csv', 'nbn'].includes(formatSel.value) ? formatSel.value : 'tsv'; saveJSON(NS + 'exportFormat', exportFormat); };
  $s('setDownload').onclick = () => { if (!allRecords.length) { flash($s('setDlStatus'), 'You have no records to download yet.', true); return; } downloadRows(allRecords, false, 'setDlStatus'); };

  // ---- sign-in security: authenticator app, sessions, full data export ----
  const mfaSetupBox = $s('mfaSetup');
  const mfaSetupCode = $s('mfaSetupCode');
  let mfaEnrolFactor = null;
  $s('mfaEnable').onclick = async () => {
    $s('mfaEnable').disabled = true;
    flash($s('mfaStatus'), 'Preparing the authenticator...');
    try {
      const data = await adminRequest('/api/auth/mfa/enrol', { method: 'POST' });
      mfaEnrolFactor = data.factorId;
      const qr = $s('mfaQrSettings');
      qr.innerHTML = '';
      if (data.qr) {
        const img = document.createElement('img');
        img.src = data.qr;
        img.alt = 'Authenticator setup QR code';
        img.width = 180; img.height = 180;
        qr.appendChild(img);
      }
      $s('mfaSecretSettings').textContent = data.secret ? 'Or type this key: ' + data.secret : '';
      mfaSetupBox.hidden = false;
      mfaSetupCode.focus();
      flash($s('mfaStatus'), 'Scan the code, then enter the 6-digit number from the app.');
    } catch (error) { flash($s('mfaStatus'), error.message, true); }
    finally { $s('mfaEnable').disabled = false; }
  };
  $s('mfaSetupConfirm').onclick = async () => {
    const code = mfaSetupCode.value.trim();
    if (!/^\d{6}$/.test(code)) { flash($s('mfaStatus'), 'Enter the 6-digit code from the app.', true); return; }
    if (!mfaEnrolFactor) { flash($s('mfaStatus'), 'Start the setup again.', true); return; }
    $s('mfaSetupConfirm').disabled = true;
    try {
      const data = await adminRequest('/api/auth/mfa/enrol-verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ factorId: mfaEnrolFactor, code })
      });
      if (data.access_token) { auth = { access_token: data.access_token, refresh_token: data.refresh_token, expires_at: data.expires_at, user: data.user }; storeAuth(auth); }
      mfaSetupBox.hidden = true;
      mfaEnrolFactor = null;
      mfaSetupCode.value = '';
      flash($s('mfaStatus'), 'Authenticator app turned on. You will be asked for a code next time you sign in.');
      await loadMfaState();
      await loadSessions();
    } catch (error) { flash($s('mfaStatus'), error.message, true); }
    finally { $s('mfaSetupConfirm').disabled = false; }
  };
  $s('mfaDisable').onclick = async () => {
    const code = window.prompt('Enter the 6-digit code from your authenticator app to turn it off.');
    if (code === null) return;
    if (!/^\d{6}$/.test(code.trim())) { flash($s('mfaStatus'), 'Enter the 6-digit code from the app.', true); return; }
    try {
      await adminRequest('/api/auth/mfa/disable', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.trim() })
      });
      flash($s('mfaStatus'), 'Authenticator app turned off.');
      await loadMfaState();
    } catch (error) { flash($s('mfaStatus'), error.message, true); }
  };
  $s('sessionsRefresh').onclick = () => loadSessions();
  $s('sessionsRevokeOthers').onclick = async () => {
    if (!window.confirm('Sign out every other browser and device using your account?')) return;
    try {
      const data = await adminRequest('/api/auth/sessions/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
      });
      flash($s('sessionStatus'), `Signed out ${data.revoked} other session(s).`);
      await loadSessions();
    } catch (error) { flash($s('sessionStatus'), error.message, true); }
  };
  $s('setExportAll').onclick = async () => {
    const status = $s('setDlStatus');
    $s('setExportAll').disabled = true;
    flash(status, 'Preparing your export...');
    try {
      const res = await authFetch('/api/account/export');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Could not export your data.');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'mothmate-export-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      flash(status, `Exported ${data.count} record(s) and ${(data.sites || []).length} site(s).`);
    } catch (error) { flash(status, error.message, true); }
    finally { $s('setExportAll').disabled = false; }
  };
  void loadMfaState();
  void loadSessions();
  $s('setImport').onclick = () => $s('btnImport').click();
  const deletedModal = $s('deletedRecordsModal');
  $s('openDeletedRecords').onclick = () => {
    deletedModal.hidden = false;
    $s('deletedRecordsClose').focus();
    loadDeletedRecords(true);
  };
  $s('deletedRecordsClose').onclick = () => { deletedModal.hidden = true; };
  deletedModal.onclick = e => { if (e.target === deletedModal) deletedModal.hidden = true; };
  $s('deletedRecordsMore').onclick = () => loadDeletedRecords(false);
  $s('deletedRecordsList').onclick = async e => {
    const button = e.target.closest('.restore-deleted-record');
    if (!button) return;
    const item = button.closest('[data-record-uuid]');
    if (!item) return;
    button.disabled = true;
    try {
      await restoreRecordUuid(item.dataset.recordUuid);
      toast('Record restored.', { type: 'success', timeout: 4000 });
      await Promise.all([refreshAfterWrite(), loadDeletedRecords(true)]);
    } catch (err) {
      button.disabled = false;
      flash($s('deletedRecordsModalStatus'), err.message, true);
    }
  };
  const refreshCount = () => { $s('setCount').textContent = allRecords.length.toLocaleString('en-GB'); };
  $s('btnSettings').addEventListener('click', refreshCount);
  $s('dashGroup').value = loadJSON(NS + 'dashGroup', '') || '';
  $s('dashGroup').onchange = () => { saveJSON(NS + 'dashGroup', $s('dashGroup').value); updateDashboard(); };
  updateDashboard();
})();

// screen readers: announce status messages and label record-filter controls
document.querySelectorAll('.status:not([role]), .grid-msg:not([role])').forEach(el => el.setAttribute('role', 'status'));
document.querySelectorAll('.record-filter-grid input').forEach(el => { if (!el.labels.length && !el.getAttribute('aria-label')) el.setAttribute('aria-label', 'Search ' + (el.placeholder || el.id)); });


// ========== MODAL DIALOGS: KEYBOARD BEHAVIOUR ==========
// Every .modal-overlay is a modal dialog. Tab stays inside the open one, Escape closes it
// through its own Cancel or Close button (the password and account gates have none, so they
// stay put), and focus goes back to whatever opened it. The site-choice <dialog> handles
// Escape, trapping and return focus itself as a native modal dialog.
let modalReturnFocus = null;
const modalOverlays = [...document.querySelectorAll('.modal-overlay')];
document.addEventListener('focusin', e => {
  if (!e.target.closest('.modal-overlay')) modalReturnFocus = e.target;
});
document.addEventListener('click', e => {
  const opener = e.target.closest && e.target.closest('button, a[href], input, select, textarea');
  if (opener && !opener.closest('.modal-overlay')) modalReturnFocus = opener;
}, true);
modalOverlays.forEach(overlay => {
  let wasOpen = !overlay.hidden, trigger = null;
  new MutationObserver(() => {
    const open = !overlay.hidden;
    if (open === wasOpen) return;
    wasOpen = open;
    if (open) {
      trigger = modalReturnFocus && !overlay.contains(modalReturnFocus) ? modalReturnFocus : null;
      return;
    }
    const active = document.activeElement;
    const focusLost = !active || active === document.body || overlay.contains(active);
    const fallback = document.querySelector('.page.active h2') || document.getElementById('main');
    const target = trigger && trigger.isConnected && !trigger.disabled && trigger.getClientRects().length ? trigger : fallback;
    trigger = null;
    if (focusLost && target) {
      if (target.tagName === 'H2' && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus();
    }
  }).observe(overlay, { attributes: true, attributeFilter: ['hidden'] });
});
document.addEventListener('keydown', e => {
  const overlay = modalOverlays.filter(o => !o.hidden).pop();
  if (!overlay) return;
  if (e.key === 'Escape') {
    const dismiss = overlay.querySelector('[data-modal-dismiss]');
    if (dismiss) { e.preventDefault(); dismiss.click(); }
    return;
  }
  if (e.key !== 'Tab') return;
  const items = [...overlay.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(el => el.getClientRects().length && !el.hidden);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1], active = document.activeElement;
  if (!overlay.contains(active)) { e.preventDefault(); first.focus(); }
  else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
});

// ========== NOTIFICATIONS, UNDO, CONNECTION STATUS, SHORTCUTS, OFFLINE SUPPORT ==========
// A small message that appears at the bottom of the window. Errors are announced straight away by screen readers,
// everything else politely. opts: type (info | success | error), timeout (ms, 0 = stays), id (a new message with the
// same id replaces the old one), actionLabel + onAction (a button such as Undo).
const toastHost = document.getElementById('toastHost');
function toastDismiss(id) {
  const el = toastHost.querySelector('[data-toast-id="' + id + '"]');
  if (el) el.remove();
}
function toast(message, opts = {}) {
  const { type = 'info', timeout = 5000, id, actionLabel, onAction } = opts;
  if (id) toastDismiss(id);
  const el = document.createElement('div');
  el.className = 'toast toast-' + type;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  if (id) el.dataset.toastId = id;
  const text = document.createElement('span');
  text.textContent = message;
  el.appendChild(text);
  if (actionLabel && onAction) {
    const act = document.createElement('button');
    act.type = 'button';
    act.textContent = actionLabel;
    act.addEventListener('click', () => { el.remove(); onAction(); });
    el.appendChild(act);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-x';
  close.setAttribute('aria-label', 'Dismiss message');
  close.textContent = '\u00d7';
  close.addEventListener('click', () => el.remove());
  el.appendChild(close);
  toastHost.appendChild(el);
  while (toastHost.children.length > 3) toastHost.firstElementChild.remove();   // never pile up
  if (timeout) setTimeout(() => el.remove(), timeout);
  return el;
}

// Keep record UUIDs in memory briefly so Undo restores the original records, not copies.
const UNDO_MAX = 20000;
// An import can be taken back in one step. The records move to the recovery bin, never out of the
// database, and the offer that follows can restore them again.
function offerImportUndo(added) {
  const n = added.length;
  toast(`${n} record${n === 1 ? '' : 's'} imported.`, {
    timeout: 15000,
    actionLabel: 'Undo import',
    onAction: async () => {
      try {
        const ids = added.map(record => String(record.id));
        for (let i = 0; i < ids.length; i += 500) {
          const res = await authFetch('/api/records/delete-many', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: ids.slice(i, i + 500) })
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || data.success === false) throw new Error(data.error || `Server error: ${res.status}`);
        }
        await Promise.all([refreshAfterWrite(), loadDeletedRecords(true)]);
        offerUndo(added, `Import undone: ${n} record${n === 1 ? '' : 's'} moved to Recently deleted.`);
      } catch (error) {
        toast('Could not undo the import: ' + error.message, { type: 'error', timeout: 8000 });
      }
    }
  });
}
function offerUndo(removed, doneLabel) {
  if (!removed || !removed.length || removed.length > UNDO_MAX) return;
  const n = removed.length;
  toast(doneLabel || (n + (n === 1 ? ' record' : ' records') + ' deleted.'), {
    timeout: 10000,
    actionLabel: 'Undo',
    onAction: async () => {
      try {
        await restoreRecordUuids(removed.map(record => record.record_uuid));
        toast(n === 1 ? 'Record restored.' : 'Records restored.', { type: 'success', timeout: 4000 });
        await Promise.all([refreshAfterWrite(), loadDeletedRecords(true)]);
      } catch (err) {
        toast('Could not restore: ' + err.message, { type: 'error', timeout: 8000 });
      }
    }
  });
}

// Connection status. Nothing is queued while you are offline: a save that fails says so, and nothing is kept
// to be sent later, so you never think something was saved when it was not.
let wasOffline = false;
function showConnection() {
  if (navigator.onLine) {
    toastDismiss('offline');
    if (wasOffline) toast('Back online.', { type: 'success', timeout: 3000 });
    wasOffline = false;
  } else {
    wasOffline = true;
    toast("You're offline. Nothing can be saved until your connection is back.", { type: 'error', timeout: 0, id: 'offline' });
  }
}
window.addEventListener('online', showConnection);
window.addEventListener('offline', showConnection);
if (!navigator.onLine) showConnection();

// Alt+1 ... Alt+5 follow the tabs across the top; Alt+6 and Alt+7 open Sites and Settings from the menu
// (it only acts on that exact key combination, so typing is never affected).
const SHORTCUT_TABS = ['btnDashboard', 'btnAdd', 'btnAll', 'btnAnalysis', 'btnImport', 'btnSites', 'btnSettings'];
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || document.body.classList.contains('logged-out')) return;
  const m = /^Digit([1-7])$/.exec(e.code);
  if (!m) return;
  const btn = document.getElementById(SHORTCUT_TABS[Number(m[1]) - 1]);
  if (btn && !btn.hidden) { e.preventDefault(); btn.click(); btn.focus(); }
});

// Returning to an open tab picks up changes made in another window or on another device.
// Checked at most once every 30 seconds so switching tabs does not keep asking the server.
const RETURN_REFRESH_MS = 30000;
let lastSyncAt = Date.now();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !auth || document.body.classList.contains('logged-out')) return;
  if (Date.now() - lastSyncAt < RETURN_REFRESH_MS) return;
  lastSyncAt = Date.now();
  refreshAfterWrite()
    .then(() => { if (document.getElementById('pageAnalysis').classList.contains('active')) renderAnalysis(); })
    .catch(() => {});
});

// Lets the app open without a connection. Only the page, script and icon are kept: records and every /api answer
// are never stored (see sw.js).
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
}

// Colour theme. theme.js owns the colour maths and applies the palette before the page draws;
// this connects the Settings controls. The account's choice lives on the server, so signing
// out or signing in as someone else in the same tab never carries a look across.
(function () {
  const sel = document.getElementById('pf-theme');
  const presets = document.getElementById('themePresets');
  const status = document.getElementById('themeStatus');
  const reset = document.getElementById('themeReset');
  const saveBtn = document.getElementById('themeSave');
  const nameInput = document.getElementById('themeName');
  const list = document.getElementById('themeList');
  const empty = document.getElementById('themeEmpty');
  const inputs = ['primary', 'secondary', 'tertiary', 'accent']
    .map(key => [key, document.getElementById('theme-' + key)]).filter(pair => pair[1]);
  if (!sel || !window.mmTheme || !presets) return;

  const mm = window.mmTheme;
  const esc = escapeHtml;   // one escaper for the whole page

  // What the server says this account is using. `draft` means the pickers hold unsaved
  // tweaks that have only been previewed in this browser.
  let themes = [];
  let active = { mode: mm.get(), preset: 'fern', themeId: null };
  let draft = false;
  let busy = false;

  const api = async (url, method = 'GET', body) => {
    const opts = { method };
    if (body) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify(body); }
    const res = await authFetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
    return data;
  };

  const presetPalette = name => {
    const key = mm.presets[name] ? name : 'fern';
    const p = mm.presets[key];
    return { preset: key, primary: p.primary, secondary: p.secondary, tertiary: p.tertiary, accent: p.accent };
  };
  const themePalette = t => ({ preset: 'custom', primary: t.primary, secondary: t.secondary, tertiary: t.tertiary, accent: t.accent });
  const savedTheme = () => (active.preset === 'custom' ? themes.find(t => t.id === active.themeId) || null : null);
  const paletteFor = which => {
    if (which.preset === 'custom') {
      const t = themes.find(item => item.id === which.themeId);
      if (t) return themePalette(t);
    }
    return presetPalette(which.preset);
  };
  const pickerPalette = () => {
    const p = { preset: 'custom' };
    inputs.forEach(([key, el]) => { p[key] = /^#[0-9a-f]{6}$/i.test(el.value) ? el.value.toLowerCase() : mm.presets.fern[key]; });
    return p;
  };

  const report = note => {
    if (!status) return;
    const audit = mm.audit();
    const base = audit.ok
      ? `Readable in ${mm.isDark() ? 'dark' : 'light'} mode. Lowest text contrast ${audit.worst}:1, above the 4.5:1 minimum.`
      : `Some text is hard to read in this palette (${audit.failed.join(', ')}). Colours were adjusted automatically, but pick a lighter or darker background if it still looks wrong.`;
    status.className = 'status ' + (audit.ok ? 'success' : 'error');
    status.textContent = note ? note + ' ' + base : base;
  };

  // A preset button shows its three roles as a swatch, so the choice is not a word alone.
  const drawPresets = () => {
    const shown = draft ? 'custom' : active.preset;
    presets.innerHTML = Object.keys(mm.presets).map(name => {
      const p = mm.presets[name];
      const on = shown === name;
      return `<button type="button" class="theme-preset" data-preset="${esc(name)}" aria-pressed="${on}" title="${esc(p.label)}">
        <span class="swatch" style="background:${esc(p.secondary)}"><i style="background:${esc(p.primary)}"></i></span>
        <span style="border-bottom:3px solid ${esc(p.accent)}; padding-bottom:1px">${esc(p.label)}</span>
        ${on ? '<span class="sr-only">(current)</span>' : ''}
      </button>`;
    }).join('');
  };

  const drawList = () => {
    if (!list) return;
    const current = !draft && active.preset === 'custom' ? savedTheme() : null;
    list.innerHTML = themes.map(t => {
      const on = !!current && current.id === t.id;
      return `<li class="theme-saved-item" data-theme-id="${esc(t.id)}"${on ? ' aria-current="true"' : ''}>
        <span class="swatch" style="background:${esc(t.secondary)}"><i style="background:${esc(t.primary)}"></i></span>
        <span class="theme-saved-name"><span style="border-bottom:3px solid ${esc(t.accent)}; padding-bottom:1px">${esc(t.name)}</span>${on ? '<span class="pill">Current</span>' : ''}</span>
        <span class="theme-saved-actions">
          ${on ? '' : `<button type="button" class="btn-ghost" data-theme-action="apply" aria-label="Apply ${esc(t.name)}">Apply</button>`}
          <button type="button" class="btn-ghost" data-theme-action="rename" aria-label="Rename ${esc(t.name)}">Rename</button>
          <button type="button" class="btn-ghost" data-theme-action="delete" aria-label="Delete ${esc(t.name)}">Delete</button>
        </span>
      </li>`;
    }).join('');
    if (empty) empty.hidden = themes.length > 0;
  };

  // Sync the pickers, name box, mode select, pills and list with the state on screen.
  const draw = syncName => {
    const p = mm.palette();
    inputs.forEach(([key, el]) => { el.value = p[key]; });
    sel.value = active.mode;
    if (syncName !== undefined) nameInput.value = syncName === null ? '' : syncName;
    drawPresets();
    drawList();
  };

  // Paint a look and keep it as this account's first-paint copy.
  const show = (which, note) => {
    active = { mode: which.mode, preset: which.preset, themeId: which.themeId || null };
    draft = false;
    mm.setState({ mode: active.mode, palette: paletteFor(active) });
    const t = savedTheme();
    draw(t ? t.name : null);
    report(note);
  };

  const loadThemes = async () => {
    const data = await api('/api/themes');
    themes = Array.isArray(data.themes) ? data.themes : [];
    const a = data.active || {};
    return {
      mode: ['auto', 'light', 'dark'].includes(a.mode) ? a.mode : 'auto',
      preset: a.preset || 'fern',
      themeId: a.themeId || null
    };
  };

  const flashError = err => {
    if (status) {
      status.className = 'status error';
      status.textContent = err.message || 'Something went wrong. Please try again.';
    }
  };

  sel.addEventListener('change', async () => {
    const previous = active.mode;
    const mode = ['auto', 'light', 'dark'].includes(sel.value) ? sel.value : 'auto';
    if (busy) { sel.value = previous; return; }
    busy = true;
    // Repaint straight away and keep the palette on screen (including any unsaved tweak);
    // only the mode changes. The save follows, and is undone if the server refuses.
    active.mode = mode;
    mm.setMode(mode);
    try {
      const data = await api('/api/theme', 'PUT', { mode, preset: active.preset, themeId: active.preset === 'custom' ? active.themeId : null });
      active.mode = (data.active && data.active.mode) || mode;
      if (active.mode !== mode) mm.setMode(active.mode);
      sel.value = active.mode;
      report(draft ? 'Light or dark saved. Custom colours are not saved yet.' : '');
    } catch (err) {
      active.mode = previous;
      mm.setMode(previous);
      sel.value = previous;
      flashError(err);
    } finally { busy = false; }
  });

  presets.addEventListener('click', async event => {
    const button = event.target.closest('[data-preset]');
    const p = button && mm.presets[button.dataset.preset];
    if (!p || busy) return;
    busy = true;
    try {
      await api('/api/theme', 'PUT', { mode: active.mode, preset: button.dataset.preset, themeId: null });
      show({ mode: active.mode, preset: button.dataset.preset, themeId: null }, `${p.label} applied.`);
    } catch (err) { flashError(err); }
    finally { busy = false; }
  });

  // Changing a role previews it as you pick. It is not saved anywhere until a name is
  // given and Save theme is chosen.
  inputs.forEach(([key, el]) => {
    el.addEventListener('input', () => { mm.preview({ ...pickerPalette(), [key]: el.value }); });
    el.addEventListener('change', () => {
      draft = true;
      mm.setState({ mode: active.mode, palette: pickerPalette() });
      drawPresets();
      drawList();
      report('Custom colours are not saved yet. Name them and choose Save theme.');
    });
  });

  // Builds the other three roles from the main colour with the golden angle, as an unsaved
  // draft that can be saved like any other custom palette.
  const buildBtn = document.getElementById('themeBuild');
  if (buildBtn) buildBtn.addEventListener('click', () => {
    const main = inputs.find(([key]) => key === 'primary');
    const built = main && mm.buildFromPrimary(main[1].value);
    if (!built) return;
    inputs.forEach(([key, el]) => { el.value = built[key]; });
    draft = true;
    mm.setState({ mode: active.mode, palette: pickerPalette() });
    drawPresets();
    drawList();
    report('Colours built from your main colour. They are not saved yet: name them and choose Save theme.');
  });

  const saveTheme = async () => {
    if (busy) return;
    const name = (nameInput.value || '').replace(/\s+/g, ' ').trim();
    if (!name) { flashError(new Error('Enter a name for the theme.')); nameInput.focus(); return; }
    const colours = pickerPalette();
    const existing = themes.find(t => t.name.toLowerCase() === name.toLowerCase());
    const updating = existing && active.preset === 'custom' && existing.id === active.themeId;
    busy = true;
    try {
      let theme;
      if (updating) {
        const data = await api('/api/themes/' + encodeURIComponent(existing.id), 'PATCH',
          { name, primary: colours.primary, secondary: colours.secondary, tertiary: colours.tertiary, accent: colours.accent });
        theme = data.theme;
        themes = themes.map(t => t.id === theme.id ? theme : t);
      } else {
        const data = await api('/api/themes', 'POST',
          { name, primary: colours.primary, secondary: colours.secondary, tertiary: colours.tertiary, accent: colours.accent });
        theme = data.theme;
        themes = themes.concat(theme).sort((a, b) => a.name.localeCompare(b.name));
      }
      await api('/api/theme', 'PUT', { mode: active.mode, preset: 'custom', themeId: theme.id });
      show({ mode: active.mode, preset: 'custom', themeId: theme.id }, `"${theme.name}" saved and applied.`);
    } catch (err) { flashError(err); }
    finally { busy = false; }
  };
  if (saveBtn) saveBtn.addEventListener('click', saveTheme);
  if (nameInput) nameInput.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveTheme(); } });

  if (list) list.addEventListener('click', async event => {
    const button = event.target.closest('[data-theme-action]');
    const row = button && button.closest('[data-theme-id]');
    const theme = row && themes.find(t => t.id === row.dataset.themeId);
    if (!button || !theme || busy) return;
    const action = button.dataset.themeAction;
    if (action === 'apply') {
      busy = true;
      try {
        await api('/api/theme', 'PUT', { mode: active.mode, preset: 'custom', themeId: theme.id });
        show({ mode: active.mode, preset: 'custom', themeId: theme.id }, `"${theme.name}" applied.`);
      } catch (err) {
        // If it vanished on another device, refresh the list so it stops being offered.
        if (/no longer exists/i.test(err.message)) {
          try { show(await loadThemes(), `"${theme.name}" no longer exists.`); }
          catch (loadErr) { flashError(err); }
        } else flashError(err);
      } finally { busy = false; }
    } else if (action === 'rename') {
      const next = window.prompt('New name for this theme:', theme.name);
      if (next === null) return;
      const name = next.replace(/\s+/g, ' ').trim();
      if (!name) { flashError(new Error('Enter a name for the theme.')); return; }
      if (name === theme.name) return;
      busy = true;
      try {
        const data = await api('/api/themes/' + encodeURIComponent(theme.id), 'PATCH', { name });
        themes = themes.map(t => t.id === theme.id ? data.theme : t).sort((a, b) => a.name.localeCompare(b.name));
        if (!draft && active.preset === 'custom' && active.themeId === theme.id) nameInput.value = data.theme.name;
        drawList();
        report(`Renamed to "${data.theme.name}".`);
      } catch (err) { flashError(err); }
      finally { busy = false; }
    } else if (action === 'delete') {
      if (!window.confirm(`Delete the theme "${theme.name}"?`)) return;
      busy = true;
      try {
        await api('/api/themes/' + encodeURIComponent(theme.id), 'DELETE');
        themes = themes.filter(t => t.id !== theme.id);
        if (!draft && active.preset === 'custom' && active.themeId === theme.id) {
          // The server also drops the account back to Fern when its active theme is deleted.
          show({ mode: active.mode, preset: 'fern', themeId: null }, `"${theme.name}" deleted. Back to Fern.`);
        } else {
          drawList();
          report(draft ? 'Custom colours are not saved yet. Name them and choose Save theme.' : `"${theme.name}" deleted.`);
        }
      } catch (err) { flashError(err); }
      finally { busy = false; }
    }
  });

  if (reset) reset.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    try {
      await api('/api/theme', 'PUT', { mode: active.mode, preset: 'fern', themeId: null });
      show({ mode: active.mode, preset: 'fern', themeId: null }, 'Back to the Fern colours.');
    } catch (err) { flashError(err); }
    finally { busy = false; }
  });

  if (!auth) {
    // Signed out there is nothing to load: theme.js has already painted the default look.
    draw(null);
    report('');
    return;
  }
  draw(undefined);
  report('');
  (async () => {
    try {
      show(await loadThemes());
    } catch (err) {
      themes = [];
      show({ mode: 'auto', preset: 'fern', themeId: null }, 'Could not load your saved theme, so the default colours are shown.');
    }
  })();
})();
