require('dotenv').config();
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const path = require('path');
const crypto = require('crypto');

const app = express();

// ---------------------------------------------------------------------------
// Supabase
//   - dataDb  : SERVICE ROLE key. Used for the records table. It bypasses row-level security, so
//               EVERY query below is scoped with .eq('user_id', req.user.id) on the server.
//   - authDb  : ANON key. Used only for sign-up / sign-in / refresh, on its own client so a user's
//               session can never leak into the service-role client.
// ---------------------------------------------------------------------------
const supabaseUrl = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const anonKey = process.env.SUPABASE_ANON_KEY;

if (!supabaseUrl || !serviceKey || !anonKey) {
  console.error('Missing SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY or SUPABASE_ANON_KEY in .env file');
  process.exit(1);
}

const clientOpts = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const dataDb = createClient(supabaseUrl, serviceKey, clientOpts);
const authDb = createClient(supabaseUrl, anonKey, clientOpts);

// ---- basic hardening --------------------------------------------------------
app.disable('x-powered-by');
// Behind a proxy or load balancer (most hosts) set TRUST_PROXY=1 in .env, so rate limits and the https check see the real visitor.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || 1);
const IS_PROD = process.env.NODE_ENV === 'production';
if (IS_PROD && !process.env.SITE_URL) console.warn('WARNING: SITE_URL is not set. Set it in .env so password-reset links, the sitemap and the share image work.');
if (IS_PROD && !process.env.TRUST_PROXY) console.warn('NOTE: if this site sits behind a proxy or host (most do), set TRUST_PROXY=1 in .env.');
process.on('unhandledRejection', (e) => console.error('Unhandled promise rejection:', e));
process.on('uncaughtException', (e) => { console.error('Uncaught exception:', e); process.exit(1); });
// Compress pages and the records list. Optional: run  npm install compression  to switch it on.
try { app.use(require('compression')({ threshold: 512 })); } catch (e) { console.log('Tip: run "npm install compression" to make pages and records load faster.'); }

app.use((req, res, next) => {
  const cameByHttps = req.secure || req.headers['x-forwarded-proto'] === 'https';
  // send visitors to https when a proxy says they arrived over plain http
  if (IS_PROD && req.headers['x-forwarded-proto'] === 'http') {
    let host = req.headers.host || '';
    try { if (SITE_URL) host = new URL(SITE_URL).host; } catch (e) { /* keep the request host */ }
    return res.redirect(301, 'https://' + host + req.originalUrl);
  }
  if (cameByHttps) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Freecode cloud preview embeds the app in an iframe on *.freecode.build; allow only that host there.
  // Everywhere else (including production) framing stays denied.
  const host = String(req.headers.host || '');
  const isPreviewHost = /\.freecode\.build(?::\d+)?$/.test(host) || process.env.FREECODE_PREVIEW_HOST === host;
  if (!isPreviewHost) res.setHeader('X-Frame-Options', 'DENY');
  // in preview, omit X-Frame-Options and rely on frame-ancestors below (preview host is session-gated)
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', "camera=(), microphone=(), geolocation=(self), payment=(), usb=()");
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  // App scripts are self-hosted. Inline scripts (including injected <script> tags and onclick handlers) remain blocked.
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "worker-src 'self'", "manifest-src 'self'",
    "img-src 'self' data: blob: https://tiles.openfreemap.org", "font-src 'self'", "connect-src 'self' https://api.inaturalist.org https://tiles.openfreemap.org", "object-src 'none'",
    "base-uri 'self'", "form-action 'self'", isPreviewHost ? "frame-ancestors 'self' https://*.freecode.build https://freecode.sh https://*.freecode.sh" : "frame-ancestors 'none'"
  ].concat(IS_PROD ? ['upgrade-insecure-requests'] : []).join('; '));
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');   // private data is never cached
  next();
});

// Extra protection against other websites making a signed-in browser send requests: anything that changes data
// must come from this site (browsers always say where a request came from).
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const origin = req.headers.origin;
  if (!origin) return next();                       // not a browser page (or same-origin without the header)
  let ok = false;
  try {
    const o = new URL(origin);
    if (SITE_URL) ok = o.host === new URL(SITE_URL).host;
    else ok = o.host === req.headers.host;
  } catch (e) { ok = false; }
  if (!ok) return res.status(403).json({ error: 'Request blocked.' });
  next();
});

// One overall cap per visitor on the API (the stricter sign-in and lookup limits are further down).
app.use('/api', rateLimit(3000, 15 * 60 * 1000));

// Small JSON limit for the unauthenticated auth routes, a big one only for record imports, 1 MB for everything else.
app.use('/api/auth', express.json({ limit: '10kb' }));
const bigJson = express.json({ limit: '100mb' });   // used only by the import route, and only after sign-in is checked
const smallJson = express.json({ limit: '1mb' });
app.use((req, res, next) => (req.path === '/api/records/batch' ? next() : smallJson(req, res, next)));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));

// ---- home page, robots.txt, sitemap.xml ------------------------------------------
// Set SITE_URL in .env (e.g. https://mothmate.example) to add the canonical link and share-preview image to the home page and to list it in the sitemap.
const nodeFs = require('fs');
const siteBase = () => (process.env.SITE_URL || '').replace(/\/+$/, '');
let indexHtml = null;
app.get(['/', '/index.html'], (req, res, next) => {
  try {
    if (indexHtml === null || !IS_PROD) {
      let html = nodeFs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
      const base = siteBase();
      if (base) {
        html = html.replace('</head>',
          `<link rel="canonical" href="${base}/">\n<meta property="og:url" content="${base}/">\n` +
          `<meta property="og:image" content="${base}/og-image.png">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n` +
          `<meta property="og:image:alt" content="MothMate: private biological recording">\n<meta name="twitter:card" content="summary_large_image">\n` +
          `<meta name="twitter:image" content="${base}/og-image.png">\n</head>`);
      }
      indexHtml = html;
    }
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(indexHtml);
  } catch (err) { next(); }
});
const legalCache = {};
function legalPage(name) {
  return (req, res, next) => {
    try {
      if (!legalCache[name] || !IS_PROD) {
        let html = nodeFs.readFileSync(path.join(__dirname, 'public', name + '.html'), 'utf8');
        const base = siteBase();
        if (base) {
          html = html.replace('</head>',
            `<link rel="canonical" href="${base}/${name}">\n<meta property="og:url" content="${base}/${name}">\n` +
            `<meta property="og:image" content="${base}/og-image.png">\n<meta name="twitter:image" content="${base}/og-image.png">\n</head>`);
        }
        legalCache[name] = html;
      }
      res.set('Cache-Control', 'no-cache');
      res.type('html').send(legalCache[name]);
    } catch (err) { next(); }
  };
}
app.get(['/privacy', '/privacy.html'], legalPage('privacy'));
app.get(['/terms', '/terms.html'], legalPage('terms'));
if (IS_PROD) {
  for (const name of ['privacy', 'terms']) {
    try {
      if (/\[[A-Z]/.test(nodeFs.readFileSync(path.join(__dirname, 'public', name + '.html'), 'utf8'))) {
        console.warn(`WARNING: public/${name}.html still contains bracketed placeholders. It must be reviewed and completed before launch.`);
      }
    } catch (err) { /* static pages are checked elsewhere */ }
  }
}
app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));   // for the host's uptime check
app.get('/favicon.ico', (req, res) => res.redirect(301, '/favicon.svg'));
app.get('/robots.txt', (req, res) => {
  const base = siteBase();
  res.type('text/plain').send('User-agent: *\nAllow: /\nDisallow: /api/\n' + (base ? `\nSitemap: ${base}/sitemap.xml\n` : ''));
});
app.get('/sitemap.xml', (req, res) => {
  const base = siteBase();
  if (!base) return res.status(404).type('text/plain').send('Not found');
  const urls = ['/', '/privacy', '/terms'].map(u => `  <url><loc>${base}${u === '/' ? '/' : u}</loc></url>`).join('\n');
  res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
});

app.use('/vendor', express.static(path.join(__dirname, 'node_modules', 'read-excel-file', 'bundle'), {
  maxAge: '1d',
  immutable: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=86400')
}));
app.use('/vendor/maplibre-gl', express.static(path.join(__dirname, 'node_modules', 'maplibre-gl', 'dist'), {
  maxAge: '1d',
  immutable: false,
  setHeaders: (res) => res.setHeader('Cache-Control', 'public, max-age=86400')
}));

// extensions:['html'] lets /privacy and /terms work without the .html
app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  index: false,
  setHeaders: (res, filePath) => {
    if (/(^|[\\/])(sw\.js|app\.js|theme\.js|dark(-legal)?\.css|manifest\.webmanifest)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
    else if (/\.(svg|png|ico)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=86400');
  }
}));

// ---- tiny in-memory rate limiter (per IP) -----------------------------------
// If you deploy behind a proxy/load balancer, set app.set('trust proxy', 1) so req.ip is the real client.
function rateLimit(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const now = Date.now();
    const rec = hits.get(req.ip);
    if (!rec || now - rec.start > windowMs) { hits.set(req.ip, { start: now, n: 1 }); return next(); }
    if (++rec.n > max) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    next();
  };
}
const authLimiter = rateLimit(15, 15 * 60 * 1000);
const adminLimiter = rateLimit(180, 15 * 60 * 1000);
// Counts events per key (e.g. an email address) in a time window. Returns true while the key is still under the limit.
function makeCounter(max, windowMs) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k); }, windowMs).unref();
  return key => {
    const now = Date.now();
    if (hits.size > 20000) hits.clear();
    const rec = hits.get(key);
    if (!rec || now - rec.start > windowMs) { hits.set(key, { start: now, n: 1 }); return true; }
    return ++rec.n <= max;
  };
}
const forgotPerEmail = makeCounter(3, 60 * 60 * 1000);   // at most 3 reset emails an hour to any one address
const adminMfaEmailLimiter = makeCounter(3, 60 * 60 * 1000);
const refreshLimiter = rateLimit(120, 15 * 60 * 1000);
const adminMfaChallenges = new Map();
const ADMIN_MFA_CHALLENGE_TTL_MS = 10 * 60 * 1000;
const ADMIN_MFA_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

// ---- authentication -----------------------------------------------------------
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
function validCredentials(email, password) {
  if (typeof email !== 'string' || typeof password !== 'string') return 'Email and password are required.';
  if (!EMAIL_RE.test(email.trim()) || email.length > 320) return 'Please enter a valid email address.';
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 200) return 'Password is too long.';
  return null;
}
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,20}$/;
const SITE_URL = process.env.SITE_URL || '';   // where the email-confirmation link should send people

async function getAccountProfile(userId) {
  const { data, error } = await dataDb.from('profiles')
    .select('id, username, role, deletion_requested_at, suspended_at')
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}
function publicUser(u, profile) {
  return {
    id: u.id,
    email: u.email,
    username: profile ? profile.username : '',
    role: profile ? profile.role : 'user',
    deletion_requested_at: profile ? profile.deletion_requested_at : null
  };
}
async function sessionPayload(session, profile) {
  const accountProfile = profile || await getAccountProfile(session.user.id);
  if (!accountProfile) throw new Error('Account profile is missing.');
  return {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at,
    user: publicUser(session.user, accountProfile)
  };
}
function pruneAdminMfaChallenges() {
  const now = Date.now();
  for (const [id, challenge] of adminMfaChallenges) {
    if (now >= challenge.expiresAt) adminMfaChallenges.delete(id);
  }
}
function adminMfaRedirectUrl(challengeId) {
  if (!SITE_URL) return undefined;
  const redirect = new URL('/', SITE_URL);
  redirect.searchParams.set('adminMfaChallenge', challengeId);
  return redirect.toString();
}
async function completeAdminMfaChallenge(challengeId, challenge, session, revokePreVerificationSession = true) {
  const profile = await getAccountProfile(challenge.userId);
  if (!profile || profile.role !== 'admin') {
    adminMfaChallenges.delete(challengeId);
    return { status: 403, error: 'Admin access is no longer enabled.' };
  }
  const { data: claimData, error: claimsErr } = await dataDb.auth.getClaims(session.access_token);
  const sessionId = claimData && claimData.claims && claimData.claims.session_id;
  if (claimsErr || typeof sessionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
    console.error('Admin session verification failed:', claimsErr ? claimsErr.message : 'missing session id');
    return { status: 401, error: 'Please sign in again.' };
  }
  const payload = await sessionPayload(session, profile);
  const { error: saveErr } = await dataDb.from('admin_mfa_sessions').upsert({
    session_id: sessionId,
    user_id: challenge.userId,
    verified_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + ADMIN_MFA_SESSION_TTL_MS).toISOString()
  }, { onConflict: 'session_id' });
  if (saveErr) throw saveErr;

  if (revokePreVerificationSession) {
    const { error: revokeErr } = await dataDb.auth.admin.signOut(challenge.passwordSession.access_token, 'local');
    if (revokeErr) console.error('Pre-verification session cleanup failed:', revokeErr.message);
  }
  adminMfaChallenges.delete(challengeId);
  return { payload };
}

// Create an account (email + username + password)
app.post('/api/auth/signup', authLimiter, async (req, res) => {
  try {
    const { email, password, username } = req.body || {};
    const problem = validCredentials(email, password);
    if (problem) return res.status(400).json({ error: problem });
    if (typeof username !== 'string' || !USERNAME_RE.test(username.trim())) {
      return res.status(400).json({ error: 'Username must be 3-20 characters: letters, numbers, dots, dashes or underscores.' });
    }
    const uname = username.trim();
    const unameLower = uname.toLowerCase();

    const { data: taken, error: lookupErr } = await dataDb.from('profiles').select('id').eq('username_lower', unameLower).maybeSingle();
    if (lookupErr) {
      console.error('Profiles lookup failed (has setup.sql been run?):', lookupErr.message);
      return res.status(500).json({ error: 'Account setup is incomplete on the server. Please try again later.' });
    }
    if (taken) return res.status(400).json({ error: 'That username is already taken.' });

    const options = { data: { username: uname } };
    if (SITE_URL) options.emailRedirectTo = SITE_URL;
    const { data, error } = await authDb.auth.signUp({ email: email.trim(), password, options });
    const alreadyRegistered = data && data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0;
    if (error || !data || !data.user || alreadyRegistered) {
      if (error) console.error('Signup error:', error.message);
      return res.status(400).json({ error: 'Could not create the account. If you already have one, please sign in.' });
    }

    const profile = { id: data.user.id, username: uname, role: 'user', deletion_requested_at: null };
    const { error: profErr } = await dataDb.from('profiles').insert({ ...profile, username_lower: unameLower });
    if (profErr) {
      console.error('Profile insert error:', profErr.message);
      const { error: cleanupErr } = await dataDb.auth.admin.deleteUser(data.user.id);
      if (cleanupErr) console.error('Signup cleanup failed:', cleanupErr.message);
      return res.status(400).json({ error: profErr.code === '23505' ? 'That username is already taken.' : 'Could not create the account. Please try again.' });
    }

    // If email confirmation is switched on in Supabase there is no session until the link is clicked.
    if (!data.session) return res.json({ needsConfirmation: true });
    res.json(await sessionPayload(data.session, profile));
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Sign in with an email address OR a username
app.post('/api/auth/signin', authLimiter, async (req, res) => {
  const BAD = { error: 'Incorrect email/username or password (or the email is not confirmed yet).' };
  try {
    const body = req.body || {};
    const identifier = String(body.identifier !== undefined ? body.identifier : (body.email || '')).trim();
    const password = body.password;
    if (!identifier || typeof password !== 'string' || !password || identifier.length > 320) {
      return res.status(400).json({ error: 'Please enter your email or username and your password.' });
    }

    let loginEmail = identifier;
    if (!identifier.includes('@')) {
      const { data: prof, error } = await dataDb.from('profiles').select('id').eq('username_lower', identifier.toLowerCase()).maybeSingle();
      if (error) throw error;
      if (!prof) return res.status(401).json(BAD);
      const { data: found, error: uErr } = await dataDb.auth.admin.getUserById(prof.id);
      if (uErr || !found || !found.user || !found.user.email) return res.status(401).json(BAD);
      loginEmail = found.user.email;
    }

    const { data, error } = await authDb.auth.signInWithPassword({ email: loginEmail, password });
    if (error || !data.session) return res.status(401).json(BAD);
    const profile = await getAccountProfile(data.user.id);
    if (!profile) return res.status(401).json(BAD);
    if (profile.role === 'admin') {
      if (!data.user.email || !adminMfaEmailLimiter(data.user.email.toLowerCase())) {
        return res.status(429).json({ error: 'Too many admin sign-in emails requested. Please try again later.' });
      }
      pruneAdminMfaChallenges();
      while (adminMfaChallenges.size >= 1000) {
        adminMfaChallenges.delete(adminMfaChallenges.keys().next().value);
      }
      const challengeId = crypto.randomUUID();
      adminMfaChallenges.set(challengeId, {
        userId: data.user.id,
        email: data.user.email,
        passwordSession: data.session,
        attempts: 0,
        expiresAt: Date.now() + ADMIN_MFA_CHALLENGE_TTL_MS
      });
      const options = { shouldCreateUser: false };
      const emailRedirectTo = adminMfaRedirectUrl(challengeId);
      if (emailRedirectTo) options.emailRedirectTo = emailRedirectTo;
      const { error: otpErr } = await authDb.auth.signInWithOtp({
        email: data.user.email,
        options
      });
      if (otpErr) {
        adminMfaChallenges.delete(challengeId);
        console.error('Admin verification email failed:', otpErr.message);
        const { error: revokeErr } = await dataDb.auth.admin.signOut(data.session.access_token, 'local');
        if (revokeErr) console.error('Pre-verification session cleanup failed:', revokeErr.message);
        return res.status(503).json({ error: 'Could not send the admin sign-in email. Please try again later.' });
      }
      return res.json({ needsAdminMfa: true, challengeId });
    }
    res.json(await sessionPayload(data.session, profile));
  } catch (err) {
    console.error('Signin error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

app.post('/api/auth/admin-mfa/verify', authLimiter, async (req, res) => {
  try {
    const { challengeId, code } = req.body || {};
    if (typeof challengeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(challengeId) ||
        typeof code !== 'string' || !/^\d{4,10}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the verification code from your email.' });
    }
    pruneAdminMfaChallenges();
    const challenge = adminMfaChallenges.get(challengeId);
    if (!challenge || challenge.attempts >= 5) {
      adminMfaChallenges.delete(challengeId);
      return res.status(400).json({ error: 'That verification code expired. Sign in again to request a new one.' });
    }
    challenge.attempts++;
    const { data, error } = await authDb.auth.verifyOtp({
      email: challenge.email,
      token: code,
      type: 'email'
    });
    if (error || !data || !data.user || !data.session || data.user.id !== challenge.userId) {
      if (challenge.attempts >= 5) adminMfaChallenges.delete(challengeId);
      return res.status(400).json({ error: 'The verification code is incorrect or expired.' });
    }

    const result = await completeAdminMfaChallenge(challengeId, challenge, data.session);
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.payload);
  } catch (err) {
    console.error('Admin verification failed:', err);
    res.status(500).json({ error: 'Could not verify the code. Please try again.' });
  }
});

app.post('/api/auth/admin-mfa/verify-link', authLimiter, async (req, res) => {
  try {
    const { challengeId, accessToken } = req.body || {};
    if (typeof challengeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(challengeId) ||
        typeof accessToken !== 'string' || accessToken.length < 20 || accessToken.length > 8192) {
      return res.status(400).json({ error: 'That admin sign-in link is invalid. Sign in again to request a new one.' });
    }
    pruneAdminMfaChallenges();
    const challenge = adminMfaChallenges.get(challengeId);
    if (!challenge || challenge.attempts >= 5) {
      adminMfaChallenges.delete(challengeId);
      return res.status(400).json({ error: 'That admin sign-in request expired. Sign in again to request a new link.' });
    }
    challenge.attempts++;

    const linkAuthDb = createClient(supabaseUrl, anonKey, clientOpts);
    const { data, error } = await linkAuthDb.auth.getUser(accessToken);
    if (error || !data || !data.user || data.user.id !== challenge.userId) {
      if (challenge.attempts >= 5) adminMfaChallenges.delete(challengeId);
      return res.status(400).json({ error: 'That admin sign-in link is invalid, expired, or belongs to another account.' });
    }

    // The verified link proves email access; keep the pending password session as the user's final session.
    const result = await completeAdminMfaChallenge(challengeId, challenge, challenge.passwordSession, false);
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result.payload);
  } catch (err) {
    console.error('Admin sign-in link verification failed:', err);
    res.status(500).json({ error: 'Could not verify the admin sign-in link. Please try again.' });
  }
});

app.post('/api/auth/admin-mfa/resend', authLimiter, async (req, res) => {
  try {
    const { challengeId } = req.body || {};
    if (typeof challengeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(challengeId)) {
      return res.status(400).json({ error: 'Sign in again to request a new email.' });
    }
    pruneAdminMfaChallenges();
    const challenge = adminMfaChallenges.get(challengeId);
    if (!challenge) return res.status(400).json({ error: 'That verification request expired. Sign in again.' });
    if (!adminMfaEmailLimiter(challenge.email.toLowerCase())) {
      return res.status(429).json({ error: 'Too many admin sign-in emails requested. Please try again later.' });
    }
    const options = { shouldCreateUser: false };
    const emailRedirectTo = adminMfaRedirectUrl(challengeId);
    if (emailRedirectTo) options.emailRedirectTo = emailRedirectTo;
    const { error } = await authDb.auth.signInWithOtp({
      email: challenge.email,
      options
    });
    if (error) {
      console.error('Admin verification resend failed:', error.message);
      return res.status(503).json({ error: 'Could not send another admin sign-in email. Please try again later.' });
    }
    challenge.attempts = 0;
    challenge.expiresAt = Date.now() + ADMIN_MFA_CHALLENGE_TTL_MS;
    res.json({ success: true });
  } catch (err) {
    console.error('Admin verification resend failed:', err);
    res.status(500).json({ error: 'Could not send another code. Please try again later.' });
  }
});

// Swap a refresh token for a new access token
app.post('/api/auth/refresh', refreshLimiter, async (req, res) => {
  try {
    const { refresh_token } = req.body || {};
    if (typeof refresh_token !== 'string' || !refresh_token) return res.status(400).json({ error: 'Missing refresh token.' });
    const { data, error } = await authDb.auth.refreshSession({ refresh_token });
    if (error || !data.session) return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    res.json(await sessionPayload(data.session));
  } catch (err) {
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Checks the Bearer token with Supabase and attaches the user and profile.
async function authenticate(req, res, next, allowPendingDeletion) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'Please sign in.' });
    const { data, error } = await dataDb.auth.getUser(token);
    if (error || !data || !data.user) return res.status(401).json({ error: 'Please sign in.' });
    const profile = await getAccountProfile(data.user.id);
    if (!profile) return res.status(403).json({ error: 'Account setup is incomplete.' });
    if (profile.suspended_at) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    if (profile.deletion_requested_at && !allowPendingDeletion) {
      return res.status(403).json({
        error: 'This account is scheduled for deletion. Sign in to restore it.',
        code: 'ACCOUNT_DELETION_PENDING',
        deletion_requested_at: profile.deletion_requested_at
      });
    }
    req.user = data.user;
    req.token = token;
    req.profile = profile;
    try {
      const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
      req.sessionId = typeof claims.session_id === 'string' ? claims.session_id : null;
    } catch (claimErr) {
      console.error('Auth token claims could not be read:', claimErr.message);
      return res.status(401).json({ error: 'Please sign in again.' });
    }
    next();
  } catch (err) {
    console.error('Auth check error:', err);
    res.status(500).json({ error: 'Could not verify the account.' });
  }
}
function requireAuth(req, res, next) { return authenticate(req, res, next, false); }
function requireAuthAllowPending(req, res, next) { return authenticate(req, res, next, true); }

app.get('/api/auth/me', requireAuthAllowPending, async (req, res) => {
  res.json({ user: publicUser(req.user, req.profile) });
});
app.post('/api/auth/signout', requireAuthAllowPending, async (req, res) => {
  const { error } = await dataDb.auth.admin.signOut(req.token);
  if (error) console.error('Signout failed:', error.message);
  try { await clearAdminMfaSession(req.user.id, req.sessionId); }
  catch (err) { console.error('Admin session cleanup failed:', err.message); }
  res.json({ success: true });
});

// Forgot password. The answer is always the same, so it can't be used to find out who has an account.
app.post('/api/auth/forgot', authLimiter, async (req, res) => {
  try {
    const email = String((req.body || {}).email || '').trim();
    // Over the limit: send nothing, but still give the usual answer so nobody can tell it happened.
    if (email.length <= 320 && EMAIL_RE.test(email) && forgotPerEmail(email.toLowerCase())) {
      const { error } = await authDb.auth.resetPasswordForEmail(email, SITE_URL ? { redirectTo: SITE_URL } : {});
      if (error) console.error('Forgot-password error:', error.message);
    }
  } catch (err) { console.error('Forgot-password error:', err); }
  res.json({ success: true });
});

// Which ways of signing in a token came from (the "amr" claim). A token from a password sign-in is an ordinary session;
// only a token that came from an emailed link may be used to set a new password without knowing the old one.
// The token has already been checked by Supabase before this reads it.
const RESET_METHODS = new Set(['recovery', 'otp', 'magiclink']);
function signInMethods(token) {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    return Array.isArray(claims.amr) ? claims.amr.map(a => String((a && a.method) || a).toLowerCase()) : [];
  } catch (e) { return []; }
}
function isResetToken(token) {
  const methods = signInMethods(token);
  return methods.length > 0 && methods.every(m => RESET_METHODS.has(m));
}

// Set a new password using the token from the reset email link
app.post('/api/auth/reset', authLimiter, async (req, res) => {
  const EXPIRED = { error: 'This reset link has expired or was already used. Please ask for a new one.' };
  try {
    const { access_token, password } = req.body || {};
    if (typeof access_token !== 'string' || !access_token || access_token.length > 4096) return res.status(400).json(EXPIRED);
    if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    if (password.length > 200) return res.status(400).json({ error: 'Password is too long.' });
    const { data, error } = await dataDb.auth.getUser(access_token);
    if (error || !data || !data.user) return res.status(400).json(EXPIRED);
    if (!isResetToken(access_token)) {
      console.warn('Reset refused: that token did not come from a reset email. Sign-in methods on it:', signInMethods(access_token).join(',') || '(none)');
      return res.status(400).json(EXPIRED);
    }
    const { error: upErr } = await dataDb.auth.admin.updateUserById(data.user.id, { password });
    if (upErr) { console.error('Password reset error:', upErr.message); return res.status(400).json({ error: 'Could not set the new password. Please try again.' }); }
    const { error: signoutErr } = await dataDb.auth.admin.signOut(access_token, 'global');
    if (signoutErr) console.error('Password reset session cleanup failed:', signoutErr.message);
    try { await clearAdminMfaSession(data.user.id); }
    catch (cleanupErr) { console.error('Password reset admin-session cleanup failed:', cleanupErr.message); }
    res.json({ success: true });
  } catch (err) {
    console.error('Reset error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Schedule the signed-in user's account and active records for deletion. The password is rechecked first.
app.post('/api/auth/delete-account', authLimiter, requireAuth, async (req, res) => {
  try {
    const { password } = req.body || {};
    if (typeof password !== 'string' || !password || !req.user.email) return res.status(400).json({ error: 'Please enter your password.' });
    const { data: check, error: pwErr } = await authDb.auth.signInWithPassword({ email: req.user.email, password });
    if (pwErr || !check || !check.session) return res.status(400).json({ error: 'That password is not correct.' });
    const { error: checkSessionSignoutErr } = await dataDb.auth.admin.signOut(check.session.access_token, 'local');
    if (checkSessionSignoutErr) console.error('Account deletion password-check session cleanup failed:', checkSessionSignoutErr.message);
    const id = req.user.id;
    const { data: requestedAt, error: requestErr } = await dataDb.rpc('request_account_deletion', { p_user_id: id });
    if (requestErr) throw requestErr;
    dropLoadCache(id);
    const { error: signoutErr } = await dataDb.auth.admin.signOut(req.token, 'global');
    if (signoutErr) console.error('Account deletion signout failed:', signoutErr.message);
    try { await clearAdminMfaSession(id); }
    catch (cleanupErr) { console.error('Account deletion admin-session cleanup failed:', cleanupErr.message); }
    res.json({
      success: true,
      deletion_requested_at: requestedAt,
      permanent_deletion_at: new Date(new Date(requestedAt).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
    });
  } catch (err) {
    console.error('Delete-account error:', err);
    res.status(500).json({ error: 'Could not schedule account deletion. Please try again, or contact us.' });
  }
});

app.post('/api/auth/cancel-account-deletion', authLimiter, requireAuthAllowPending, async (req, res) => {
  try {
    const { error } = await dataDb.rpc('cancel_account_deletion', { p_user_id: req.user.id });
    if (error) throw error;
    dropLoadCache(req.user.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Account deletion recovery failed:', err);
    res.status(400).json({ error: 'Could not restore the account. The 30-day recovery period may have expired.' });
  }
});

// Change password: asks for the current one first, then signs every other device out.
app.post('/api/auth/change-password', authLimiter, requireAuth, async (req, res) => {
  try {
    const { current, password } = req.body || {};
    if (typeof current !== 'string' || !current || !req.user.email) return res.status(400).json({ error: 'Please enter your current password.' });
    if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'The new password must be at least 8 characters.' });
    if (password.length > 200) return res.status(400).json({ error: 'The new password is too long.' });
    if (password === current) return res.status(400).json({ error: 'The new password must be different from the current one.' });
    const { data: check, error: pwErr } = await authDb.auth.signInWithPassword({ email: req.user.email, password: current });
    if (pwErr || !check || !check.session) return res.status(400).json({ error: 'Your current password is not correct.' });
    const { error: upErr } = await dataDb.auth.admin.updateUserById(req.user.id, { password });
    if (upErr) { console.error('Change-password error:', upErr.message); return res.status(400).json({ error: 'Could not change the password. Please try again.' }); }
    const { error: signoutErr } = await dataDb.auth.admin.signOut(check.session.access_token, 'global');
    if (signoutErr) console.error('Change-password session cleanup failed:', signoutErr.message);
    try { await clearAdminMfaSession(req.user.id); }
    catch (cleanupErr) { console.error('Change-password admin-session cleanup failed:', cleanupErr.message); }
    res.json({ success: true });
  } catch (err) {
    console.error('Change-password error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Sign out of every device (use this if you think someone else has your session).
app.post('/api/auth/signout-everywhere', authLimiter, requireAuthAllowPending, async (req, res) => {
  const { error } = await dataDb.auth.admin.signOut(req.token, 'global');
  if (error) console.error('Signout-everywhere failed:', error.message);
  try { await clearAdminMfaSession(req.user.id); }
  catch (err) { console.error('Admin session cleanup failed:', err.message); }
  res.json({ success: true });
});

async function clearAdminMfaSession(userId, sessionId) {
  if (sessionId === null) return;
  let query = dataDb.from('admin_mfa_sessions').delete().eq('user_id', userId);
  if (sessionId) query = query.eq('session_id', sessionId);
  const { error } = await query;
  if (error) throw error;
}

async function requireAdmin(req, res, next) {
  if (!req.profile || req.profile.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  try {
    const { data, error } = await dataDb.auth.getClaims(req.token);
    const sessionId = data && data.claims && data.claims.session_id;
    if (error || typeof sessionId !== 'string') {
      return res.status(401).json({ error: 'Please sign in again.' });
    }
    const { data: proof, error: proofErr } = await dataDb.from('admin_mfa_sessions')
      .select('session_id')
      .eq('session_id', sessionId)
      .eq('user_id', req.user.id)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();
    if (proofErr) throw proofErr;
    if (!proof) return res.status(403).json({ error: 'Complete admin email verification by signing in again.', code: 'ADMIN_MFA_REQUIRED' });
    req.adminSessionId = sessionId;
    next();
  } catch (err) {
    console.error('Admin authorization failed:', err);
    res.status(500).json({ error: 'Could not verify admin access.' });
  }
}

app.get('/api/admin/me', requireAuth, requireAdmin, (req, res) => {
  res.json({ user_id: req.user.id, role: 'admin', mfa_verified: true });
});

// ---- records: every query is limited to the signed-in user -----------------------
const TEXT_FIELDS = ['code', 'taxon', 'common', 'location', 'grid_reference', 'vice_county',
  'stage', 'status', 'sex', 'date', 'recorder', 'determiner', 'method', 'reference', 'comment', 'source', 'record_group'];
const GROUPS = ['Moths', 'Plants', 'Other wildlife'];
const LONG_FIELDS = new Set(['comment', 'source']);
const MAX_BATCH = 500000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADMIN_RECORD_COLUMNS = ['id', 'record_uuid', ...TEXT_FIELDS, 'quantity'].join(',');
const SITE_GRID_REF_RE = /^[A-HJ-Z]{2}(?:\d{2}|\d{4}|\d{6}|\d{8}|\d{10})$/i;
function cleanSiteInput(raw, userId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Invalid site details.' };
  const name = String(raw.name || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 120);
  const gridReference = String(raw.grid_reference || '').replace(/\s+/g, '').toUpperCase();
  const viceCounty = String(raw.vice_county || '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 80);
  const hasLatitude = raw.latitude !== null && raw.latitude !== undefined && raw.latitude !== '';
  const hasLongitude = raw.longitude !== null && raw.longitude !== undefined && raw.longitude !== '';
  const latitude = hasLatitude ? Number(raw.latitude) : null;
  const longitude = hasLongitude ? Number(raw.longitude) : null;
  if (!name) return { error: 'Enter a site name.' };
  if (gridReference && !SITE_GRID_REF_RE.test(gridReference)) return { error: 'Enter a valid OS grid reference.' };
  if (hasLatitude !== hasLongitude || (hasLatitude && (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      latitude < 49.8 || latitude > 61 || longitude < -8.8 || longitude > 1.8))) {
    return { error: 'Enter valid coordinates for Great Britain.' };
  }
  if ((!gridReference && hasLatitude) || (gridReference && hasLatitude && !SITE_GRID_REF_RE.test(gridReference))) {
    return { error: 'Coordinates must belong to a valid grid reference.' };
  }
  return {
    value: {
      user_id: userId,
      name,
      grid_reference: gridReference || null,
      vice_county: viceCounty,
      latitude,
      longitude
    }
  };
}
function normalizeRecordId(id) {
  if (Number.isSafeInteger(id) && id > 0) return String(id);
  return typeof id === 'string' && /^\d{1,64}$/.test(id) ? id : null;
}

// Only known columns are accepted; id / user_id / anything else sent by the browser is ignored.
// user_id is always set here, from the verified token.
function cleanRecord(raw, userId) {
  const r = { user_id: userId };
  if (!raw || typeof raw !== 'object') return r;
  for (const f of TEXT_FIELDS) {
    if (raw[f] === undefined || raw[f] === null) continue;
    r[f] = String(raw[f]).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, LONG_FIELDS.has(f) ? 4000 : 300);
  }
  if (r.record_group !== undefined && !GROUPS.includes(r.record_group)) r.record_group = 'Moths';
  // blank, zero or unreadable stays 0; it is never changed to 1
  const q = parseInt(raw.quantity, 10);
  r.quantity = Number.isFinite(q) && q > 0 ? Math.min(q, 1000000) : 0;
  return r;
}
function serverRecordKey(r) {
  const clean = v => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return [
    r.date, r.taxon || r.common, r.location, r.grid_reference,
    r.quantity, r.stage, r.recorder, r.method,
    /^(not recorded)?$/i.test(String(r.sex ?? '').trim()) ? '' : r.sex
  ].map(clean).join('|');
}
const validIds = ids => Array.isArray(ids) && ids.length > 0 && ids.length <= 1000 && ids.every(i => typeof i === 'string' && i.length <= 64);

app.get('/api/sites', requireAuth, async (req, res) => {
  try {
    const { data, error } = await dataDb.from('sites')
      .select('id,name,grid_reference,vice_county,latitude,longitude')
      .eq('user_id', req.user.id)
      .order('name')
      .limit(5000);
    if (error) throw error;
    res.json({ sites: data || [] });
  } catch (err) {
    console.error('Sites load failed:', err);
    res.status(500).json({ error: 'Could not load your sites.' });
  }
});

app.post('/api/sites/sync', requireAuth, async (req, res) => {
  try {
    const input = req.body && req.body.sites;
    if (!Array.isArray(input) || input.length > 1000) return res.status(400).json({ error: 'Invalid local site list.' });
    const rows = [];
    const invalid = [];
    const names = new Set();
    for (const raw of input) {
      const result = cleanSiteInput(raw, req.user.id);
      if (result.error) {
        if (raw && typeof raw.name === 'string') invalid.push(raw.name.slice(0, 120));
        continue;
      }
      const key = result.value.name.toLowerCase();
      if (names.has(key)) continue;
      names.add(key);
      rows.push(result.value);
    }
    if (rows.length) {
      const { error } = await dataDb.from('sites').upsert(rows, {
        onConflict: 'user_id,name_key',
        ignoreDuplicates: true
      });
      if (error) throw error;
    }
    const { data, error } = await dataDb.from('sites')
      .select('id,name,grid_reference,vice_county,latitude,longitude')
      .eq('user_id', req.user.id)
      .order('name')
      .limit(5000);
    if (error) throw error;
    const remoteByName = new Map((data || []).map(site => [site.name.toLowerCase(), site]));
    const conflicts = rows.filter(site => {
      const remote = remoteByName.get(site.name.toLowerCase());
      return remote && (
        (remote.grid_reference || '').toUpperCase() !== (site.grid_reference || '').toUpperCase() ||
        (remote.vice_county || '').trim().toLowerCase() !== (site.vice_county || '').trim().toLowerCase()
      );
    }).map(site => site.name);
    res.json({ sites: data || [], conflicts, invalid });
  } catch (err) {
    console.error('Legacy site merge failed:', err);
    res.status(500).json({ error: 'Could not merge the saved sites. Your local copy has been kept.' });
  }
});

app.post('/api/sites', requireAuth, async (req, res) => {
  try {
    const result = cleanSiteInput(req.body, req.user.id);
    if (result.error) return res.status(400).json({ error: result.error });
    const { data, error } = await dataDb.from('sites')
      .insert(result.value)
      .select('id,name,grid_reference,vice_county,latitude,longitude')
      .single();
    if (error && error.code === '23505') return res.status(409).json({ error: 'A site with that name already exists.' });
    if (error) throw error;
    res.status(201).json({ site: data });
  } catch (err) {
    console.error('Site create failed:', err);
    res.status(500).json({ error: 'Could not save the site.' });
  }
});

app.patch('/api/sites/:siteId', requireAuth, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.siteId)) return res.status(400).json({ error: 'Invalid site ID.' });
    const result = cleanSiteInput(req.body, req.user.id);
    if (result.error) return res.status(400).json({ error: result.error });
    const { data, error } = await dataDb.from('sites')
      .update({
        name: result.value.name,
        grid_reference: result.value.grid_reference,
        vice_county: result.value.vice_county,
        latitude: result.value.latitude,
        longitude: result.value.longitude,
        updated_at: new Date().toISOString()
      })
      .eq('id', req.params.siteId)
      .eq('user_id', req.user.id)
      .select('id,name,grid_reference,vice_county,latitude,longitude')
      .maybeSingle();
    if (error && error.code === '23505') return res.status(409).json({ error: 'A site with that name already exists.' });
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Site not found.' });
    res.json({ site: data });
  } catch (err) {
    console.error('Site update failed:', err);
    res.status(500).json({ error: 'Could not update the site.' });
  }
});

app.delete('/api/sites/:siteId', requireAuth, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.siteId)) return res.status(400).json({ error: 'Invalid site ID.' });
    const { data, error } = await dataDb.from('sites')
      .delete()
      .eq('id', req.params.siteId)
      .eq('user_id', req.user.id)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Site not found.' });
    res.json({ success: true });
  } catch (err) {
    console.error('Site removal failed:', err);
    res.status(500).json({ error: 'Could not remove the site.' });
  }
});

app.post('/api/sites/nearest', requireAuth, async (req, res) => {
  try {
    const latitude = Number(req.body && req.body.latitude);
    const longitude = Number(req.body && req.body.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < 49.8 || latitude > 61 || longitude < -8.8 || longitude > 1.8) {
      return res.status(400).json({ error: 'Enter valid coordinates for Great Britain.' });
    }
    const { data, error } = await dataDb.rpc('find_nearby_user_site', {
      p_user_id: req.user.id,
      p_latitude: latitude,
      p_longitude: longitude,
      p_radius_m: 100
    });
    if (error) throw error;
    res.json({ threshold_m: 100, nearest: Array.isArray(data) ? data[0] || null : null });
  } catch (err) {
    console.error('Nearest site lookup failed:', err);
    res.status(500).json({ error: 'Could not check nearby sites.' });
  }
});

app.get('/api/dashboard/sites', requireAuth, async (req, res) => {
  try {
    const group = typeof req.query.group === 'string' ? req.query.group : '';
    const yearValue = typeof req.query.year === 'string' ? req.query.year : '';
    const year = yearValue && /^\d{4}$/.test(yearValue) ? Number(yearValue) : null;
    if (group && !GROUPS.includes(group)) return res.status(400).json({ error: 'Invalid recording group.' });
    if (yearValue && (!year || year < 1800 || year > 2200)) return res.status(400).json({ error: 'Invalid year.' });
    const { data, error } = await dataDb.rpc('aggregate_user_sites', {
      p_user_id: req.user.id,
      p_record_group: group || null,
      p_year: year
    });
    if (error) throw error;
    res.json({ sites: data || [] });
  } catch (err) {
    console.error('Dashboard site aggregation failed:', err);
    res.status(500).json({ error: 'Could not load the site summary.' });
  }
});

app.post('/api/records/create', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.record || typeof body.record !== 'object' || Array.isArray(body.record)) {
      return res.status(400).json({ error: 'Record details are required.' });
    }
    const siteId = body.siteId === undefined || body.siteId === null ? null : body.siteId;
    if (siteId !== null && (typeof siteId !== 'string' || !UUID_RE.test(siteId))) {
      return res.status(400).json({ error: 'Invalid site ID.' });
    }
    if (siteId !== null && body.newSite) return res.status(400).json({ error: 'Choose an existing site or create a new one.' });
    let newSite = null;
    if (body.newSite !== undefined && body.newSite !== null) {
      const result = cleanSiteInput(body.newSite, req.user.id);
      if (result.error || !result.value.grid_reference || result.value.latitude === null) {
        return res.status(400).json({ error: result.error || 'A new site needs a grid reference and coordinates.' });
      }
      newSite = result.value;
    }
    const record = cleanRecord(body.record, req.user.id);
    const requestedUuid = body.requestId || body.record.record_uuid;
    if (requestedUuid !== undefined && (typeof requestedUuid !== 'string' || !UUID_RE.test(requestedUuid))) {
      return res.status(400).json({ error: 'Invalid record ID.' });
    }
    record.record_uuid = requestedUuid || crypto.randomUUID();
    const { data, error } = await dataDb.rpc('create_record_with_site', {
      p_user_id: req.user.id,
      p_record: record,
      p_site_id: siteId,
      p_new_site: newSite
    });
    if (error) throw error;
    const saved = Array.isArray(data) ? data[0] : data;
    if (!saved) throw new Error('The save operation returned no record.');
    dropLoadCache(req.user.id);
    res.status(201).json({ success: true, record: saved });
  } catch (err) {
    console.error('Single record create failed:', err);
    res.status(500).json({ error: 'Could not save the record and site. Your form has been kept.' });
  }
});

// Load this user's records only.
// Fast path: the pages of 1000 are fetched several at a time, and the finished answer is kept for a few minutes
// (and thrown away the moment you add, delete or import anything).
const loadCache = new Map();          // user id -> { t, body }
const loadVersion = new Map();        // user id -> counter, so a slow load can't cache an out-of-date answer
const loadInFlight = new Map();       // user id -> { version, promise }, to coalesce simultaneous cold loads
const LOAD_TTL_MS = 5 * 60 * 1000, LOAD_CACHE_USERS = 5, LOAD_PAGE = 1000, LOAD_PARALLEL = 6;
function dropLoadCache(uid) { loadVersion.set(uid, (loadVersion.get(uid) || 0) + 1); loadCache.delete(uid); }
function getSharedLoad(uid, version, loader) {
  const active = loadInFlight.get(uid);
  if (active && active.version === version) return active.promise;
  const entry = { version, promise: Promise.resolve().then(loader) };
  loadInFlight.set(uid, entry);
  const remove = () => { if (loadInFlight.get(uid) === entry) loadInFlight.delete(uid); };
  entry.promise.then(remove, remove);
  return entry.promise;
}
async function fetchAllRecords(uid) {
  const q = () => dataDb.from('records').select('*', { count: 'exact' })
    .eq('user_id', uid).is('deleted_at', null).order('id', { ascending: true });
  const first = await q().range(0, LOAD_PAGE - 1);
  if (first.error) throw first.error;
  const all = first.data || [];
  const total = first.count || 0;
  if (total <= LOAD_PAGE || all.length < LOAD_PAGE) return all;
  const starts = [];
  for (let from = LOAD_PAGE; from < total; from += LOAD_PAGE) starts.push(from);
  const pages = new Array(starts.length);
  let next = 0;
  const worker = async () => {
    while (next < starts.length) {
      const i = next++;
      const { data, error } = await dataDb.from('records').select('*')
        .eq('user_id', uid).is('deleted_at', null)
        .order('id', { ascending: true }).range(starts[i], starts[i] + LOAD_PAGE - 1);
      if (error) throw error;
      pages[i] = data || [];
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOAD_PARALLEL, starts.length) }, worker));
  pages.forEach(p => { for (const r of p) all.push(r); });
  return all;
}
async function writeAdminAudit(actorId, targetUserId, action) {
  const { error } = await dataDb.from('admin_audit').insert({
    actor_id: actorId,
    target_user_id: targetUserId,
    action
  });
  if (error) throw error;
}

app.get('/api/admin/users', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const queryText = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const isId = UUID_RE.test(queryText);
    if ((!isId && !/^[A-Za-z0-9_.-]{2,20}$/.test(queryText)) || queryText.length > 36) {
      return res.status(400).json({ error: 'Search by username or account ID.' });
    }
    let query = dataDb.from('profiles')
      .select('id,username,role,deletion_requested_at,suspended_at,suspension_reason');
    query = isId ? query.eq('id', queryText) : query.ilike('username', `%${queryText}%`);
    const { data, error } = await query.order('username', { ascending: true }).limit(50);
    if (error) throw error;
    await writeAdminAudit(req.user.id, null, 'account_search');
    res.json({ users: data || [] });
  } catch (err) {
    console.error('Admin account search failed:', err);
    res.status(500).json({ error: 'Could not search accounts.' });
  }
});

app.patch('/api/admin/users/:userId/suspension', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUserId = req.params.userId;
    const { suspended, reason } = req.body || {};
    if (!UUID_RE.test(targetUserId) || typeof suspended !== 'boolean') {
      return res.status(400).json({ error: 'Invalid account action.' });
    }
    if (targetUserId === req.user.id) return res.status(400).json({ error: 'You cannot suspend your own account.' });
    const cleanReason = typeof reason === 'string'
      ? reason.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 200)
      : '';
    if (suspended && !cleanReason) return res.status(400).json({ error: 'Enter a brief reason for suspension.' });
    const { data, error } = await dataDb.rpc('admin_set_user_suspension', {
      p_actor_id: req.user.id,
      p_target_user_id: targetUserId,
      p_suspended: suspended,
      p_reason: cleanReason
    });
    if (error) {
      if (error.code === 'P0001') return res.status(409).json({ error: 'That account cannot be changed.' });
      throw error;
    }
    dropLoadCache(targetUserId);
    res.json({ success: true, suspended_at: data });
  } catch (err) {
    console.error('Admin account suspension failed:', err);
    res.status(500).json({ error: 'Could not update that account.' });
  }
});

app.post('/api/admin/users/:userId/delete', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUserId = req.params.userId;
    if (!UUID_RE.test(targetUserId)) return res.status(400).json({ error: 'Invalid account ID.' });
    if (targetUserId === req.user.id) return res.status(400).json({ error: 'You cannot schedule your own account for deletion here.' });
    const { data, error } = await dataDb.rpc('admin_schedule_account_deletion', {
      p_actor_id: req.user.id,
      p_target_user_id: targetUserId
    });
    if (error) {
      if (error.code === 'P0001') return res.status(409).json({ error: 'That account cannot be scheduled for deletion.' });
      throw error;
    }
    dropLoadCache(targetUserId);
    res.json({
      success: true,
      deletion_requested_at: data,
      permanent_deletion_at: new Date(new Date(data).getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
    });
  } catch (err) {
    console.error('Admin account deletion scheduling failed:', err);
    res.status(500).json({ error: 'Could not schedule that account for deletion.' });
  }
});

app.get('/api/admin/users/:userId/records', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUserId = req.params.userId;
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!UUID_RE.test(targetUserId) || !Number.isSafeInteger(offset) || offset < 0 ||
        offset > MAX_BATCH || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return res.status(400).json({ error: 'Invalid records page.' });
    }
    const { data: profile, error: profileError } = await dataDb.from('profiles')
      .select('id')
      .eq('id', targetUserId)
      .maybeSingle();
    if (profileError) throw profileError;
    if (!profile) return res.status(404).json({ error: 'Account not found.' });
    const { data, error, count } = await dataDb.from('records')
      .select(ADMIN_RECORD_COLUMNS, { count: 'exact' })
      .eq('user_id', targetUserId)
      .is('deleted_at', null)
      .order('id', { ascending: true })
      .range(offset, offset + limit - 1);
    if (error) throw error;
    await writeAdminAudit(req.user.id, targetUserId, 'account_records_viewed');
    res.json({ records: data || [], count: count || 0, offset, limit });
  } catch (err) {
    console.error('Admin record view failed:', err);
    res.status(500).json({ error: "Could not load that account's records." });
  }
});

app.get('/api/admin/users/:userId/export', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUserId = req.params.userId;
    if (!UUID_RE.test(targetUserId)) return res.status(400).json({ error: 'Invalid account ID.' });
    const { data: profile, error: profileError } = await dataDb.from('profiles')
      .select('id')
      .eq('id', targetUserId)
      .maybeSingle();
    if (profileError) throw profileError;
    if (!profile) return res.status(404).json({ error: 'Account not found.' });
    const records = await fetchAllRecords(targetUserId);
    await writeAdminAudit(req.user.id, targetUserId, 'account_records_exported');
    res.json({
      count: records.length,
      records: records.map(record => Object.fromEntries(
        ADMIN_RECORD_COLUMNS.split(',').map(field => [field, record[field]])
      ))
    });
  } catch (err) {
    console.error('Admin record export failed:', err);
    res.status(500).json({ error: "Could not export that account's records." });
  }
});

app.get('/api/load', requireAuth, async (req, res) => {
  try {
    const uid = req.user.id;
    const hit = loadCache.get(uid);
    if (hit && Date.now() - hit.t < LOAD_TTL_MS) return res.type('json').send(hit.body);
    const ver = loadVersion.get(uid) || 0;
    const body = await getSharedLoad(uid, ver, async () => {
      const all = await fetchAllRecords(uid);
      // user_id is not needed by the browser
      const result = JSON.stringify(all.map(({ user_id, ...rest }) => rest));
      if ((loadVersion.get(uid) || 0) === ver) {
        loadCache.set(uid, { t: Date.now(), body: result });
        if (loadCache.size > LOAD_CACHE_USERS) loadCache.delete(loadCache.keys().next().value);
      }
      return result;
    });
    res.type('json').send(body);
  } catch (err) {
    console.error('Load error:', err);
    res.status(500).json({ error: 'Could not load records.' });
  }
});

app.get('/api/records/deleted', requireAuth, async (req, res) => {
  try {
    const offset = req.query.offset === undefined ? 0 : Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      return res.status(400).json({ error: 'Invalid page offset.' });
    }
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error, count } = await dataDb.from('records')
      .select('*', { count: 'exact' })
      .eq('user_id', req.user.id)
      .not('deleted_at', 'is', null)
      .gt('deleted_at', cutoff)
      .order('deleted_at', { ascending: false })
      .range(offset, offset + 99);
    if (error) throw error;
    const records = (data || []).map(({ user_id, ...record }) => record);
    res.json({ records, hasMore: offset + records.length < (count || 0) });
  } catch (err) {
    console.error('Recently deleted records load failed:', err);
    res.status(500).json({ error: 'Could not load recently deleted records.' });
  }
});

app.post('/api/records/:recordUuid/restore', requireAuth, async (req, res) => {
  try {
    const { recordUuid } = req.params;
    if (!UUID_RE.test(recordUuid)) return res.status(400).json({ error: 'Invalid record ID.' });
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await dataDb.from('records')
      .update({ deleted_at: null })
      .eq('record_uuid', recordUuid)
      .eq('user_id', req.user.id)
      .not('deleted_at', 'is', null)
      .gt('deleted_at', cutoff)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Record not found or its recovery period has expired.' });
    dropLoadCache(req.user.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Record restore failed:', err);
    res.status(500).json({ error: 'Could not restore the record.' });
  }
});

app.post('/api/records/restore-many', requireAuth, async (req, res) => {
  try {
    const { recordUuids } = req.body || {};
    if (!Array.isArray(recordUuids) || recordUuids.length < 1 || recordUuids.length > 1000 ||
        !recordUuids.every(id => typeof id === 'string' && UUID_RE.test(id))) {
      return res.status(400).json({ error: 'No valid record IDs provided.' });
    }
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await dataDb.from('records')
      .update({ deleted_at: null })
      .eq('user_id', req.user.id)
      .in('record_uuid', recordUuids)
      .not('deleted_at', 'is', null)
      .gt('deleted_at', cutoff)
      .select('record_uuid');
    if (error) throw error;
    dropLoadCache(req.user.id);
    res.json({ success: true, restored: (data || []).length });
  } catch (err) {
    console.error('Records restore failed:', err);
    res.status(500).json({ error: 'Could not restore the selected records.' });
  }
});

app.get('/api/records/:recordUuid/history', requireAuth, async (req, res) => {
  try {
    const { recordUuid } = req.params;
    if (!UUID_RE.test(recordUuid)) return res.status(400).json({ error: 'Invalid record ID.' });
    const cutoff = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await dataDb.from('record_audit')
      .select('action, version, changed_fields, created_at')
      .eq('user_id', req.user.id)
      .eq('record_uuid', recordUuid)
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;
    res.json({ history: data || [] });
  } catch (err) {
    console.error('Record history load failed:', err);
    res.status(500).json({ error: 'Could not load record history.' });
  }
});

// Delete a single record to the 30-day recovery bin (own records only).
app.post('/api/delete', requireAuth, async (req, res) => {
  try {
    const { id } = req.body || {};
    const recordId = normalizeRecordId(id);
    if (!recordId) return res.status(400).json({ error: 'Invalid id' });
    const { data, error } = await dataDb.from('records')
      .update({ deleted_at: new Date().toISOString() })
      .eq('id', recordId)
      .eq('user_id', req.user.id)
      .is('deleted_at', null)
      .select('id')
      .maybeSingle();
    dropLoadCache(req.user.id);
    if (error) throw error;
    res.json({ success: true, deleted: Boolean(data) });
  } catch (err) {
    console.error('Delete error:', err);
    res.status(500).json({ error: 'Could not delete record.' });
  }
});

app.patch('/api/records/bulk-update', requireAuth, async (req, res) => {
  try {
    const { ids, changes: input } = req.body || {};
    if (!validIds(ids) || ids.some(id => !id.trim())) {
      return res.status(400).json({ success: false, error: 'No valid record IDs provided' });
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return res.status(400).json({ success: false, error: 'Record changes are required' });
    }
    if (input.record_group !== undefined && input.record_group !== null &&
        input.record_group !== '' && !GROUPS.includes(input.record_group)) {
      return res.status(400).json({ success: false, error: 'Invalid record group' });
    }

    const provided = {};
    for (const field of [...TEXT_FIELDS, 'quantity']) {
      const value = input[field];
      if (value === undefined || value === null || String(value).trim() === '') continue;
      provided[field] = value;
    }
    if (!Object.keys(provided).length) {
      return res.status(400).json({ success: false, error: 'Enter at least one non-empty field to apply' });
    }

    const updates = cleanRecord(provided, req.user.id);
    delete updates.user_id;
    if (!Object.prototype.hasOwnProperty.call(provided, 'quantity')) delete updates.quantity;
    const { data, error } = await dataDb.from('records')
      .update(updates)
      .eq('user_id', req.user.id)
      .is('deleted_at', null)
      .in('id', ids)
      .select('id');
    if (error) throw error;
    dropLoadCache(req.user.id);
    res.json({ success: true, updated: (data || []).length });
  } catch (err) {
    console.error('Bulk update records error:', err);
    res.status(500).json({ success: false, error: 'Could not update the selected records.' });
  }
});

app.patch('/api/records/:id', requireAuth, async (req, res) => {
  try {
    const recordId = normalizeRecordId(req.params.id);
    if (!recordId) return res.status(400).json({ success: false, error: 'Invalid id' });
    const id = recordId;
    const input = req.body;
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        !Object.keys(input).some(field => TEXT_FIELDS.includes(field) || field === 'quantity')) {
      return res.status(400).json({ success: false, error: 'Record fields are required' });
    }

    const updates = cleanRecord(input, req.user.id);
    delete updates.user_id;
    const { data, error } = await dataDb.from('records')
      .update(updates)
      .eq('id', id)
      .eq('user_id', req.user.id)
      .is('deleted_at', null)
      .select('id')
      .maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ success: false, error: 'Record not found' });
    dropLoadCache(req.user.id);
    res.json({ success: true });
  } catch (err) {
    console.error('Update record error:', err);
    res.status(500).json({ success: false, error: 'Could not update record.' });
  }
});

// Batch import — adds records, never deletes anything
const importing = new Set();   // user ids with an import running (one at a time, so a few big uploads can't fill the server's memory)
function oneImportAtATime(req, res, next) {
  const uid = req.user.id;
  if (importing.has(uid)) return res.status(429).json({ success: false, error: 'An import is already running. Please wait for it to finish.' });
  importing.add(uid);
  res.on('close', () => importing.delete(uid));
  next();
}
app.post('/api/records/batch', requireAuth, oneImportAtATime, bigJson, async (req, res) => {
  try {
    const { records } = req.body || {};
    if (!Array.isArray(records)) {
      return res.status(400).json({ success: false, error: 'records must be an array' });
    }
    if (records.length > MAX_BATCH) {
      return res.status(400).json({ success: false, error: `Too many records in one upload (max ${MAX_BATCH}).` });
    }
    const submitted = records.map((r, i) => {
      const row = cleanRecord(r, req.user.id);
      // Stable, safe-to-repeat identity: keep a client-supplied UUID when valid,
      // otherwise mint one now (instead of a DB default) so a retry of the same
      // import in this request's lifetime collides on record_uuid and is skipped
      // as already-present rather than duplicated. Duplicates within the upload
      // itself are still collapsed by serverRecordKey below.
      const requested = r && typeof r === 'object' ? (r.record_uuid || r.requestId) : null;
      row.record_uuid = (typeof requested === 'string' && UUID_RE.test(requested))
        ? requested : crypto.randomUUID();
      return row;
    });
    const seen = new Set();
    let skipped = 0;
    const rows = [];
    submitted.forEach(row => {
      const key = serverRecordKey(row);
      if (seen.has(key)) { skipped++; return; }
      seen.add(key);
      rows.push(row);
    });
    let saved = 0;
    const batchSize = 1000, concurrency = 3;    // bigger inserts, a few at the same time
    const batches = [];
    for (let i = 0; i < rows.length; i += batchSize) batches.push(rows.slice(i, i + batchSize));
    let next = 0;
    const worker = async () => {
      while (next < batches.length) {
        const batch = batches[next++];
        const { error } = await dataDb.from('records').insert(batch);
        if (!error) { saved += batch.length; continue; }
        if (error.code !== '23505') throw error;

        // A unique-constraint clash somewhere in this batch: retry row by row so that
        // only the clashing rows are skipped, not the whole batch.
        for (const row of batch) {
          const { error: rowError } = await dataDb.from('records').insert(row);
          if (!rowError) saved++;
          else if (rowError.code === '23505') skipped++;
          else throw rowError;
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));
    } finally {
      dropLoadCache(req.user.id);
    }
    res.json({ success: true, saved, skipped });
  } catch (err) {
    console.error('Batch error:', err);
    res.status(500).json({ success: false, error: 'Could not save records.' });
  }
});

// Move multiple records to the 30-day recovery bin (own records only).
app.post('/api/records/delete-many', requireAuth, async (req, res) => {
  try {
    const { ids } = req.body || {};
    if (!validIds(ids)) return res.status(400).json({ success: false, error: 'No valid IDs provided' });
    const { data, error } = await dataDb
      .from('records')
      .update({ deleted_at: new Date().toISOString() })
      .eq('user_id', req.user.id)
      .is('deleted_at', null)
      .in('id', ids)
      .select('id');
    dropLoadCache(req.user.id);
    if (error) throw error;
    res.json({ success: true, deleted: (data || []).length });
  } catch (err) {
    console.error('Delete-many error:', err);
    res.status(500).json({ success: false, error: 'Could not delete records.' });
  }
});

// NOTE: the old POST /api/save endpoint (which wiped the whole records table) has been removed.
// With several users it would have deleted everyone's records.

// ============================================================================
// TAXON LOOKUP  —  ABH checklist (local CSV)  +  NBN Atlas (licence-checked)
// ============================================================================
//
// 1. ABH checklist (Agassiz-Bradley-Heath). Download the list in CSV format and save it as
//    data/abh_moth_list.csv (or set ABH_CSV_PATH in .env). It is read once at start-up and
//    searched in memory. It supplies taxon, vernacular name and recording code.
//
// 2. NBN Atlas occurrence API (https://api.nbnatlas.org/ -> records-ws.nbnatlas.org).
//    Every occurrence record carries its own `license` and `dataProviderName`. Because this
//    site is commercial we:
//      - NEVER use a record whose licence is Non-Commercial (CC-BY-NC, CC-BY-NC-SA, CC-BY-NC-ND...)
//      - NEVER use a record whose licence is missing/unknown (we cannot show it is safe)
//      - only accept licences on an allow-list (CC0, CC-BY, OGL, public domain)
//      - return `dataProviderName` so the page can show the mandatory attribution.
//    The NBN Atlas API is public, needs no key and is only ever called from this server
//    (never from the browser), with a timeout, a short cache and a limit on query length.

const fs = require('fs');

const NBN_RECORDS_URL = 'https://records-ws.nbnatlas.org/occurrences/search';
const ABH_CSV_PATH = process.env.ABH_CSV_PATH || path.join(__dirname, 'data', 'abh_moth_list.csv');

// ---- licence rules ----------------------------------------------------------
function normaliseLicence(l) {
  return String(l || '').trim().toLowerCase()
    .replace(/\(int\)|international/g, ' ')
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
}
function isNonCommercial(l) {
  const n = normaliseLicence(l);
  return /(^|-)nc(-|$)/.test(n) || n.includes('noncommercial') || n.includes('non-commercial');
}
// Add to this list only after checking the licence permits commercial use on your site.
const COMMERCIAL_OK = [
  /^cc0(-|$)/,                    // CC0 public domain dedication
  /^cc-by(-\d(\.\d)?)?$/,         // CC-BY, CC-BY-4.0, CC-BY-3.0 (attribution only)
  /^creative-commons-attribution(-\d(\.\d)?)?$/,
  /^ogl(-|$)/,                    // Open Government Licence
  /^open-government-licen[cs]e/,
  /^public-domain$/
];
function licenceAllowedCommercially(l) {
  if (!normaliseLicence(l)) return false;       // missing -> exclude
  if (isNonCommercial(l)) return false;         // CC-BY-NC etc -> exclude
  const n = normaliseLicence(l);
  return COMMERCIAL_OK.some(re => re.test(n));
}
function cleanProvider(p) {
  return String(p || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}
function attributionText(provider) {
  return provider ? `Records provided by ${provider}, accessed through the NBN Atlas` : '';
}

// ---- ABH checklist (CSV) ----------------------------------------------------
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
      if (row.some(f => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(f => f.trim() !== '')) rows.push(row);
  return rows;
}

// The NHM spreadsheet is a Recorder/UKSI-style taxon-list export: one row per NAME (Latin, English, synonyms),
// linked together by keys, rather than one row per species. This folds it back into one entry per species.
function parseRecorderFormat(dataRows, lower) {
  const col = n => lower.indexOf(n);
  const iKey = col('taxon_list_item_key'), iName = col('item_name'), iLong = col('long_name'), iLang = col('language'),
        iPref = col('preferred_name'), iParent = col('parent'), iCode = col('lst_itm_code'), iAttr = col('attribute'),
        iVersion = col('taxon_version_key');
  const cell = (r, i) => (i === -1 ? '' : String(r[i] || '').trim());
  const recs = dataRows.map(r => ({
    key: cell(r, iKey), name: cell(r, iName) || cell(r, iLong), lang: cell(r, iLang).toLowerCase(),
    pref: cell(r, iPref), parent: cell(r, iParent), code: cell(r, iCode), attr: cell(r, iAttr),
    version: cell(r, iVersion), raw: r
  })).filter(r => r.name);

  const langCounts = {};
  recs.forEach(r => { langCounts[r.lang || '(blank)'] = (langCounts[r.lang || '(blank)'] || 0) + 1; });
  console.log('ABH (taxon-list format) LANGUAGE values:', JSON.stringify(langCounts));

  const byKey = new Map(recs.filter(r => r.key).map(r => [r.key, r]));
  const isLatin = r => r.lang.startsWith('l');
  const isEnglish = r => r.lang.startsWith('en');
  const entries = new Map();   // accepted taxon-list key -> canonical species and synonyms

  for (const r of recs) {
    if (!isLatin(r) || r.name.split(/\s+/).length < 2) continue;      // species level and below only
    if (r.pref && r.pref !== r.key) continue;                          // skip synonyms (they point at another name)
    entries.set(r.key || r.name, {
      taxon: r.name,
      vernacular: '',
      code: r.code,
      taxonId: r.version,
      taxonListItemKey: r.key,
      synonyms: []
    });
  }
  const resolve = key => {
    if (!key) return null;
    if (entries.has(key)) return entries.get(key);
    const via = byKey.get(key);                                        // follow one hop (e.g. a synonym -> its accepted name)
    return via && via.pref && entries.has(via.pref) ? entries.get(via.pref) : null;
  };
  let linkedEnglish = 0;
  for (const r of recs) {
    if (isLatin(r) && r.pref && r.pref !== r.key) {
      const target = resolve(r.pref);
      if (target && !target.synonyms.includes(r.name)) target.synonyms.push(r.name);
      continue;
    }
    if (!isEnglish(r)) continue;
    const target = resolve(r.pref) || resolve(r.parent);
    if (target && !target.vernacular) { target.vernacular = r.name; linkedEnglish++; }
  }

  const list = [...entries.values()];
  console.log(`ABH (taxon-list format): ${recs.filter(isLatin).length} Latin rows, ${recs.filter(isEnglish).length} English rows, ` +
              `${list.length} species entries, ${linkedEnglish} with a vernacular name, ${list.filter(e => e.code).length} with a code`);
  console.log('ABH sample entries:', JSON.stringify(list.slice(0, 3)));
  if (!linkedEnglish) {
    const sampleOf = f => recs.filter(f).slice(0, 2).map(r => r.raw.join(' | '));
    console.warn('ABH: no vernacular names could be linked. Sample English rows:', JSON.stringify(sampleOf(isEnglish)));
    console.warn('ABH: sample Latin rows:', JSON.stringify(sampleOf(isLatin)));
  }
  return list;
}

let abhList = [];   // [{ taxon, vernacular, code }]
function loadAbhList() {
  try {
    if (!fs.existsSync(ABH_CSV_PATH)) {
      console.warn(`ABH checklist not found at ${ABH_CSV_PATH} - taxon lookup will use the NBN Atlas only.`);
      return;
    }
    const rows = parseCsv(fs.readFileSync(ABH_CSV_PATH, 'utf8'));

    // The header row may not be the first row of the sheet: use the first row that looks like one.
    const looksLikeHeader = /scientific|species|genus|taxon|binomial|latin|name/i;
    const hi = rows.slice(0, 20).findIndex(r => r.filter(c => looksLikeHeader.test(c)).length >= 1);
    if (hi === -1) throw new Error('could not find a header row in the first 20 rows');
    const headers = rows[hi].map(h => h.trim());
    const lower = headers.map(h => h.toLowerCase());

    if (lower.includes('item_name') && lower.includes('language') && lower.includes('taxon_list_item_key')) {
      abhList = parseRecorderFormat(rows.slice(hi + 1), lower);
      if (abhList.length) return;
    }

    const byName = n => (n ? lower.indexOf(String(n).trim().toLowerCase()) : -1);
    const pick = (...tests) => {
      for (const t of tests) { const i = lower.findIndex(h => h && t(h)); if (i !== -1) return i; }
      return -1;
    };

    // Optional overrides in .env, e.g. ABH_COL_TAXON=Scientific name
    let iTaxon = byName(process.env.ABH_COL_TAXON);
    if (iTaxon === -1) iTaxon = pick(h => h.includes('scientific'), h => h.includes('binomial'), h => h.includes('latin'),
      h => ['taxon', 'taxon name', 'species name', 'name'].includes(h), h => h.includes('taxon'));
    const iGenus = pick(h => h === 'genus');
    let iEpithet = -1;
    if (iTaxon === -1 && iGenus !== -1) iEpithet = pick(h => ['species', 'specific epithet', 'epithet', 'species epithet'].includes(h));
    if (iTaxon === -1 && iEpithet === -1) iTaxon = pick(h => h.includes('species'));
    if (iTaxon === -1 && iEpithet === -1) iTaxon = pick(h => h.includes('name') && !/vernacular|common|english|author/.test(h));
    if (iTaxon === -1 && iEpithet === -1) {
      throw new Error('could not find a taxon/scientific name column. Headers seen: ' + headers.join(' | ') +
        '  (set ABH_COL_TAXON in .env to the exact header of the scientific-name column)');
    }

    let iVern = byName(process.env.ABH_COL_VERNACULAR);
    if (iVern === -1) iVern = pick(h => h.includes('vernacular'), h => h.includes('common'), h => h.includes('english'));

    let iCode = byName(process.env.ABH_COL_CODE);
    if (iCode === -1) iCode = pick(
      h => h.includes('abh'), h => h.includes('agassiz'),
      h => ['code', 'new code', 'checklist code', 'checklist number', 'number', 'species number'].includes(h),
      h => h.includes('code'), h => h.includes('bradley') || /\bbf\b/.test(h), h => h.includes('number'));

    const cell = (r, i) => (i === -1 ? '' : String(r[i] || '').trim());
    abhList = rows.slice(hi + 1).map(r => ({
      taxon: iTaxon !== -1 ? cell(r, iTaxon) : `${cell(r, iGenus)} ${cell(r, iEpithet)}`.trim(),
      vernacular: cell(r, iVern),
      code: cell(r, iCode)
    })).filter(r => r.taxon);

    const colName = i => (i === -1 ? '(none found)' : `"${headers[i]}"`);
    console.log(`ABH checklist loaded: ${abhList.length} taxa`);
    console.log(`ABH columns used -> taxon: ${iTaxon !== -1 ? colName(iTaxon) : `"${headers[iGenus]}" + "${headers[iEpithet]}"`}, vernacular: ${colName(iVern)}, code: ${colName(iCode)}`);
    console.log('ABH all columns:', headers.join(' | '));
    console.log('ABH first row:', JSON.stringify(abhList[0]));
    console.log(`ABH rows with a vernacular name: ${abhList.filter(r => r.vernacular).length}, with a code: ${abhList.filter(r => r.code).length}`);
    if (iVern === -1) console.warn('ABH: no vernacular-name column found - set ABH_COL_VERNACULAR in .env to its exact header.');
    if (iCode === -1) console.warn('ABH: no code column found - set ABH_COL_CODE in .env to its exact header.');
  } catch (err) {
    console.error('Could not load ABH checklist:', err.message);
    abhList = [];
  }
}
loadAbhList();

function searchAbh(q, limit) {
  const lq = q.toLowerCase();
  const scored = [];
  for (const r of abhList) {
    const t = r.taxon.toLowerCase(), v = r.vernacular.toLowerCase(), c = r.code.toLowerCase();
    let score = -1;
    let matchedSynonym = '';
    if (t === lq || v === lq || c === lq) score = 0;
    else if (t.startsWith(lq) || v.startsWith(lq) || (c && c.startsWith(lq))) score = 1;
    else if (t.includes(lq) || v.includes(lq)) score = 2;
    for (const synonym of r.synonyms || []) {
      const name = synonym.toLowerCase();
      const synonymScore = name === lq ? 0 : name.startsWith(lq) ? 1 : name.includes(lq) ? 2 : -1;
      if (synonymScore >= 0 && (score < 0 || synonymScore < score)) {
        score = synonymScore;
        matchedSynonym = synonym;
      }
    }
    if (score >= 0) scored.push({ score, r, matchedSynonym });
  }
  scored.sort((a, b) => a.score - b.score || a.r.taxon.localeCompare(b.r.taxon));
  return scored.slice(0, limit).map(s => ({ ...s.r, matchedSynonym: s.matchedSynonym }));
}

// ---- NBN Atlas (occurrence records, licence-checked) --------------------------
const nbnCache = new Map();               // query -> { time, data }
const NBN_CACHE_MS = 10 * 60 * 1000;

async function searchNbn(q, group) {
  const key = (group && group !== 'Moths' ? group + '|' : '') + q.toLowerCase();
  const hit = nbnCache.get(key);
  if (hit && Date.now() - hit.time < NBN_CACHE_MS) return hit.data;

  const params = new URLSearchParams({
    q,
    pageSize: '100',
    facet: 'false',
    fl: 'scientificName,vernacularName,license,dataProviderName,dataResourceName,order'
  });
  if (group === 'Plants') params.append('fq', 'kingdom:Plantae');
  else if (group !== 'Other wildlife') params.append('fq', 'order:Lepidoptera');

  async function callNbn(p) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      return await fetch(`${NBN_RECORDS_URL}?${p}`, {
        signal: ctrl.signal,
        headers: { 'Accept': 'application/json', 'User-Agent': 'MothMate/1.0 (biological recording site)' }
      });
    } finally {
      clearTimeout(timer);
    }
  }

  // First ask the NBN to leave out non-commercial and unlicensed records, so the page of results we get
  // back is not filled with records we would have to throw away. If the NBN rejects those filters we
  // retry without them. Either way the per-record licence check below is what we rely on.
  const filtered = new URLSearchParams(params);
  filtered.append('fq', '-license:*NC*');
  filtered.append('fq', 'license:[* TO *]');
  let r = await callNbn(filtered);
  if (!r.ok) r = await callNbn(params);
  if (!r.ok) throw new Error('NBN Atlas error: ' + r.status);
  const json = await r.json();

  const lq = q.toLowerCase();
  const byTaxon = new Map();
  let excludedForLicence = 0;
  const licencesSeen = new Set();
  for (const occ of (json.occurrences || [])) {
    const taxon = (occ.scientificName || '').trim();
    const vernacular = (occ.vernacularName || '').trim();
    if (!taxon || taxon.split(/\s+/).length < 2) continue;                      // species level only
    if (!taxon.toLowerCase().includes(lq) && !vernacular.toLowerCase().includes(lq)) continue;

    // ---- LICENCE CHECK (per record) ----
    licencesSeen.add(String(occ.license || '(none)'));
    if (!licenceAllowedCommercially(occ.license)) { excludedForLicence++; continue; }

    const provider = cleanProvider(occ.dataProviderName || occ.dataResourceName);
    if (!provider) continue;                    // cannot attribute -> cannot use
    if (!byTaxon.has(taxon)) {
      byTaxon.set(taxon, { taxon, vernacular, license: String(occ.license).trim(), dataProviderName: provider });
    } else if (vernacular && !byTaxon.get(taxon).vernacular) {
      byTaxon.get(taxon).vernacular = vernacular;
    }
  }
  const data = [...byTaxon.values()];
  if (excludedForLicence) console.log(`NBN "${q}": ${excludedForLicence} record(s) excluded by licence rules (licences seen: ${[...licencesSeen].join(', ')})`);

  if (nbnCache.size > 500) nbnCache.clear();
  nbnCache.set(key, { time: Date.now(), data });
  return data;
}

// GET /api/species-search?q=...   (path kept so the front end keeps working)
// -> [{ taxon, vernacular, code, taxonId, taxonListItemKey, matchedSynonym, license, dataProviderName, source }]
app.get('/api/species-search', requireAuth, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2 || q.length > 80) return res.json([]);

  const group = GROUPS.includes(req.query.group) ? req.query.group : 'Moths';
  const abh = group === 'Moths' ? searchAbh(q, 20) : [];   // the checklist only covers moths
  let nbn = [];
  try {
    nbn = await searchNbn(q, group);
  } catch (err) {
    console.error('NBN Atlas lookup failed (continuing with ABH only):', err.message);
  }
  const nbnByTaxon = new Map(nbn.map(n => [n.taxon.toLowerCase(), n]));

  const out = abh.map(a => {
    const n = nbnByTaxon.get(a.taxon.toLowerCase());
    return {
      taxon: a.taxon,
      vernacular: a.vernacular || (n && n.vernacular) || '',
      code: a.code,
      taxonId: a.taxonId || '',
      taxonListItemKey: a.taxonListItemKey || '',
      matchedSynonym: a.matchedSynonym || '',
      license: n ? n.license : '',
      dataProviderName: n ? n.dataProviderName : '',
      source: n ? attributionText(n.dataProviderName) : ''
    };
  });
  const have = new Set(out.flatMap(o => [o.taxon, ...(abh.find(a => a.taxon === o.taxon)?.synonyms || [])])
    .map(name => name.toLowerCase()));
  for (const n of nbn) {
    if (out.length >= 20) break;
    if (have.has(n.taxon.toLowerCase())) continue;
    out.push({
      taxon: n.taxon, vernacular: n.vernacular, code: '',
      license: n.license, dataProviderName: n.dataProviderName,
      source: attributionText(n.dataProviderName)
    });
  }
  res.json(out);
});

// Which checklist names go with a piece of text (Latin and English), so the All Records name boxes can match either.
// With exact=1 only a name that matches the WHOLE text counts ("shark" finds the Shark moth, not "Chamomile Shark"),
// * works as a wildcard, and a single word that is a genus returns every species in that genus.
// Without exact=1 any name containing the text matches.
const matchLimiter = rateLimit(1500, 15 * 60 * 1000);
// Wildcard match without a regular expression: the pieces between the * signs are found one after the other,
// so the work grows with the length of the name and can never blow up however many * the visitor types.
function wildMatch(parts, s) {
  if (parts.length === 1) return s === parts[0];
  const first = parts[0], last = parts[parts.length - 1];
  if (s.length < first.length + last.length || !s.startsWith(first) || !s.endsWith(last)) return false;
  const end = s.length - last.length;
  let pos = first.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const idx = s.indexOf(parts[i], pos);
    if (idx === -1 || idx + parts[i].length > end) return false;
    pos = idx + parts[i].length;
  }
  return true;
}
app.get('/api/taxa-match', requireAuth, matchLimiter, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (q.length < 2 || q.length > 80) return res.json([]);
  const exact = req.query.exact === '1';
  let test, genus = false;
  if (!exact) test = s => s.includes(q);
  else if (q.includes('*')) {
    const parts = q.split('*');
    test = s => wildMatch(parts, s);
  } else { test = s => s === q; genus = !q.includes(' '); }
  const out = [];
  for (const r of abhList) {
    const t = r.taxon.toLowerCase(), v = r.vernacular.toLowerCase();
    if (test(t) || (v && test(v)) || (genus && t.split(' ')[0] === q)) {
      out.push([r.taxon, r.vernacular]);
      if (out.length >= 5000) break;
    }
  }
  res.json(out);
});

// ============================================================================
// GRID REFERENCE HELPERS  -  Google Maps link -> latitude/longitude, and latitude/longitude -> vice county
// (the page turns the latitude/longitude into an OS National Grid reference)
// ============================================================================
const mapLimiter = rateLimit(60, 15 * 60 * 1000);

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms || 8000);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

// Pull a latitude/longitude out of a Google Maps URL (or page text). The pin (!3d..!4d..) beats the map centre (@lat,lng).
function coordsFromGoogleText(text) {
  const t = String(text || '');
  const pats = [
    /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/,
    /\/place\/(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/,
    /[?&](?:q|ll|query|destination|daddr|center)=(-?\d{1,2}\.\d+)(?:,|%2C)\+?(-?\d{1,3}\.\d+)/i,
    /@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)/
  ];
  for (const re of pats) {
    const m = t.match(re);
    if (m) {
      const lat = parseFloat(m[1]), lng = parseFloat(m[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng };
    }
  }
  return null;
}
const MAP_GOOGLE_DOMAINS = new Set([
  'google.com', 'google.co.uk', 'google.ca', 'google.com.au', 'google.co.nz',
  'google.co.in', 'google.co.jp', 'google.co.kr', 'google.com.br', 'google.com.mx',
  'google.com.sg', 'google.com.hk', 'google.co.za', 'google.de', 'google.fr',
  'google.es', 'google.it', 'google.nl', 'google.ie'
]);
const MAP_SHORT_HOSTS = new Set(['consent.google.com', 'maps.app.goo.gl', 'goo.gl', 'g.co']);
function isAllowedGoogleMapsUrl(url) {
  if (url.protocol !== 'https:' || (url.port && url.port !== '443')) return false;
  if (MAP_SHORT_HOSTS.has(url.hostname)) return true;
  return [...MAP_GOOGLE_DOMAINS].some(domain =>
    url.hostname === domain || url.hostname === `www.${domain}` || url.hostname === `maps.${domain}`);
}

app.get('/api/resolve-map', requireAuth, mapLimiter, async (req, res) => {
  const BAD = { error: "Couldn't find a location in that Google Maps link. Try dropping a pin and copying the link again." };
  try {
    let raw = String(req.query.url || '').trim().slice(0, 2000);
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
    let current = new URL(raw);
    for (let hop = 0; hop < 6; hop++) {
      if (!isAllowedGoogleMapsUrl(current)) return res.status(400).json({ error: 'That is not a Google Maps link.' });
      const direct = coordsFromGoogleText(current.href);
      if (direct) return res.json(direct);
      const cont = current.hostname === 'consent.google.com' ? current.searchParams.get('continue') : null;
      if (cont) { current = new URL(cont); continue; }
      const r = await fetchWithTimeout(current.href, {
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MothMate/1.0)', 'Accept-Language': 'en-GB,en;q=0.8' }
      }, 8000);
      const loc = r.headers.get('location');
      if (r.status >= 300 && r.status < 400 && loc) { current = new URL(loc, current); continue; }
      const body = (await r.text()).slice(0, 500000);
      const found = coordsFromGoogleText(body);
      return found ? res.json(found) : res.status(404).json(BAD);
    }
    res.status(404).json(BAD);
  } catch (err) {
    console.error('resolve-map failed:', err.message);
    res.status(502).json({ error: "Couldn't read that Google Maps link. Please try again." });
  }
});

// ---- vice county from a point (NBN Atlas spatial layer) --------------------------
// Watsonian vice counties (Great Britain). The NBN layer returns a name; this table gives the number.
const VICE_COUNTIES = {
  1: 'West Cornwall (with Scilly)', 2: 'East Cornwall', 3: 'South Devon', 4: 'North Devon', 5: 'South Somerset',
  6: 'North Somerset', 7: 'North Wiltshire', 8: 'South Wiltshire', 9: 'Dorset', 10: 'Isle of Wight',
  11: 'South Hampshire', 12: 'North Hampshire', 13: 'West Sussex', 14: 'East Sussex', 15: 'East Kent',
  16: 'West Kent', 17: 'Surrey', 18: 'South Essex', 19: 'North Essex', 20: 'Hertfordshire', 21: 'Middlesex',
  22: 'Berkshire', 23: 'Oxfordshire', 24: 'Buckinghamshire', 25: 'East Suffolk', 26: 'West Suffolk',
  27: 'East Norfolk', 28: 'West Norfolk', 29: 'Cambridgeshire', 30: 'Bedfordshire', 31: 'Huntingdonshire',
  32: 'Northamptonshire', 33: 'East Gloucestershire', 34: 'West Gloucestershire', 35: 'Monmouthshire',
  36: 'Herefordshire', 37: 'Worcestershire', 38: 'Warwickshire', 39: 'Staffordshire', 40: 'Shropshire',
  41: 'Glamorgan', 42: 'Breconshire', 43: 'Radnorshire', 44: 'Carmarthenshire', 45: 'Pembrokeshire',
  46: 'Cardiganshire', 47: 'Montgomeryshire', 48: 'Merionethshire', 49: 'Caernarvonshire', 50: 'Denbighshire',
  51: 'Flintshire', 52: 'Anglesey', 53: 'South Lincolnshire', 54: 'North Lincolnshire', 55: 'Leicestershire',
  56: 'Nottinghamshire', 57: 'Derbyshire', 58: 'Cheshire', 59: 'South Lancashire', 60: 'West Lancashire',
  61: 'South-east Yorkshire', 62: 'North-east Yorkshire', 63: 'South-west Yorkshire', 64: 'Mid-west Yorkshire',
  65: 'North-west Yorkshire', 66: 'Durham', 67: 'South Northumberland', 68: 'North Northumberland',
  69: 'Westmorland', 70: 'Cumberland', 71: 'Isle of Man', 72: 'Dumfriesshire', 73: 'Kirkcudbrightshire',
  74: 'Wigtownshire', 75: 'Ayrshire', 76: 'Renfrewshire', 77: 'Lanarkshire', 78: 'Peeblesshire',
  79: 'Selkirkshire', 80: 'Roxburghshire', 81: 'Berwickshire', 82: 'East Lothian', 83: 'Midlothian',
  84: 'West Lothian', 85: 'Fife', 86: 'Stirlingshire', 87: 'West Perthshire', 88: 'Mid Perthshire',
  89: 'East Perthshire', 90: 'Angus', 91: 'Kincardineshire', 92: 'South Aberdeenshire', 93: 'North Aberdeenshire',
  94: 'Banffshire', 95: 'Moray', 96: 'East Inverness-shire', 97: 'West Inverness-shire', 98: 'Argyll Main',
  99: 'Dunbartonshire', 100: 'Clyde Isles', 101: 'Kintyre', 102: 'South Ebudes', 103: 'Mid Ebudes',
  104: 'North Ebudes', 105: 'West Ross', 106: 'East Ross', 107: 'East Sutherland', 108: 'West Sutherland',
  109: 'Caithness', 110: 'Outer Hebrides', 111: 'Orkney', 112: 'Shetland'
};
// "Suffolk, East", "East Suffolk" and "Cornwall, West (with Scilly)" all reduce to the same key.
const vcKey = n => String(n || '').toLowerCase().replace(/\(.*?\)/g, ' ').replace(/\bwith\b.*$/, ' ')
  .replace(/[^a-z]+/g, ' ').trim().split(' ').filter(Boolean).sort().join(' ');
const VC_BY_KEY = new Map(Object.entries(VICE_COUNTIES).map(([num, name]) => [vcKey(name), { number: +num, name }]));
['fifeshire', 'kinross'].forEach(k => VC_BY_KEY.set(k, { number: 85, name: VICE_COUNTIES[85] }));
VC_BY_KEY.set('salop', { number: 40, name: VICE_COUNTIES[40] });
VC_BY_KEY.set('rutland', { number: 55, name: VICE_COUNTIES[55] });
VC_BY_KEY.set('zetland', { number: 112, name: VICE_COUNTIES[112] });
VC_BY_KEY.set('elgin', { number: 95, name: VICE_COUNTIES[95] });
VC_BY_KEY.set('forfar', { number: 90, name: VICE_COUNTIES[90] });

const vcCache = new Map();
// Layer ids are tried side by side because NBN has renumbered layers before; whichever answers with a
// vice-county name we recognise wins.
const VC_LAYERS = ['cl254', 'cl14'];
async function lookupViceCounty(lat, lng) {
  const key = lat.toFixed(3) + ',' + lng.toFixed(3);
  const hit = vcCache.get(key);
  if (hit) return hit;
  const tries = await Promise.allSettled(VC_LAYERS.map(async id => {
    const r = await fetchWithTimeout(`https://layers.nbnatlas.org/ws/intersect/${id}/${lat}/${lng}`,
      { headers: { 'Accept': 'application/json', 'User-Agent': 'MothMate/1.0 (biological recording site)' } }, 8000);
    if (!r.ok) throw new Error(id + ' HTTP ' + r.status);
    return r.json();
  }));
  const items = [];
  tries.forEach(t => { if (t.status === 'fulfilled') items.push(...(Array.isArray(t.value) ? t.value : (t.value && t.value.values) || [])); });
  let best = null, nameOnly = null;
  for (const it of items) {
    const name = it && (it.value || it.name);
    if (!name) continue;
    const m = VC_BY_KEY.get(vcKey(name));
    const isVice = /vice/i.test(String(it.layername || it.layerName || ''));
    if (m && isVice) { best = m; break; }
    if (m && !best) best = m;
    if (isVice && !nameOnly) nameOnly = { number: null, name: String(name) };
  }
  const out = best || nameOnly;
  if (!out) {
    console.warn('Vice county lookup found nothing for', key, '- NBN answers:', tries.map(t => t.status === 'fulfilled' ? JSON.stringify(t.value).slice(0, 200) : t.reason.message).join(' | '));
    return null;
  }
  if (vcCache.size > 2000) vcCache.clear();
  vcCache.set(key, out);
  return out;
}
app.get('/api/vice-county', requireAuth, mapLimiter, async (req, res) => {
  const lat = parseFloat(req.query.lat), lng = parseFloat(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 49 || lat > 62 || lng < -9 || lng > 2.5) {
    return res.status(400).json({ error: 'That location is outside Great Britain.' });
  }
  try {
    const vc = await lookupViceCounty(Number(lat.toFixed(5)), Number(lng.toFixed(5)));
    if (!vc) return res.status(404).json({ error: "Couldn't work out the vice county for that location. Type it in by hand." });
    res.json(vc);
  } catch (err) {
    console.error('Vice county lookup failed:', err.message);
    res.status(502).json({ error: "Couldn't reach the NBN Atlas to look up the vice county. Type it in by hand." });
  }
});

// ---- source credit for one taxon (NBN Atlas, licence-checked) -------------------
// Finds a record of exactly this taxon whose licence allows commercial use and returns its data provider.
const sourceCache = new Map();
async function nbnFetchJson(params) {
  const r = await fetchWithTimeout(`${NBN_RECORDS_URL}?${params}`, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'MothMate/1.0 (biological recording site)' }
  }, 10000);
  if (!r.ok) throw new Error('NBN Atlas error: ' + r.status);
  return r.json();
}
async function findNbnSource(taxon) {
  const key = taxon.toLowerCase();
  const hit = sourceCache.get(key);
  if (hit && Date.now() - hit.time < (hit.data.dataProviderName ? 24 * 3600 * 1000 : 10 * 60 * 1000)) return hit.data;
  const name = taxon.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
  const make = (extra) => {
    const p = new URLSearchParams({ q: `taxon_name:"${name}"`, pageSize: '100', facet: 'false', fl: 'scientificName,license,dataProviderName,dataResourceName' });
    p.append('fq', '-occurrence_status:"absent"');
    extra.forEach(f => p.append('fq', f));
    return p;
  };
  let json;
  try { json = await nbnFetchJson(make(['-license:*NC*', 'license:[* TO *]'])); }
  catch (e) { json = await nbnFetchJson(make([])); }
  let out = { dataProviderName: '', license: '', source: '' };
  let seen = 0;
  for (const occ of (json.occurrences || [])) {
    seen++;
    if (!licenceAllowedCommercially(occ.license)) continue;
    const provider = cleanProvider(occ.dataProviderName || occ.dataResourceName);
    if (!provider) continue;
    out = { dataProviderName: provider, license: String(occ.license).trim(), source: attributionText(provider) };
    break;
  }
  if (!out.source) console.log(`No usable NBN source for "${name}" (${seen} record(s) checked, none with a commercial-use licence and a named provider)`);
  if (sourceCache.size > 1000) sourceCache.clear();
  sourceCache.set(key, { time: Date.now(), data: out });
  return out;
}
app.get('/api/taxon-source', requireAuth, mapLimiter, async (req, res) => {
  const taxon = String(req.query.taxon || '').trim();
  if (taxon.length < 3 || taxon.length > 120) return res.json({ source: '' });
  try {
    res.json(await findNbnSource(taxon));
  } catch (err) {
    console.error('NBN source lookup failed:', err.message);
    res.json({ source: '' });
  }
});

// ---- Bradley & Fletcher number for the county moth sites (Suffolk Moths, Norfolk Moths) -------------
// Those sites (the Lepidoptera UK network) address each species as /?bf=<number>, where the number is the
// B&F checklist number x 10 (Large Yellow Underwing, B&F 2107 -> ?bf=21070). UKMoths shows the B&F number on
// each species page, so we read it from there. Only a scientific name is sent out, never personal data.
const bfCache = new Map();   // taxon -> { time, bf }
app.get('/api/bf-number', requireAuth, mapLimiter, async (req, res) => {
  const taxon = String(req.query.taxon || '').trim();
  if (!/^[A-Za-z-]{2,40} [a-z-]{2,40}$/.test(taxon)) return res.status(404).json({ error: 'Not a species name.' });
  const key = taxon.toLowerCase();
  const hit = bfCache.get(key);
  if (hit && Date.now() - hit.time < 24 * 60 * 60 * 1000) return hit.bf ? res.json({ bf: hit.bf }) : res.status(404).json({ error: 'No number found.' });
  try {
    const r = await fetchWithTimeout(`https://www.ukmoths.org.uk/species/${key.replace(/ /g, '-')}/`,
      { headers: { 'Accept': 'text/html', 'User-Agent': 'MothMate/1.0 (biological recording site)' } }, 8000);
    let bf = null;
    if (r.ok) {
      const m = (await r.text()).match(/\bBF\s?(\d{1,4})\b(?![a-z\d])/);
      if (m) bf = String(parseInt(m[1], 10) * 10);
    }
    if (bfCache.size > 2000) bfCache.clear();
    bfCache.set(key, { time: Date.now(), bf });
    if (!bf) return res.status(404).json({ error: 'No number found.' });
    res.json({ bf });
  } catch (err) {
    console.error('bf-number lookup failed:', err.message);
    res.status(502).json({ error: 'Lookup failed.' });
  }
});

// Anything not matched above: JSON for the API, the custom 404 page for everything else
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

// Last stop for anything unexpected: a short message, never a stack trace.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const tooBig = err && (err.status === 413 || err.type === 'entity.too.large');
  const badJson = err && (err.type === 'entity.parse.failed' || err.status === 400);
  if (!tooBig && !badJson) console.error('Unhandled error:', err);
  res.status(tooBig ? 413 : badJson ? 400 : 500).json({ error: tooBig ? 'That upload is too large.' : badJson ? 'That request could not be read.' : 'Something went wrong.' });
});

const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const RETENTION_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;
let retentionSweepRunning = false;
async function runRetentionSweep() {
  if (retentionSweepRunning) return;
  retentionSweepRunning = true;
  try {
    const { error: purgeErr } = await dataDb.rpc('purge_expired_private_data');
    if (purgeErr) throw purgeErr;

    const cutoff = new Date(Date.now() - RETENTION_PERIOD_MS).toISOString();
    const { data: expired, error: profilesErr } = await dataDb.from('profiles')
      .select('id')
      .not('deletion_requested_at', 'is', null)
      .lte('deletion_requested_at', cutoff)
      .order('deletion_requested_at', { ascending: true })
      .limit(100);
    if (profilesErr) throw profilesErr;

    for (const profile of expired || []) {
      const { error } = await dataDb.auth.admin.deleteUser(profile.id);
      if (error) console.error('Expired account deletion failed:', profile.id, error.message);
    }
  } catch (err) {
    console.error('Retention sweep failed:', err);
  } finally {
    retentionSweepRunning = false;
  }
}
function startRetentionSweep() {
  if (!/^(1|true)$/i.test(process.env.ENABLE_DATA_RETENTION || '')) return;
  void runRetentionSweep();
  const timer = setInterval(() => { void runRetentionSweep(); }, RETENTION_INTERVAL_MS);
  timer.unref();
}

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`MothMate running on http://localhost:${PORT}`);
  startRetentionSweep();
});
server.keepAliveTimeout = 65 * 1000;
server.headersTimeout = 70 * 1000;