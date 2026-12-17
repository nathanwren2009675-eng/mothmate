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

// ---- request timing and failure logging -------------------------------------------
// One compact line per slow or failed request. No query strings, bodies, tokens or
// coordinates: only method, path, status, duration and the account id (never the name).
const SLOW_REQUEST_MS = Number(process.env.SLOW_REQUEST_MS) || 1500;
app.use((req, res, next) => {
  const started = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const slow = ms >= SLOW_REQUEST_MS && req.path !== '/healthz';
    const failed = res.statusCode >= 500;
    if (!slow && !failed) return;
    const line = `${failed ? 'FAILED' : 'SLOW'} ${req.method} ${req.path} ${res.statusCode} ${ms.toFixed(0)}ms` +
      (req.user ? ` user=${req.user.id}` : '');
    if (failed) console.error(line); else console.warn(line);
  });
  next();
});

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
  // Freecode cloud preview embeds the app in an iframe served from a host we do not control
  // (the workspace panel). Guessing that origin is what produced a blank white pane: the
  // panel's document arrived, was refused for display, and so fetched none of the CSS or JS.
  // The preview host itself is session-gated to the project owner, so framing there is limited
  // to "this is the owner's own preview": we simply do not send a frame restriction. Everywhere
  // else, including production, framing stays denied.
  const host = String(req.headers.host || '');
  const isPreviewHost = /\.freecode\.build(?::\d+)?$/.test(host) || process.env.FREECODE_PREVIEW_HOST === host;
  if (!isPreviewHost) res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', "camera=(), microphone=(), geolocation=(self), payment=(), usb=()");
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  // App scripts are self-hosted. Inline scripts (including injected <script> tags and onclick handlers) remain blocked.
  const csp = [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "worker-src 'self'", "manifest-src 'self'",
    "img-src 'self' data: blob: https://tiles.openfreemap.org", "font-src 'self'", "connect-src 'self' https://api.inaturalist.org https://tiles.openfreemap.org", "object-src 'none'",
    "base-uri 'self'", "form-action 'self'"
  ];
  if (!isPreviewHost) csp.push("frame-ancestors 'none'");   // production: no framing at all
  res.setHeader('Content-Security-Policy', csp.concat(IS_PROD ? ['upgrade-insecure-requests'] : []).join('; '));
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
const fs = require('fs');
const siteBase = () => (process.env.SITE_URL || '').replace(/\/+$/, '');
let indexHtml = null;
app.get(['/', '/index.html'], (req, res, next) => {
  try {
    if (indexHtml === null || !IS_PROD) {
      let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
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
        let html = fs.readFileSync(path.join(__dirname, 'public', name + '.html'), 'utf8');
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
      if (/\[[A-Z]/.test(fs.readFileSync(path.join(__dirname, 'public', name + '.html'), 'utf8'))) {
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
const resendPerEmail = makeCounter(3, 60 * 60 * 1000);   // at most 3 confirmation emails an hour to any one address
const resetMailLimiter = makeCounter(20, 60 * 60 * 1000); // admin-triggered reset emails, across all accounts
const refreshLimiter = rateLimit(120, 15 * 60 * 1000);

// A session ends after this much inactivity. The check runs on every authenticated request
// and on refresh, so an open browser cannot stay signed in forever; the client also signs
// itself out after the same period.
const SESSION_IDLE_MS = 30 * 60 * 1000;
const LAST_SEEN_WRITE_MS = 60 * 1000;          // at most one write a minute per account
// How close a record's location must be to a saved site before the page offers that site.
// 100 m by default; set NEARBY_SITE_RADIUS_M to change it (5 m to 5 km).
const NEARBY_SITE_RADIUS_M = (() => {
  const n = Number(process.env.NEARBY_SITE_RADIUS_M);
  return Number.isFinite(n) && n >= 5 && n <= 5000 ? Math.round(n) : 100;
})();
const IDLE_MESSAGE = 'You were signed out after 30 minutes of inactivity. Please sign in again.';
// While an admin-set temporary password is still in use, only these routes answer. Everything
// else waits until the owner has chosen a password of their own.
const PASSWORD_CHANGE_PATHS = new Set([
  '/api/auth/me', '/api/auth/change-password', '/api/auth/signout', '/api/auth/signout-everywhere',
  '/api/auth/delete-account', '/api/auth/cancel-account-deletion'
]);

// ---- authentication -----------------------------------------------------------
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
// Passwords that turn up again and again in breach lists. A short built-in list on purpose: no
// extra dependency and no network call, but it catches the ones people actually pick.
const COMMON_PASSWORDS = new Set(('password password1 password12 password123 passw0rd p@ssw0rd passw0rd1 ' +
  'letmein welcome welcome1 welcome123 monkey dragon football baseball iloveyou sunshine princess ' +
  'admin administrator login qwerty qwerty123 qwertyuiop abc123 abc12345 abcd1234 12345678 123456789 ' +
  '1234567890 11111111 00000000 1q2w3e4r 1qaz2wsx q1w2e3r4 zaq12wsx asdfghjk asdfghjkl zxcvbnm ' +
  'superman batman trustno1 master shadow michael jennifer jordan hunter buster soccer harley ranger ' +
  'mothmate mothmate1 moth123 mothman luna123').split(' '));
function passwordProblem(password, context = {}) {
  if (typeof password !== 'string' || !password) return 'Password is required.';
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (password.length > 200) return 'Password is too long.';
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(password)) {
    return 'That password is too easy to guess. Please choose another.';
  }
  // A password made from your own email address or username is the first thing anyone tries.
  const email = typeof context.email === 'string' ? context.email.trim().toLowerCase() : '';
  const local = email.includes('@') ? email.split('@')[0] : '';
  const username = typeof context.username === 'string' ? context.username.trim().toLowerCase() : '';
  if ((local.length >= 3 && lower.includes(local)) || (username.length >= 3 && lower.includes(username))) {
    return 'Do not use your email address or username as part of your password.';
  }
  return null;
}
function validCredentials(email, password, username) {
  if (typeof email !== 'string' || typeof password !== 'string') return 'Email and password are required.';
  if (!EMAIL_RE.test(email.trim()) || email.length > 320) return 'Please enter a valid email address.';
  return passwordProblem(password, { email, username });
}
const USERNAME_RE = /^[A-Za-z0-9_.-]{3,20}$/;
const SITE_URL = process.env.SITE_URL || '';   // where the email-confirmation link should send people

const PROFILE_COLS = 'id, username, role, deletion_requested_at, suspended_at, last_seen_at';
async function getAccountProfile(userId) {
  const { data, error } = await dataDb.from('profiles')
    .select(PROFILE_COLS)
    .eq('id', userId)
    .maybeSingle();
  if (error) throw error;
  return data;
}
function idleTooLong(profile) {
  if (!profile || !profile.last_seen_at) return false;
  const seen = Date.parse(profile.last_seen_at);
  return Number.isFinite(seen) && Date.now() - seen > SESSION_IDLE_MS;
}
// Records activity so the idle limit above has something to measure. Fire and forget, and at
// most once a minute, so it does not slow down ordinary requests.
function touchLastSeen(profile) {
  if (!profile) return;
  if (profile.last_seen_at && Date.now() - Date.parse(profile.last_seen_at) < LAST_SEEN_WRITE_MS) return;
  profile.last_seen_at = new Date().toISOString();
  dataDb.from('profiles').update({ last_seen_at: profile.last_seen_at }).eq('id', profile.id)
    .then(({ error }) => { if (error) console.error('Could not record last-seen time:', error.message); });
}
// Signing in counts as activity. Without this, an account left alone for longer than the idle
// limit could never get back in: its first request after signing in would be refused as idle,
// and the page would sign straight out again.
async function markSignedIn(profile) {
  if (!profile) return;
  profile.last_seen_at = new Date().toISOString();
  const { error } = await dataDb.from('profiles').update({ last_seen_at: profile.last_seen_at }).eq('id', profile.id);
  if (error) console.error('Could not record sign-in time:', error.message);
}
function publicUser(u, profile) {
  return {
    id: u.id,
    email: u.email,
    username: profile ? profile.username : '',
    role: profile ? profile.role : 'user',
    deletion_requested_at: profile ? profile.deletion_requested_at : null,
    must_change_password: Boolean(u && u.app_metadata && u.app_metadata.must_change_password)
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
// ---- multi-factor authentication (authenticator app / TOTP) -------------------
// Every GoTrue MFA call happens here, so the browser never holds a
// half-authenticated session. A pending sign-in lives in memory for 10 minutes.
const AUTH_BASE = supabaseUrl.replace(/\/+$/, '') + '/auth/v1';
const MFA_PENDING_TTL_MS = 10 * 60 * 1000;
const ADMIN_RECONFIRM_TTL_MS = 5 * 60 * 1000;
const pendingMfa = new Map();   // id -> { userId, accessToken, mode, factorId, attempts, expiresAt }

function prunePendingMfa() {
  const now = Date.now();
  for (const [id, pending] of pendingMfa) {
    if (now >= pending.expiresAt) pendingMfa.delete(id);
  }
}
function gotrue(path, { method = 'GET', token, body } = {}) {
  const headers = { apikey: anonKey, 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  return fetchWithTimeout(AUTH_BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  }, 10000).then(async res => {
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    return { ok: res.ok, status: res.status, data };
  });
}
async function listTotpFactors(userId) {
  const { data, error } = await dataDb.auth.admin.mfa.listFactors({ userId });
  if (error) throw error;
  const all = Array.isArray(data) ? data : (data && data.factors) || [];
  return all.filter(f => f.factor_type === 'totp');
}
async function verifiedTotpFactor(userId) {
  return (await listTotpFactors(userId)).find(f => f.status === 'verified') || null;
}
function newPendingMfa(entry) {
  prunePendingMfa();
  while (pendingMfa.size >= 500) pendingMfa.delete(pendingMfa.keys().next().value);
  const id = crypto.randomUUID();
  pendingMfa.set(id, { ...entry, attempts: 0, expiresAt: Date.now() + MFA_PENDING_TTL_MS });
  return id;
}
function readPendingMfa(id) {
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  prunePendingMfa();
  const pending = pendingMfa.get(id);
  if (!pending || pending.attempts >= 5) {
    if (pending) pendingMfa.delete(id);
    return null;
  }
  return pending;
}
// Check one authenticator code against a factor. Returns a full session on success.
async function checkTotpCode(token, factorId, code) {
  const challenge = await gotrue(`/factors/${encodeURIComponent(factorId)}/challenge`, {
    method: 'POST', token, body: {}
  });
  if (!challenge.ok || !challenge.data || !challenge.data.id) {
    return { error: 'Could not start the authenticator check. Please try again.' };
  }
  const verified = await gotrue(`/factors/${encodeURIComponent(factorId)}/verify`, {
    method: 'POST', token, body: { challenge_id: challenge.data.id, code }
  });
  if (!verified.ok || !verified.data || !verified.data.access_token) {
    return { error: 'That code is not correct. Please try again.' };
  }
  return { session: verified.data };
}
// Supabase hands back the authenticator QR as a whole SVG document made of thousands of
// tiny <rect> squares. Browsers will not load that as an <img src>, and it is huge, so
// merge each row's squares into one run and return a small self-contained data URI.
function qrDataUri(svg) {
  const source = String(svg || '');
  if (!source) return '';
  if (/^data:/i.test(source)) return source;
  const asDataUri = text => 'data:image/svg+xml;base64,' + Buffer.from(text, 'utf8').toString('base64');

  const rects = [];
  const re = /<rect\b([^>]*)>/g;
  let match;
  while ((match = re.exec(source)) && rects.length < 50000) {
    const attrs = match[1];
    const attr = name => {
      const found = attrs.match(new RegExp('\\b' + name + '="([^"]*)"'));
      return found ? found[1] : '';
    };
    // Supabase draws every module, black ones and white ones. The white ones are the
    // background, so they are skipped and the SVG gets one white backdrop instead.
    const style = attr('style').match(/fill:\s*([^;]+)/i);
    const colour = (style ? style[1] : attr('fill')).trim().toLowerCase();
    if (!colour || /^(white|transparent|none|#fff|#ffffff)$/.test(colour)) continue;
    rects.push({ x: Number(attr('x')), y: Number(attr('y')), w: Number(attr('width')), h: Number(attr('height')) });
  }
  if (!rects.length) return asDataUri(source);

  const num = n => String(Number(n.toFixed(3)));
  const rows = new Map();
  for (const r of rects) {
    if (!rows.has(r.y)) rows.set(r.y, []);
    rows.get(r.y).push(r);
  }
  const parts = [];
  for (const y of [...rows.keys()].sort((a, b) => a - b)) {
    const row = rows.get(y).sort((a, b) => a.x - b.x);
    let run = null;
    for (const r of row) {
      if (run && Math.abs(run.x + run.w - r.x) < 0.001 && Math.abs(run.h - r.h) < 0.001) {
        run.w += r.w;
      } else {
        if (run) parts.push(`M${num(run.x)} ${num(run.y)}h${num(run.w)}v${num(run.h)}h-${num(run.w)}z`);
        run = { x: r.x, y: r.y, w: r.w, h: r.h };
      }
    }
    if (run) parts.push(`M${num(run.x)} ${num(run.y)}h${num(run.w)}v${num(run.h)}h-${num(run.w)}z`);
  }

  const dims = source.match(/\bwidth="([\d.]+)"\s+height="([\d.]+)"/);
  const width = dims ? Number(dims[1]) : 0;
  const height = dims ? Number(dims[2]) : 0;
  const box = width && height ? ` width="${num(width)}" height="${num(height)}" viewBox="0 0 ${num(width)} ${num(height)}"` : '';
  const background = width && height ? `<rect width="${num(width)}" height="${num(height)}" fill="#fff"/>` : '';
  const out = `<svg xmlns="http://www.w3.org/2000/svg"${box} shape-rendering="crispEdges">`
    + `${background}<path d="${parts.join('')}" fill="#000"/></svg>`;
  return asDataUri(out);
}
function sessionFromMfa(v) {
  return {
    access_token: v.access_token,
    refresh_token: v.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + (Number(v.expires_in) || 3600),
    user: v.user
  };
}
function claimSessionId(accessToken) {
  try {
    const claims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8'));
    return typeof claims.session_id === 'string' ? claims.session_id : null;
  } catch (e) { return null; }
}
async function markAdminReconfirmation(sessionId, userId) {
  if (!sessionId) return null;
  const expires = new Date(Date.now() + ADMIN_RECONFIRM_TTL_MS).toISOString();
  const { error } = await dataDb.from('admin_action_confirmations').upsert({
    session_id: sessionId,
    user_id: userId,
    confirmed_at: new Date().toISOString(),
    expires_at: expires
  }, { onConflict: 'session_id' });
  if (error) throw error;
  return expires;
}

// Whether people can sign themselves up, so the sign-in page does not offer a button that
// always fails. Supabase reports this in its public auth settings; unknown means "show it".
const authSettingsCache = { time: 0, body: null };
const AUTH_SETTINGS_TTL_MS = 5 * 60 * 1000;
async function getAuthSettings() {
  if (authSettingsCache.body && Date.now() - authSettingsCache.time < AUTH_SETTINGS_TTL_MS) return authSettingsCache.body;
  const fallback = { signupsEnabled: true, mailerAutoconfirm: false, known: false };
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    let data;
    try {
      const r = await fetch(`${supabaseUrl}/auth/v1/settings`, { headers: { apikey: anonKey, Accept: 'application/json' }, signal: ctrl.signal });
      if (!r.ok) return fallback;
      data = await r.json();
    } finally { clearTimeout(timer); }
    const body = {
      signupsEnabled: !data.disable_signup,
      mailerAutoconfirm: Boolean(data.mailer_autoconfirm),
      known: true
    };
    authSettingsCache.time = Date.now(); authSettingsCache.body = body;
    return body;
  } catch (err) {
    console.error('Could not read auth settings:', err.message);
    return fallback;
  }
}
app.get('/api/auth/settings', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await getAuthSettings());
});

// Create an account (email + username + password)
app.post('/api/auth/signup', authLimiter, async (req, res) => {
  try {
    const { email, password, username } = req.body || {};
    const problem = validCredentials(email, password, username);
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
      const message = (error && error.message) || '';
      if (error) console.error('Signup error:', message);
      if (/signups? not allowed/i.test(message)) {
        return res.status(403).json({ error: 'New accounts are created by an admin at the moment. Please ask the site owner for an account.' });
      }
      if (/rate limit|too many/i.test(message) || (error && error.code === 'over_email_send_rate_limit')) {
        return res.status(429).json({ error: 'Too many confirmation emails have been sent in the last few minutes. Please wait a while and try again. If you already signed up, use "Resend confirmation email" on the sign-in page.' });
      }
      if (alreadyRegistered || /already|registered|exists/i.test(message)) {
        return res.status(409).json({ error: 'An account with that email already exists. Please sign in, or use "Forgot your password?" if you cannot get in.' });
      }
      return res.status(400).json({ error: 'Could not create the account. Please check the details and try again.' });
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

// Send a fresh confirmation link to someone who signed up but has not confirmed yet.
// The answer is the same whether or not the address has an account, so it cannot be used
// to find out who is registered. Only a rate-limited mail service gets a different reply.
app.post('/api/auth/resend-confirmation', authLimiter, async (req, res) => {
  try {
    const email = String((req.body || {}).email || '').trim();
    if (!EMAIL_RE.test(email) || email.length > 320) return res.status(400).json({ error: 'Please enter a valid email address.' });
    if (!resendPerEmail(email.toLowerCase())) {
      return res.status(429).json({ error: 'Too many confirmation emails have been requested for that address. Please wait a few minutes and try again.' });
    }
    const options = SITE_URL ? { emailRedirectTo: SITE_URL } : {};
    const { error } = await authDb.auth.resend({ type: 'signup', email, options });
    if (error) {
      console.error('Resend confirmation failed:', error.message);
      if (/rate limit|too many/i.test(error.message || '') || error.code === 'over_email_send_rate_limit') {
        return res.status(429).json({ error: 'The email service is limiting how often messages can be sent. Please wait a while and try again.' });
      }
    }
  } catch (err) { console.error('Resend confirmation error:', err.message); }
  res.json({ success: true });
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
    if (profile.suspended_at) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    const factor = await verifiedTotpFactor(data.user.id);
    if (factor) {
      const challengeId = newPendingMfa({
        userId: data.user.id,
        accessToken: data.session.access_token,
        mode: 'login',
        factorId: factor.id
      });
      return res.json({ needsMfa: true, challengeId });
    }
    if (profile.role === 'admin') {
      // Admin accounts must use an authenticator app. No admin route works until one is verified
      // (requireAdmin checks the aal2 assurance level), so sign-in continues to the setup screen.
      const challengeId = newPendingMfa({
        userId: data.user.id,
        accessToken: data.session.access_token,
        mode: 'enrol'
      });
      return res.json({ needsMfaEnrolment: true, challengeId });
    }
    await markSignedIn(profile);
    res.json(await sessionPayload(data.session, profile));
  } catch (err) {
    console.error('Signin error:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Setup during sign-in (before any token reaches the browser): returns the QR code.
app.post('/api/auth/mfa/enrol-start', authLimiter, async (req, res) => {
  try {
    const pending = readPendingMfa((req.body || {}).challengeId);
    if (!pending || pending.mode !== 'enrol') {
      return res.status(400).json({ error: 'That sign-in expired. Please sign in again.' });
    }
    pending.attempts = 0;
    for (const f of await listTotpFactors(pending.userId)) {
      if (f.status !== 'verified') await dataDb.auth.admin.mfa.deleteFactor({ userId: pending.userId, id: f.id });
    }
    const created = await gotrue('/factors', {
      method: 'POST', token: pending.accessToken,
      body: { factor_type: 'totp', friendly_name: 'MothMate' }
    });
    if (!created.ok || !created.data || !created.data.id) {
      return res.status(400).json({ error: 'Could not start authenticator setup. Please try again.' });
    }
    pending.factorId = created.data.id;
    const totp = created.data.totp || {};
    res.json({ qr: qrDataUri(totp.qr_code), secret: totp.secret || '' });
  } catch (err) {
    console.error('MFA enrol-start failed:', err);
    res.status(500).json({ error: 'Could not start authenticator setup.' });
  }
});

app.post('/api/auth/mfa/enrol-finish', authLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const pending = readPendingMfa(body.challengeId);
    if (!pending || pending.mode !== 'enrol' || !pending.factorId) {
      return res.status(400).json({ error: 'That setup expired. Please sign in again.' });
    }
    if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code)) {
      return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
    }
    const result = await checkTotpCode(pending.accessToken, pending.factorId, body.code);
    if (result.error) return res.status(400).json({ error: result.error });
    const profile = await getAccountProfile(pending.userId);
    if (!profile) return res.status(403).json({ error: 'Account setup is incomplete.' });
    if (profile.role !== 'admin') {
      return res.status(403).json({ error: 'Only admin accounts set this up during sign-in.' });
    }
    pendingMfa.delete(body.challengeId);
    await markSignedIn(profile);
    res.json(await sessionPayload(sessionFromMfa(result.session), profile));
  } catch (err) {
    console.error('MFA enrol-finish failed:', err);
    res.status(500).json({ error: 'Could not confirm the authenticator.' });
  }
});

// Current MFA state for the signed-in user.
app.get('/api/auth/mfa', requireAuth, async (req, res) => {
  try {
    const factors = await listTotpFactors(req.user.id);
    res.json({
      enrolled: factors.some(f => f.status === 'verified'),
      aal: req.authAal || 'aal1',
      factors: factors.filter(f => f.status === 'verified')
        .map(f => ({ id: f.id, friendly_name: f.friendly_name || '', created_at: f.created_at }))
    });
  } catch (err) {
    console.error('MFA status failed:', err);
    res.status(500).json({ error: 'Could not read your sign-in settings.' });
  }
});

// Setup step 1: create a factor and return the one-time QR code and secret.
app.post('/api/auth/mfa/enrol', authLimiter, requireAuth, async (req, res) => {
  try {
    const existing = await verifiedTotpFactor(req.user.id);
    if (existing) return res.status(409).json({ error: 'An authenticator app is already set up on this account.' });
    // Clear abandoned setup attempts so the factor name stays unique.
    for (const f of await listTotpFactors(req.user.id)) {
      if (f.status !== 'verified') {
        const { error } = await dataDb.auth.admin.mfa.deleteFactor({ userId: req.user.id, id: f.id });
        if (error) console.error('Stale factor cleanup failed:', error.message);
      }
    }
    const created = await gotrue('/factors', {
      method: 'POST',
      token: req.token,
      body: { factor_type: 'totp', friendly_name: 'MothMate' }
    });
    if (!created.ok || !created.data || !created.data.id) {
      return res.status(400).json({ error: 'Could not start authenticator setup. Please try again.' });
    }
    const totp = created.data.totp || {};
    res.json({ factorId: created.data.id, qr: qrDataUri(totp.qr_code), secret: totp.secret || '' });
  } catch (err) {
    console.error('MFA enrol failed:', err);
    res.status(500).json({ error: 'Could not start authenticator setup. Please try again.' });
  }
});

// Setup step 2: confirm one code. The session becomes aal2 and is returned.
app.post('/api/auth/mfa/enrol-verify', authLimiter, requireAuth, async (req, res) => {
  try {
    const { factorId, code } = req.body || {};
    if (typeof factorId !== 'string' || !UUID_RE.test(factorId) ||
        typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
    }
    const factors = await listTotpFactors(req.user.id);
    if (!factors.some(f => f.id === factorId)) return res.status(400).json({ error: 'That setup attempt has expired. Start again.' });
    const result = await checkTotpCode(req.token, factorId, code);
    if (result.error) return res.status(400).json({ error: result.error });
    const profile = await getAccountProfile(req.user.id);
    if (!profile) return res.status(403).json({ error: 'Account setup is incomplete.' });
    await markSignedIn(profile);
    res.json(await sessionPayload(sessionFromMfa(result.session), profile));
  } catch (err) {
    console.error('MFA enrol verify failed:', err);
    res.status(500).json({ error: 'Could not confirm the authenticator. Please try again.' });
  }
});

// Finish a sign-in that was paused for a code.
app.post('/api/auth/mfa/verify', authLimiter, async (req, res) => {
  try {
    const { challengeId, code } = req.body || {};
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
    }
    const pending = readPendingMfa(challengeId);
    if (!pending || pending.mode !== 'login') {
      return res.status(400).json({ error: 'That sign-in expired. Please sign in again.' });
    }
    pending.attempts++;
    const result = await checkTotpCode(pending.accessToken, pending.factorId, code);
    if (result.error) return res.status(400).json({ error: result.error });
    const profile = await getAccountProfile(pending.userId);
    if (!profile) return res.status(403).json({ error: 'Account setup is incomplete.' });
    if (profile.suspended_at) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    pendingMfa.delete(challengeId);
    await markSignedIn(profile);
    res.json(await sessionPayload(sessionFromMfa(result.session), profile));
  } catch (err) {
    console.error('MFA verify failed:', err);
    res.status(500).json({ error: 'Could not verify the code. Please try again.' });
  }
});

// A sensitive admin action needs a fresh code. Viewing and downloading do not.
app.post('/api/auth/mfa/confirm', authLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const { code } = req.body || {};
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
    }
    const factor = await verifiedTotpFactor(req.user.id);
    if (!factor) return res.status(403).json({ error: 'Set up an authenticator app first.', code: 'ADMIN_MFA_REQUIRED' });
    const result = await checkTotpCode(req.token, factor.id, code);
    if (result.error) return res.status(400).json({ error: result.error });
    const sessionId = claimSessionId(result.session.access_token) || req.sessionId;
    const until = await markAdminReconfirmation(sessionId, req.user.id);
    const payload = await sessionPayload(sessionFromMfa(result.session), req.profile);
    res.json({ ...payload, reconfirmed_until: until });
  } catch (err) {
    console.error('MFA reconfirm failed:', err);
    res.status(500).json({ error: 'Could not confirm this action. Please try again.' });
  }
});

// Turn the authenticator off. Admin accounts must keep one.
app.post('/api/auth/mfa/disable', authLimiter, requireAuth, async (req, res) => {
  try {
    if (req.profile.role === 'admin') {
      return res.status(400).json({ error: 'Admin accounts must keep an authenticator app.' });
    }
    const { code } = req.body || {};
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the 6-digit code from your authenticator app.' });
    }
    const factor = await verifiedTotpFactor(req.user.id);
    if (!factor) return res.status(400).json({ error: 'No authenticator app is set up on this account.' });
    const result = await checkTotpCode(req.token, factor.id, code);
    if (result.error) return res.status(400).json({ error: result.error });
    for (const f of await listTotpFactors(req.user.id)) {
      const { error } = await dataDb.auth.admin.mfa.deleteFactor({ userId: req.user.id, id: f.id });
      if (error) throw error;
    }
    res.json({ success: true });
  } catch (err) {
    console.error('MFA disable failed:', err);
    res.status(500).json({ error: 'Could not turn off the authenticator. Please try again.' });
  }
});

// Own active sessions (browser/device list).
app.get('/api/auth/sessions', requireAuth, async (req, res) => {
  try {
    const { data, error } = await dataDb.rpc('list_user_sessions', { p_user_id: req.user.id });
    if (error) throw error;
    res.json({
      sessions: (data || []).map(s => ({
        id: s.session_id,
        created_at: s.created_at,
        refreshed_at: s.refreshed_at,
        not_after: s.not_after,
        user_agent: s.user_agent || '',
        aal: s.aal,
        current: s.session_id === req.sessionId
      }))
    });
  } catch (err) {
    console.error('Session list failed:', err);
    res.status(500).json({ error: 'Could not load your active sessions.' });
  }
});

// Revoke one session, or every other session when no id is given.
app.post('/api/auth/sessions/revoke', authLimiter, requireAuth, async (req, res) => {
  try {
    const { session_id } = req.body || {};
    if (session_id !== undefined && (typeof session_id !== 'string' || !UUID_RE.test(session_id))) {
      return res.status(400).json({ error: 'Invalid session.' });
    }
    const { data, error } = await dataDb.rpc('revoke_own_sessions', {
      p_user_id: req.user.id,
      p_keep_session_id: session_id ? null : req.sessionId,
      p_session_id: session_id || null
    });
    if (error) throw error;
    res.json({ success: true, revoked: data || 0 });
  } catch (err) {
    console.error('Session revoke failed:', err);
    res.status(500).json({ error: 'Could not revoke that session.' });
  }
});

// Swap a refresh token for a new access token
app.post('/api/auth/refresh', refreshLimiter, async (req, res) => {
  try {
    const { refresh_token } = req.body || {};
    if (typeof refresh_token !== 'string' || !refresh_token) return res.status(400).json({ error: 'Missing refresh token.' });
    const { data, error } = await authDb.auth.refreshSession({ refresh_token });
    if (error || !data.session) return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    const profile = await getAccountProfile(data.session.user.id);
    if (!profile || profile.suspended_at || profile.deletion_requested_at || idleTooLong(profile)) {
      // Refreshing issues a new session; end it so a suspended, closing or idle browser cannot come back.
      try { await authDb.auth.admin.signOut(data.session.access_token, 'local'); } catch (e) { console.error('Blocked refresh sign-out failed:', e.message); }
      if (!profile) return res.status(403).json({ error: 'Account setup is incomplete.' });
      if (profile.suspended_at) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
      if (profile.deletion_requested_at) {
        return res.status(403).json({
          error: 'This account is scheduled for deletion. Sign in to restore it.',
          code: 'ACCOUNT_DELETION_PENDING',
          deletion_requested_at: profile.deletion_requested_at
        });
      }
      return res.status(401).json({ error: IDLE_MESSAGE, code: 'SESSION_IDLE' });
    }
    touchLastSeen(profile);
    res.json(await sessionPayload(data.session, profile));
  } catch (err) {
    console.error('Refresh failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
});

// Checks the Bearer token with Supabase and attaches the user and profile.
async function authenticate(req, res, next, allowPendingDeletion) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'Please sign in.' });
    // Read the claims first (the signature is still checked by getUser below) so the profile
    // and revocation lookups can run alongside the token check instead of after it. Three
    // serial round trips were most of the delay on every API call.
    let claims = null;
    try {
      claims = JSON.parse(Buffer.from(token.split('.')[1] || '', 'base64url').toString('utf8'));
    } catch (claimErr) { /* handled after getUser says whether the token is valid */ }
    const claimedSub = claims && typeof claims.sub === 'string' && UUID_RE.test(claims.sub) ? claims.sub : null;
    const sessionId = claims && typeof claims.session_id === 'string' ? claims.session_id : null;
    const [userRes, profileRes, revokedRes] = await Promise.all([
      dataDb.auth.getUser(token),
      claimedSub
        ? dataDb.from('profiles').select(PROFILE_COLS)
            .eq('id', claimedSub).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      sessionId
        ? dataDb.from('revoked_sessions').select('session_id').eq('session_id', sessionId).maybeSingle()
        : Promise.resolve({ data: null, error: null })
    ]);
    const { data, error } = userRes;
    if (error || !data || !data.user) return res.status(401).json({ error: 'Please sign in.' });
    if (!claims) return res.status(401).json({ error: 'Please sign in again.' });
    if (claimedSub !== data.user.id) return res.status(401).json({ error: 'Please sign in.' });
    if (profileRes.error) throw profileRes.error;
    const profile = profileRes.data;
    if (!profile) return res.status(403).json({ error: 'Account setup is incomplete.' });
    if (profile.suspended_at) return res.status(403).json({ error: 'This account is suspended.', code: 'ACCOUNT_SUSPENDED' });
    if (idleTooLong(profile)) return res.status(401).json({ error: IDLE_MESSAGE, code: 'SESSION_IDLE' });
    if (profile.deletion_requested_at && !allowPendingDeletion) {
      return res.status(403).json({
        error: 'This account is scheduled for deletion. Sign in to restore it.',
        code: 'ACCOUNT_DELETION_PENDING',
        deletion_requested_at: profile.deletion_requested_at
      });
    }
    // Revoked sessions stop working on the next request, not when the token expires.
    if (revokedRes.error) throw revokedRes.error;
    if (revokedRes.data) return res.status(401).json({ error: 'This session was signed out. Please sign in again.', code: 'SESSION_REVOKED' });
    const mustChangePassword = Boolean(data.user.app_metadata && data.user.app_metadata.must_change_password);
    if (mustChangePassword && !PASSWORD_CHANGE_PATHS.has(req.path)) {
      return res.status(403).json({ error: 'Choose your own password before continuing.', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    req.user = data.user;
    req.token = token;
    req.profile = profile;
    req.sessionId = sessionId;
    req.authAal = claims.aal === 'aal2' ? 'aal2' : 'aal1';
    req.mustChangePassword = mustChangePassword;
    touchLastSeen(profile);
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
  try {
    if (req.sessionId) await dataDb.rpc('revoke_own_sessions', { p_user_id: req.user.id, p_session_id: req.sessionId });
  } catch (err) { console.error('Signout session cleanup failed:', err.message); }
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
    const { data, error } = await dataDb.auth.getUser(access_token);
    if (error || !data || !data.user) return res.status(400).json(EXPIRED);
    if (!isResetToken(access_token)) {
      console.warn('Reset refused: that token did not come from a reset email.');
      return res.status(400).json(EXPIRED);
    }
    const problem = passwordProblem(password, { email: data.user.email });
    if (problem) return res.status(400).json({ error: problem });
    const { error: upErr } = await dataDb.auth.admin.updateUserById(data.user.id, { password });
    if (upErr) { console.error('Password reset error:', upErr.message); return res.status(400).json({ error: 'Could not set the new password. Please try again.' }); }
    const { error: signoutErr } = await dataDb.auth.admin.signOut(access_token, 'global');
    if (signoutErr) console.error('Password reset session cleanup failed:', signoutErr.message);
    try { await dataDb.rpc('revoke_own_sessions', { p_user_id: data.user.id }); }
    catch (cleanupErr) { console.error('Password reset session cleanup failed:', cleanupErr.message); }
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
    try { await dataDb.rpc('revoke_own_sessions', { p_user_id: id }); }
    catch (cleanupErr) { console.error('Account deletion session cleanup failed:', cleanupErr.message); }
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
    // Nothing scheduled: the account is already active, so say so instead of reporting an error.
    if (!req.profile || !req.profile.deletion_requested_at) {
      return res.json({ success: true, restored: false });
    }
    const { error } = await dataDb.rpc('cancel_account_deletion', { p_user_id: req.user.id });
    if (error) {
      const message = error.message || '';
      if (/no pending account deletion/i.test(message)) return res.json({ success: true, restored: false });
      if (/recovery period has expired/i.test(message)) {
        return res.status(400).json({ error: 'The 30-day recovery period has expired. The account can no longer be restored.' });
      }
      throw error;
    }
    dropLoadCache(req.user.id);
    res.json({ success: true, restored: true });
  } catch (err) {
    console.error('Account deletion recovery failed:', err.message);
    res.status(500).json({ error: 'Could not restore the account. Please try again.' });
  }
});

// Change password: asks for the current one first, then signs every other device out.
app.post('/api/auth/change-password', authLimiter, requireAuth, async (req, res) => {
  try {
    const { current, password } = req.body || {};
    if (typeof current !== 'string' || !current || !req.user.email) return res.status(400).json({ error: 'Please enter your current password.' });
    const problem = passwordProblem(password, { email: req.user.email, username: req.profile && req.profile.username });
    if (problem) return res.status(400).json({ error: problem });
    if (password === current) return res.status(400).json({ error: 'The new password must be different from the current one.' });
    const { data: check, error: pwErr } = await authDb.auth.signInWithPassword({ email: req.user.email, password: current });
    if (pwErr || !check || !check.session) return res.status(400).json({ error: 'Your current password is not correct.' });
    const meta = { ...(req.user.app_metadata || {}), must_change_password: false };
    const { error: upErr } = await dataDb.auth.admin.updateUserById(req.user.id, { password, app_metadata: meta });
    if (upErr) { console.error('Change-password error:', upErr.message); return res.status(400).json({ error: 'Could not change the password. Please try again.' }); }
    const { error: signoutErr } = await dataDb.auth.admin.signOut(check.session.access_token, 'global');
    if (signoutErr) console.error('Change-password session cleanup failed:', signoutErr.message);
    try { await dataDb.rpc('revoke_own_sessions', { p_user_id: req.user.id }); }
    catch (cleanupErr) { console.error('Change-password session cleanup failed:', cleanupErr.message); }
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
  try { await dataDb.rpc('revoke_own_sessions', { p_user_id: req.user.id }); }
  catch (err) { console.error('Signout-everywhere session cleanup failed:', err.message); }
  res.json({ success: true });
});

async function requireAdmin(req, res, next) {
  if (!req.profile || req.profile.role !== 'admin') {
    return res.status(403).json({ error: 'Admin access required.' });
  }
  // The assurance level comes from the Supabase-signed token: aal2 means a TOTP check
  // happened for this session. It cannot be set by the browser.
  if (req.authAal !== 'aal2') {
    return res.status(403).json({ error: 'Set up and use an authenticator app to open the admin panel.', code: 'ADMIN_MFA_REQUIRED' });
  }
  req.adminSessionId = req.sessionId;
  next();
}

// Sensitive actions (promote, demote, suspend, delete, password reset, session revoke)
// need a code entered in the last few minutes. Viewing and downloading do not.
async function requireRecentMfa(req, res, next) {
  try {
    if (!req.sessionId) return res.status(401).json({ error: 'Please sign in again.' });
    const { data, error } = await dataDb.from('admin_action_confirmations')
      .select('expires_at')
      .eq('session_id', req.sessionId)
      .eq('user_id', req.user.id)
      .gt('expires_at', new Date().toISOString())
      .maybeSingle();
    if (error) throw error;
    if (!data) {
      return res.status(403).json({
        error: 'Confirm this action with your authenticator app.',
        code: 'ADMIN_MFA_RECONFIRM_REQUIRED'
      });
    }
    next();
  } catch (err) {
    console.error('Admin re-confirmation check failed:', err);
    res.status(500).json({ error: 'Could not check your confirmation.' });
  }
}

app.get('/api/admin/me', requireAuth, requireAdmin, async (req, res) => {
  let reconfirmedUntil = null;
  try {
    const { data } = await dataDb.from('admin_action_confirmations')
      .select('expires_at').eq('session_id', req.sessionId)
      .gt('expires_at', new Date().toISOString()).maybeSingle();
    reconfirmedUntil = data ? data.expires_at : null;
  } catch (err) { console.error('Admin status failed:', err.message); }
  res.json({ user_id: req.user.id, role: 'admin', mfa_verified: true, reconfirmed_until: reconfirmedUntil });
});

// Sites belonging to one account, for read-only admin views and downloads.
async function adminSites(targetUserId) {
  const { data, error } = await dataDb.from('sites')
    .select('id,name,grid_reference,vice_county,latitude,longitude')
    .eq('user_id', targetUserId)
    .order('name', { ascending: true });
  if (error) throw error;
  return data || [];
}
function withSite(record, sitesById) {
  const site = record.site_id ? sitesById.get(record.site_id) : null;
  return {
    ...record,
    site_name: site ? site.name : '',
    site_grid_reference: site ? (site.grid_reference || '') : '',
    site_vice_county: site ? (site.vice_county || '') : '',
    site_latitude: site ? site.latitude : null,
    site_longitude: site ? site.longitude : null
  };
}
// Checks the :userId in an admin route and rejects the admin's own account. Returns the ID, or
// null after sending a 400. ownMessage and badIdMessage let a route keep its own wording.
function requireAdminTarget(req, res, ownMessage = 'You cannot do that to your own account here.', badIdMessage = 'Invalid account ID.') {
  const targetUserId = req.params.userId;
  if (!UUID_RE.test(targetUserId)) {
    res.status(400).json({ error: badIdMessage });
    return null;
  }
  if (targetUserId === req.user.id) {
    res.status(400).json({ error: ownMessage });
    return null;
  }
  return targetUserId;
}

// Promote or demote. The database refuses to remove the last admin.
app.patch('/api/admin/users/:userId/role', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const targetUserId = requireAdminTarget(req, res);
    if (!targetUserId) return;
    const { role } = req.body || {};
    if (role !== 'admin' && role !== 'user') return res.status(400).json({ error: 'Choose admin or user.' });
    const { data, error } = await dataDb.rpc('admin_set_user_role', {
      p_actor_id: req.user.id,
      p_target_user_id: targetUserId,
      p_role: role
    });
    if (error) {
      const known = /last admin|unchanged|not found|Invalid role change/i.test(error.message || '');
      return res.status(known ? 409 : 500).json({ error: known ? error.message : 'Could not change that account role.' });
    }
    res.json({ success: true, role: data });
  } catch (err) {
    console.error('Admin role change failed:', err);
    res.status(500).json({ error: 'Could not change that account role.' });
  }
});

// Set a new temporary password for someone who is locked out (useful while reset emails
// cannot be sent). Like account creation, it signs every existing session out and the owner
// must choose their own password before the account will do anything else.
app.post('/api/admin/users/:userId/temporary-password', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const targetUserId = requireAdminTarget(req, res);
    if (!targetUserId) return;
    const password = req.body && req.body.password;
    const problem = passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    const { data: found, error: findErr } = await dataDb.auth.admin.getUserById(targetUserId);
    if (findErr) throw findErr;
    if (!found || !found.user) return res.status(404).json({ error: 'Account not found.' });
    const meta = { ...(found.user.app_metadata || {}), must_change_password: true };
    const { error: upErr } = await dataDb.auth.admin.updateUserById(targetUserId, { password, app_metadata: meta });
    if (upErr) { console.error('Admin temporary password failed:', upErr.message); return res.status(400).json({ error: 'Could not set a temporary password.' }); }
    const { error: revokeErr } = await dataDb.rpc('admin_revoke_user_sessions', {
      p_actor_id: req.user.id, p_target_user_id: targetUserId, p_session_id: null, p_reason: 'temporary_password_set'
    });
    if (revokeErr) console.error('Admin temporary password session cleanup failed:', revokeErr.message);
    await writeAdminAudit(req.user.id, targetUserId, 'temporary_password_set');
    res.json({ success: true });
  } catch (err) {
    console.error('Admin temporary password failed:', err);
    res.status(500).json({ error: 'Could not set a temporary password.' });
  }
});

// Send a password reset email. Admins never see or set the password.
app.post('/api/admin/users/:userId/password-reset', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const targetUserId = requireAdminTarget(req, res);
    if (!targetUserId) return;
    if (!resetMailLimiter('admin')) {
      return res.status(429).json({ error: 'Too many reset emails sent. Please try again later.' });
    }
    const { data: found, error: findErr } = await dataDb.auth.admin.getUserById(targetUserId);
    if (findErr) throw findErr;
    const email = found && found.user && found.user.email;
    let sent = false, reason = email ? 'send_failed' : 'no_email';
    if (email) {
      const options = SITE_URL ? { redirectTo: SITE_URL } : {};
      const { error } = await authDb.auth.resetPasswordForEmail(email, options);
      if (error) {
        console.error('Admin password reset email failed:', error.message);
        if (/rate limit|too many/i.test(error.message || '') || error.code === 'over_email_send_rate_limit') reason = 'throttled';
      } else { sent = true; reason = ''; }
    }
    await writeAdminAudit(req.user.id, targetUserId, sent ? 'password_reset_sent' : 'password_reset_failed');
    res.json({ success: true, sent, reason });
  } catch (err) {
    console.error('Admin password reset failed:', err);
    res.status(500).json({ error: 'Could not send a reset email for that account.' });
  }
});

// Active sessions of one account, so an admin can end a specific one.
app.get('/api/admin/users/:userId/sessions', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const targetUserId = req.params.userId;
    if (!UUID_RE.test(targetUserId)) return res.status(400).json({ error: 'Invalid account ID.' });
    const { data, error } = await dataDb.rpc('list_user_sessions', { p_user_id: targetUserId });
    if (error) throw error;
    await writeAdminAudit(req.user.id, targetUserId, 'sessions_viewed');
    res.json({
      sessions: (data || []).map(s => ({
        id: s.session_id, created_at: s.created_at, refreshed_at: s.refreshed_at,
        not_after: s.not_after, user_agent: s.user_agent || '', aal: s.aal
      }))
    });
  } catch (err) {
    console.error('Admin session list failed:', err);
    res.status(500).json({ error: "Could not load that account's sessions." });
  }
});

app.post('/api/admin/users/:userId/sessions/revoke', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const targetUserId = requireAdminTarget(req, res, 'Use Sign out for your own session.');
    if (!targetUserId) return;
    const { session_id } = req.body || {};
    if (session_id !== undefined && (typeof session_id !== 'string' || !UUID_RE.test(session_id))) {
      return res.status(400).json({ error: 'Invalid session.' });
    }
    const { data, error } = await dataDb.rpc('admin_revoke_user_sessions', {
      p_actor_id: req.user.id,
      p_target_user_id: targetUserId,
      p_session_id: session_id || null
    });
    if (error) throw error;
    res.json({ success: true, revoked: data || 0 });
  } catch (err) {
    console.error('Admin session revoke failed:', err);
    res.status(500).json({ error: "Could not revoke that account's sessions." });
  }
});

// Everything an ordinary user owns, for their own download.
app.get('/api/account/export', requireAuth, async (req, res) => {
  try {
    const [records, sites, themeData, settingsData] = await Promise.all([fetchAllRecords(req.user.id), adminSites(req.user.id), accountThemes(req.user.id), accountSettings(req.user.id)]);
    const sitesById = new Map(sites.map(s => [s.id, s]));
    res.json({
      exported_at: new Date().toISOString(),
      account: publicUser(req.user, req.profile),
      sites,
      themes: themeData.themes,
      settings: settingsData.settings,
      count: records.length,
      records: records.map(r => withSite(r, sitesById))
    });
  } catch (err) {
    console.error('Account export failed:', err);
    res.status(500).json({ error: 'Could not export your data.' });
  }
});

// ---- records: every query is limited to the signed-in user -----------------------
const TEXT_FIELDS = ['code', 'taxon', 'common', 'location', 'grid_reference', 'vice_county',
  'stage', 'status', 'sex', 'date', 'recorder', 'determiner', 'method', 'reference', 'comment', 'source', 'record_group'];
const GROUPS = ['Moths', 'Plants', 'Other wildlife'];   // the one list of recording groups, shared below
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
  if (!gridReference && hasLatitude) {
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
  // blank, zero or unreadable stays 0; it is never changed to 1. Commas are thousands separators, as on the page.
  const q = parseInt(String(raw.quantity ?? '').replace(/,/g, '').trim(), 10);
  r.quantity = Number.isFinite(q) && q > 0 ? Math.min(q, 1000000) : 0;
  return r;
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

// ---- colour themes saved to the signed-in account ---------------------------------
// The account always comes from the session, never from the request body. Every query is
// filtered by req.user.id, and the tables are server-only (RLS on, no browser grants).
const THEME_ROLES = ['primary', 'secondary', 'tertiary', 'accent'];
const THEME_COLS = 'id,name,primary_colour,secondary_colour,tertiary_colour,accent_colour';
const THEME_PRESETS = ['fern', 'slate', 'orchid', 'ember', 'ocean', 'mono'];
const THEME_MODES = ['auto', 'light', 'dark'];
const THEME_HEX_RE = /^#[0-9a-f]{6}$/;
const MAX_THEMES = 20;
const themeOut = row => ({
  id: row.id, name: row.name, primary: row.primary_colour, secondary: row.secondary_colour,
  tertiary: row.tertiary_colour, accent: row.accent_colour
});
// Reads the account's saved themes and current look. A deleted or unknown saved theme falls
// back to Fern instead of leaving the account pointing at nothing.
async function accountThemes(userId) {
  const { data: rows, error } = await dataDb.from('themes')
    .select(THEME_COLS).eq('user_id', userId).order('name').limit(MAX_THEMES);
  if (error) throw error;
  const { data: prof, error: profErr } = await dataDb.from('profiles')
    .select('theme_mode, theme_preset, theme_id').eq('id', userId).maybeSingle();
  if (profErr) throw profErr;
  const themes = (rows || []).map(themeOut);
  const mode = prof && THEME_MODES.includes(prof.theme_mode) ? prof.theme_mode : 'auto';
  let preset = prof && (prof.theme_preset === 'custom' || THEME_PRESETS.includes(prof.theme_preset)) ? prof.theme_preset : 'fern';
  const themeId = preset === 'custom' && prof && themes.some(t => t.id === prof.theme_id) ? prof.theme_id : null;
  if (preset === 'custom' && !themeId) preset = 'fern';
  return { themes, active: { mode, preset, themeId } };
}
// Validates a theme name or colour sent by the browser. `partial` is for renames and recolours.
function cleanThemeInput(raw, { partial = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Invalid theme details.' };
  const value = {};
  const has = key => Object.prototype.hasOwnProperty.call(raw, key);
  if (!partial || has('name')) {
    const name = String(raw.name ?? '').replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!name) return { error: 'Enter a name for the theme.' };
    value.name = name;
  }
  for (const role of THEME_ROLES) {
    if (partial && !has(role)) continue;
    const colour = String(raw[role] ?? '').trim().toLowerCase();
    if (!THEME_HEX_RE.test(colour)) return { error: 'Each colour must be a six-digit hex value, like #052e15.' };
    value[role + '_colour'] = colour;
  }
  if (!Object.keys(value).length) return { error: 'Nothing to change. Send a new name or colour.' };
  return { value };
}

app.get('/api/themes', requireAuth, async (req, res) => {
  try {
    res.json(await accountThemes(req.user.id));
  } catch (err) {
    console.error('Theme load failed:', err);
    res.status(500).json({ error: 'Could not load your themes.' });
  }
});

app.post('/api/themes', requireAuth, async (req, res) => {
  try {
    const result = cleanThemeInput(req.body);
    if (result.error) return res.status(400).json({ error: result.error });
    const { count, error: countErr } = await dataDb.from('themes')
      .select('id', { count: 'exact', head: true }).eq('user_id', req.user.id);
    if (countErr) throw countErr;
    if ((count || 0) >= MAX_THEMES) return res.status(400).json({ error: `You can save up to ${MAX_THEMES} themes. Delete one to make room.` });
    const { data, error } = await dataDb.from('themes')
      .insert({ user_id: req.user.id, ...result.value })
      .select(THEME_COLS).single();
    if (error && error.code === '23505') return res.status(409).json({ error: 'A theme with that name already exists.' });
    if (error) throw error;
    res.status(201).json({ theme: themeOut(data) });
  } catch (err) {
    console.error('Theme save failed:', err);
    res.status(500).json({ error: 'Could not save the theme.' });
  }
});

app.patch('/api/themes/:themeId', requireAuth, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.themeId)) return res.status(400).json({ error: 'Invalid theme ID.' });
    const result = cleanThemeInput(req.body, { partial: true });
    if (result.error) return res.status(400).json({ error: result.error });
    const { data, error } = await dataDb.from('themes')
      .update({ ...result.value, updated_at: new Date().toISOString() })
      .eq('id', req.params.themeId).eq('user_id', req.user.id)
      .select(THEME_COLS).maybeSingle();
    if (error && error.code === '23505') return res.status(409).json({ error: 'A theme with that name already exists.' });
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Theme not found.' });
    res.json({ theme: themeOut(data) });
  } catch (err) {
    console.error('Theme update failed:', err);
    res.status(500).json({ error: 'Could not update the theme.' });
  }
});

app.delete('/api/themes/:themeId', requireAuth, async (req, res) => {
  try {
    if (!UUID_RE.test(req.params.themeId)) return res.status(400).json({ error: 'Invalid theme ID.' });
    const { data, error } = await dataDb.from('themes')
      .delete().eq('id', req.params.themeId).eq('user_id', req.user.id)
      .select('id').maybeSingle();
    if (error) throw error;
    if (!data) return res.status(404).json({ error: 'Theme not found.' });
    // A deleted theme must not stay selected: the account falls back to the Fern preset.
    const { data: prof, error: profErr } = await dataDb.from('profiles')
      .select('theme_id, theme_preset').eq('id', req.user.id).maybeSingle();
    if (profErr) throw profErr;
    if (prof && prof.theme_id === req.params.themeId) {
      const { error: resetErr } = await dataDb.from('profiles')
        .update({ theme_preset: 'fern', theme_id: null }).eq('id', req.user.id);
      if (resetErr) throw resetErr;
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Theme removal failed:', err);
    res.status(500).json({ error: 'Could not delete the theme.' });
  }
});

app.put('/api/theme', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const mode = THEME_MODES.includes(body.mode) ? body.mode : null;
    if (!mode) return res.status(400).json({ error: 'Choose Light, Dark or Match my device.' });
    const preset = body.preset === 'custom' || THEME_PRESETS.includes(body.preset) ? body.preset : null;
    if (!preset) return res.status(400).json({ error: 'Choose a colour preset or one of your saved themes.' });
    let themeId = null;
    if (preset === 'custom') {
      if (!UUID_RE.test(String(body.themeId || ''))) return res.status(400).json({ error: 'Choose one of your saved themes.' });
      const { data: owned, error: ownErr } = await dataDb.from('themes')
        .select('id').eq('id', body.themeId).eq('user_id', req.user.id).maybeSingle();
      if (ownErr) throw ownErr;
      if (!owned) return res.status(404).json({ error: 'That theme no longer exists.' });
      themeId = owned.id;
    }
    const { error } = await dataDb.from('profiles')
      .update({ theme_mode: mode, theme_preset: preset, theme_id: themeId }).eq('id', req.user.id);
    if (error) throw error;
    res.json({ active: { mode, preset, themeId } });
  } catch (err) {
    console.error('Theme choice save failed:', err);
    res.status(500).json({ error: 'Could not save the theme choice.' });
  }
});

// ---- per-account app settings (methods, references, presets, form defaults, view choices) ----
// Stored as one JSON object per account. Every value is checked here and clipped to a fixed
// shape, so a bad or oversized request can never store anything unexpected.
const SETTINGS_SORT_FIELDS = ['date', 'taxon', 'common', 'quantity', 'location', 'recorder', 'method', 'stage', 'status',
  'reference', 'sex', 'vice_county', 'grid_reference', 'determiner', 'code'];
const SETTINGS_SITE_SORTS = ['name', 'grid', 'vc', 'count'];
const settingsText = (v, max = 300) => typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max) : '';
function settingsList(v, max = 500) {
  if (!Array.isArray(v)) return null;
  const out = [];
  v.slice(0, max).forEach(item => { const s = settingsText(item); if (s && !out.includes(s)) out.push(s); });
  return out;
}
function cleanPresetSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : '';
  const name = settingsText(raw.name, 120);
  if (!id || !name) return null;
  return { id, name, method: settingsText(raw.method), site: settingsText(raw.site), recorder: settingsText(raw.recorder),
    determiner: settingsText(raw.determiner), sex: settingsText(raw.sex, 40), stage: settingsText(raw.stage, 60),
    status: settingsText(raw.status, 60), date: raw.date === 'yesterday' ? 'yesterday' : 'today' };
}
function cleanSettings(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Invalid settings.' };
  const out = {}, has = key => Object.prototype.hasOwnProperty.call(raw, key);
  for (const key of ['methods', 'references']) {
    if (!has(key)) continue;
    const list = settingsList(raw[key]);
    if (!list) return { error: `Invalid ${key} list.` };
    out[key] = list;
  }
  if (has('presets')) {
    if (!Array.isArray(raw.presets)) return { error: 'Invalid presets list.' };
    out.presets = raw.presets.slice(0, 200).map(cleanPresetSettings).filter(Boolean);
  }
  if (has('prefs')) {
    const p = raw.prefs;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'Invalid default settings.' };
    out.prefs = {
      group: GROUPS.includes(p.group) ? p.group : 'Moths',
      recorder: settingsText(p.recorder), determiner: settingsText(p.determiner), method: settingsText(p.method),
      density: p.density === 'compact' ? 'compact' : 'comfortable',
      size: ['normal', 'large', 'xlarge'].includes(p.size) ? p.size : 'normal'
    };
  }
  for (const key of ['sort', 'siteSort']) {
    if (!has(key)) continue;
    const v = raw[key];
    const fields = key === 'sort' ? SETTINGS_SORT_FIELDS : SETTINGS_SITE_SORTS;
    if (!v || typeof v !== 'object' || !fields.includes(v.field) || !['asc', 'desc'].includes(v.dir)) return { error: 'Invalid sort setting.' };
    out[key] = { field: v.field, dir: v.dir };
  }
  for (const [key, allowed] of [['analysisGroup', ['', ...GROUPS]], ['dashGroup', ['', ...GROUPS]],
    ['dashMetric', ['records', 'moths', 'species']], ['dashSpeciesMetric', ['records', 'moths']], ['mapMode', ['richness', 'first']],
    ['exportFormat', ['tsv', 'csv', 'nbn']]]) {
    if (!has(key)) continue;
    if (!allowed.includes(raw[key])) return { error: `Invalid ${key} setting.` };
    out[key] = raw[key];
  }
  if (has('exactNames')) {
    if (typeof raw.exactNames !== 'boolean') return { error: 'Invalid name matching setting.' };
    out.exactNames = raw.exactNames;
  }
  return { value: out };
}
async function accountSettings(userId) {
  const { data, error } = await dataDb.from('account_settings').select('settings, updated_at').eq('user_id', userId).maybeSingle();
  if (error) throw error;
  const settings = data && data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings) ? data.settings : {};
  return { settings, updatedAt: data ? data.updated_at : null };
}
app.get('/api/settings', requireAuth, async (req, res) => {
  try {
    res.json(await accountSettings(req.user.id));
  } catch (err) {
    console.error('Settings load failed:', err.message);
    res.status(500).json({ error: 'Could not load your settings.' });
  }
});
app.put('/api/settings', requireAuth, async (req, res) => {
  try {
    const clean = cleanSettings(req.body && req.body.settings);
    if (clean.error) return res.status(400).json({ error: clean.error });
    const current = await accountSettings(req.user.id);
    // Clean the merged object again so keys stored by older releases (such as prefs.idle) are
    // dropped instead of lingering forever.
    const merged = cleanSettings({ ...current.settings, ...clean.value });
    if (merged.error) return res.status(400).json({ error: merged.error });
    const settings = merged.value;
    const updatedAt = new Date().toISOString();
    const { error } = await dataDb.from('account_settings')
      .upsert({ user_id: req.user.id, settings, updated_at: updatedAt }, { onConflict: 'user_id' });
    if (error) throw error;
    res.json({ settings, updatedAt });
  } catch (err) {
    console.error('Settings save failed:', err.message);
    res.status(500).json({ error: 'Could not save your settings.' });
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
      p_radius_m: NEARBY_SITE_RADIUS_M
    });
    if (error) throw error;
    res.json({ threshold_m: NEARBY_SITE_RADIUS_M, nearest: Array.isArray(data) ? data[0] || null : null });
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
    const site = typeof req.query.site === 'string' ? req.query.site.trim().toLowerCase().slice(0, 200) : '';
    const { data, error } = await dataDb.rpc('aggregate_user_sites', {
      p_user_id: req.user.id,
      p_record_group: group || null,
      p_year: year,
      p_site: site || null
    });
    if (error) throw error;
    res.json({ sites: data || [] });
  } catch (err) {
    console.error('Dashboard site aggregation failed:', err);
    res.status(500).json({ error: 'Could not load the site summary.' });
  }
});

// Where each species was recorded for the first time. One row per distinct recorded name, so
// nothing is merged by guesswork: a name that is now a synonym stays its own pin. Never the
// whole record list, and always the signed-in account.
app.get('/api/dashboard/first-records', requireAuth, async (req, res) => {
  try {
    const group = typeof req.query.group === 'string' ? req.query.group : '';
    const yearValue = typeof req.query.year === 'string' ? req.query.year : '';
    const year = yearValue && /^\d{4}$/.test(yearValue) ? Number(yearValue) : null;
    const site = typeof req.query.site === 'string' ? req.query.site.trim().toLowerCase().slice(0, 200) : '';
    if (group && !GROUPS.includes(group)) return res.status(400).json({ error: 'Invalid recording group.' });
    if (yearValue && (!year || year < 1800 || year > 2200)) return res.status(400).json({ error: 'Invalid year.' });
    const { data, error } = await dataDb.rpc('first_record_sites', {
      p_user_id: req.user.id,
      p_record_group: group || null,
      p_year: year,
      p_site: site || null
    });
    if (error) throw error;
    res.json({ records: data || [], year });
  } catch (err) {
    console.error('First-record aggregation failed:', err);
    res.status(500).json({ error: 'Could not load the first records.' });
  }
});

// Save a site for every place name that appears in this account's records. Additive only:
// site rows are created, records and saved sites are never changed. Safe to repeat.
app.post('/api/sites/from-records', requireAuth, async (req, res) => {
  try {
    const { data, error } = await dataDb.rpc('sync_user_sites_from_records', { p_user_id: req.user.id });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] || {} : data || {};
    res.json({ created: Number(row.created) || 0, already: Number(row.already) || 0 });
  } catch (err) {
    console.error('Sites from records failed:', err);
    res.status(500).json({ error: 'Could not save sites from your records.' });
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
const dashboardCache = new Map();     // user id + filters -> { t, body }
const DASHBOARD_TTL_MS = 60 * 1000;
// Same invalidation as the full list: any write for an account drops its cached totals.
function dropLoadCache(uid) {
  loadVersion.set(uid, (loadVersion.get(uid) || 0) + 1);
  loadCache.delete(uid);
  for (const key of dashboardCache.keys()) {
    if (key.startsWith(uid + '|')) dashboardCache.delete(key);
  }
}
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
async function writeAdminAudit(actorId, targetUserId, action, detail) {
  const { error } = await dataDb.from('admin_audit').insert({
    actor_id: actorId,
    target_user_id: targetUserId,
    action,
    ...(detail ? { detail: String(detail).slice(0, 200) } : {})
  });
  if (error) throw error;
}

// Backup health for the Admin page. It reports the newest dump and the newest restore check,
// plus a plain verdict, so a nightly job that has quietly stopped is visible rather than assumed.
// No user data is involved: each row is a timestamp, a flag and a file name.
app.get('/api/admin/backups', adminLimiter, requireAuth, requireAdmin, async (req, res) => {
  try {
    const newest = async kind => {
      const { data, error } = await dataDb.from('backup_runs')
        .select('ok,file_name,bytes,tables_checked,detail,created_at')
        .eq('kind', kind).order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (error) throw error;
      return data || null;
    };
    const [dump, restore] = await Promise.all([newest('dump'), newest('restore')]);
    const hours = iso => iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 3600000) : null;
    const dumpAge = hours(dump && dump.created_at);
    const restoreAge = hours(restore && restore.created_at);
    let state = 'ok', message = '';
    if (!dump) {
      state = 'none';
      message = 'No backup has been recorded yet. Run backups/backup.sh, or the nightly workflow.';
    } else if (dumpAge > 36) {
      state = 'stale';
      message = `The newest backup is ${dumpAge} hours old. The nightly job has probably stopped.`;
    } else if (!restore) {
      state = 'unproven';
      message = 'A backup exists, but no restore check has confirmed it loads.';
    } else if (!restore.ok) {
      state = 'failed';
      message = 'The last restore check failed. That backup cannot be relied on.';
    } else if (new Date(restore.created_at) < new Date(dump.created_at)) {
      state = 'unproven';
      message = 'The newest backup has not been through a restore check yet.';
    }
    res.json({ state, message, dump, restore, dump_age_hours: dumpAge, restore_age_hours: restoreAge });
  } catch (err) {
    console.error('Backup status failed:', err);
    res.status(500).json({ error: 'Could not read the backup log.' });
  }
});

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

// Create an ordinary account when public sign-up is switched off. The admin sets a
// temporary password and passes it on; the account gets no special rights and can sign in
// straight away, but the flag in app_metadata means it cannot do anything else until its owner
// chooses a new password. Asks for a fresh authenticator code like the other sensitive admin actions.
app.post('/api/admin/users', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const body = req.body || {};
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = body.password;
    const problem = validCredentials(email, password, username);
    if (problem) return res.status(400).json({ error: problem });
    if (!USERNAME_RE.test(username)) {
      return res.status(400).json({ error: 'Choose a username: 3 to 20 letters, digits, dots, dashes or underscores.' });
    }
    const usernameLower = username.toLowerCase();
    const { data: taken, error: lookupErr } = await dataDb.from('profiles')
      .select('id').eq('username_lower', usernameLower).maybeSingle();
    if (lookupErr) throw lookupErr;
    if (taken) return res.status(409).json({ error: 'That username is already taken.' });
    const { data, error } = await dataDb.auth.admin.createUser({
      email, password, email_confirm: true, app_metadata: { must_change_password: true }
    });
    if (error || !data || !data.user) {
      const exists = error && /already|exists|registered/i.test(error.message || '');
      return res.status(exists ? 409 : 400).json({
        error: exists ? 'An account with that email already exists.' : 'Could not create the account. Check the email address and password rules.'
      });
    }
    const { error: profErr } = await dataDb.from('profiles').insert({
      id: data.user.id, username, username_lower: usernameLower, role: 'user', deletion_requested_at: null
    });
    if (profErr) {
      const { error: cleanupErr } = await dataDb.auth.admin.deleteUser(data.user.id);
      if (cleanupErr) console.error('Account creation cleanup failed:', cleanupErr.message);
      return res.status(409).json({ error: profErr.code === '23505' ? 'That username is already taken.' : 'Could not create the account.' });
    }
    await writeAdminAudit(req.user.id, data.user.id, 'account_created');
    res.status(201).json({ success: true, user: { id: data.user.id, username, email } });
  } catch (err) {
    console.error('Admin account creation failed:', err);
    res.status(500).json({ error: 'Could not create the account.' });
  }
});

app.patch('/api/admin/users/:userId/suspension', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const { suspended, reason } = req.body || {};
    if (typeof suspended !== 'boolean') return res.status(400).json({ error: 'Invalid account action.' });
    const targetUserId = requireAdminTarget(req, res, 'You cannot suspend your own account.', 'Invalid account action.');
    if (!targetUserId) return;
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

app.post('/api/admin/users/:userId/delete', adminLimiter, requireAuth, requireAdmin, requireRecentMfa, async (req, res) => {
  try {
    const targetUserId = requireAdminTarget(req, res, 'You cannot schedule your own account for deletion here.');
    if (!targetUserId) return;
    const { data, error } = await dataDb.rpc('admin_delete_account', {
      p_actor_id: req.user.id,
      p_target_user_id: targetUserId
    });
    if (error) {
      const known = /last admin|cannot be deleted|not found|Invalid account action/i.test(error.message || '');
      return res.status(known ? 409 : 500).json({ error: known ? error.message : 'Could not schedule that account for deletion.' });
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
      .select(ADMIN_RECORD_COLUMNS + ',site_id', { count: 'exact' })
      .eq('user_id', targetUserId)
      .is('deleted_at', null)
      .order('id', { ascending: true })
      .range(offset, offset + limit - 1);
    if (error) throw error;
    const sites = await adminSites(targetUserId);
    const sitesById = new Map(sites.map(site => [site.id, site]));
    await writeAdminAudit(req.user.id, targetUserId, 'account_records_viewed', 'offset=' + offset + '; limit=' + limit);
    res.json({ records: (data || []).map(record => withSite(record, sitesById)), count: count || 0, offset, limit });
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
    const [records, sites] = await Promise.all([fetchAllRecords(targetUserId), adminSites(targetUserId)]);
    const sitesById = new Map(sites.map(site => [site.id, site]));
    await writeAdminAudit(req.user.id, targetUserId, 'account_records_exported',
      'records=' + records.length + '; sites=' + sites.length);
    res.json({
      exported_at: new Date().toISOString(),
      sites,
      count: records.length,
      records: records.map(record => withSite(Object.fromEntries(
        [...ADMIN_RECORD_COLUMNS.split(','), 'site_id'].map(field => [field, record[field]])
      ), sitesById))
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

// One page of records, in the order the table shows them. The page itself comes from
// list_records() so the database does the sorting; see supabase/migrations/20261214120000.
const pageLimiter = rateLimit(600, 15 * 60 * 1000);
app.get('/api/records', requireAuth, pageLimiter, async (req, res) => {
  try {
    const limit = Number(req.query.limit === undefined ? 10 : req.query.limit);
    const offset = Number(req.query.offset === undefined ? 0 : req.query.offset);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      return res.status(400).json({ error: 'Invalid page size.' });
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) {
      return res.status(400).json({ error: 'Invalid page offset.' });
    }
    const sort = ['date', 'taxon', 'common', 'location', 'code', 'quantity', 'id'].includes(req.query.sort)
      ? req.query.sort : 'date';
    const dir = req.query.dir === 'asc' ? 'asc' : 'desc';
    const { data, error } = await dataDb.rpc('list_records', {
      p_user_id: req.user.id, p_limit: limit, p_offset: offset, p_sort: sort, p_dir: dir
    });
    if (error) throw error;
    const records = (data || []).map(({ user_id, ...record }) => record);
    res.json({ records, hasMore: records.length === limit, limit, offset });
  } catch (err) {
    console.error('Records page failed:', err);
    res.status(500).json({ error: 'Could not load that page of records.' });
  }
});

// The dashboard's numbers, counted in the database. Same rules as the page: species is the
// taxon or, when there is none, the common name; a site is a location trimmed and compared
// without case. Avoids sending every record just to count them.
app.get('/api/stats', requireAuth, pageLimiter, async (req, res) => {
  try {
    const { data, error } = await dataDb.rpc('record_stats', { p_user_id: req.user.id });
    if (error) throw error;
    res.json(data || {});
  } catch (err) {
    console.error('Stats failed:', err);
    res.status(500).json({ error: 'Could not load the totals.' });
  }
});

// Everything the dashboard shows, counted in the database so it does not have to wait for
// the record list. Cached per account and filter combination for a minute; any write clears
// that account's entries (see dropLoadCache), so a new record shows up straight away.
app.get('/api/dashboard', requireAuth, pageLimiter, async (req, res) => {
  try {
    const uid = req.user.id;
    const group = GROUPS.includes(req.query.group) ? req.query.group : null;
    let year = null;
    if (req.query.year && req.query.year !== 'all') {
      const y = Number(req.query.year);
      if (!Number.isInteger(y) || y < 1000 || y > 9999) {
        return res.status(400).json({ error: 'Invalid year.' });
      }
      year = y;
    }
    const site = typeof req.query.site === 'string' && req.query.site.trim()
      ? req.query.site.trim().toLowerCase().slice(0, 200) : null;
    const metric = ['records', 'moths', 'species'].includes(req.query.metric) ? req.query.metric : 'records';
    const speciesMetric = req.query.speciesMetric === 'moths' ? 'moths' : 'records';

    const key = [uid, group || '', year || '', site || '', metric, speciesMetric].join('|');
    const hit = dashboardCache.get(key);
    if (hit && Date.now() - hit.t < DASHBOARD_TTL_MS) return res.json(hit.body);

    const { data, error } = await dataDb.rpc('dashboard_data', {
      p_user_id: uid, p_group: group, p_year: year, p_site: site,
      p_metric: metric, p_species_metric: speciesMetric
    });
    if (error) throw error;
    const body = data || {};
    dashboardCache.set(key, { t: Date.now(), body });
    if (dashboardCache.size > 200) dashboardCache.delete(dashboardCache.keys().next().value);
    res.json(body);
  } catch (err) {
    console.error('Dashboard failed:', err);
    res.status(500).json({ error: 'Could not load the dashboard totals.' });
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

// ---- version history: previous values, readable by the owning account only --------
// The audit log records field names; this table keeps the values so an edit can be undone.
const SNAPSHOT_FIELDS = [...TEXT_FIELDS, 'quantity', 'site_id'];
function publicSnapshot(snapshot) {
  const out = {};
  for (const field of SNAPSHOT_FIELDS) if (snapshot && snapshot[field] !== undefined) out[field] = snapshot[field];
  return out;
}

app.get('/api/records/:recordUuid/versions', requireAuth, async (req, res) => {
  try {
    const { recordUuid } = req.params;
    if (!UUID_RE.test(recordUuid)) return res.status(400).json({ error: 'Invalid record ID.' });
    const { data, error } = await dataDb.from('record_versions')
      .select('id, version, action, created_at, snapshot')
      .eq('user_id', req.user.id)
      .eq('record_uuid', recordUuid)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw error;
    res.json({
      versions: (data || []).map(v => ({
        id: v.id, version: v.version, action: v.action, created_at: v.created_at,
        values: publicSnapshot(v.snapshot)
      }))
    });
  } catch (err) {
    console.error('Version history load failed:', err);
    res.status(500).json({ error: 'Could not load version history.' });
  }
});

// Put a record back to the values captured in one snapshot. Field values only:
// a deleted record is brought back with the normal restore action, not from here.
app.post('/api/records/:recordUuid/versions/:versionId/revert', requireAuth, async (req, res) => {
  try {
    const { recordUuid } = req.params;
    const versionId = Number(req.params.versionId);
    if (!UUID_RE.test(recordUuid) || !Number.isInteger(versionId) || versionId <= 0) {
      return res.status(400).json({ error: 'Invalid version.' });
    }
    const { data: snapshotRow, error: versionErr } = await dataDb.from('record_versions')
      .select('id, snapshot, version')
      .eq('id', versionId)
      .eq('user_id', req.user.id)
      .eq('record_uuid', recordUuid)
      .maybeSingle();
    if (versionErr) throw versionErr;
    if (!snapshotRow) return res.status(404).json({ error: 'That version is no longer available.' });

    const values = publicSnapshot(snapshotRow.snapshot);
    if (!Object.keys(values).length) return res.status(400).json({ error: 'That version has no recoverable values.' });

    // A site may have been deleted since; drop it rather than reviving someone else's site id.
    if (values.site_id) {
      const { data: site, error: siteErr } = await dataDb.from('sites')
        .select('id').eq('id', values.site_id).eq('user_id', req.user.id).maybeSingle();
      if (siteErr) throw siteErr;
      if (!site) delete values.site_id;
    }

    const updates = cleanRecord(values, req.user.id);
    delete updates.user_id;
    // cleanRecord only knows the text columns and quantity; the site link and an absent quantity
    // need passing on separately, or a revert would silently drop the site and zero the count.
    if ('site_id' in values) updates.site_id = values.site_id || null;
    if (values.quantity === undefined) delete updates.quantity;
    const expectedVersion = Number.isInteger(req.body && req.body.expectedVersion)
      ? req.body.expectedVersion : null;
    let query = dataDb.from('records')
      .update(updates)
      .eq('user_id', req.user.id)
      .eq('record_uuid', recordUuid)
      .is('deleted_at', null);
    if (expectedVersion !== null) query = query.eq('version', expectedVersion);
    const { data, error } = await query.select('id, version').maybeSingle();
    if (error) throw error;
    if (!data) {
      return res.status(409).json({
        conflict: true,
        error: 'This record changed since the version list was loaded. Reload it and try again.'
      });
    }
    dropLoadCache(req.user.id);
    res.json({ success: true, version: data.version });
  } catch (err) {
    console.error('Version revert failed:', err);
    res.status(500).json({ error: 'Could not restore that version.' });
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
    // Optional optimistic concurrency: the browser sends the version it was showing.
    // A mismatch means another tab (or a restored old version) changed the record first.
    const expectedVersion = Number.isInteger(input.expectedVersion) && input.expectedVersion > 0
      ? input.expectedVersion : null;
    let query = dataDb.from('records')
      .update(updates)
      .eq('id', id)
      .eq('user_id', req.user.id)
      .is('deleted_at', null);
    if (expectedVersion !== null) query = query.eq('version', expectedVersion);
    const { data, error } = await query.select('id, version').maybeSingle();
    if (error) throw error;
    if (!data) {
      if (expectedVersion !== null) {
        const { data: current, error: currentErr } = await dataDb.from('records')
          .select('version').eq('id', id).eq('user_id', req.user.id).is('deleted_at', null).maybeSingle();
        if (currentErr) throw currentErr;
        if (current) {
          return res.status(409).json({
            success: false, conflict: true, version: current.version,
            error: 'This record changed elsewhere. Reload it and make your change again.'
          });
        }
      }
      return res.status(404).json({ success: false, error: 'Record not found' });
    }
    dropLoadCache(req.user.id);
    res.json({ success: true, version: data.version });
  } catch (err) {
    console.error('Update record error:', err);
    res.status(500).json({ success: false, error: 'Could not update record.' });
  }
});

// Batch import — adds records, never deletes anything
const importing = new Set();   // user ids with an import running (one at a time, so a few big uploads can't fill the server's memory)
// The page sends 5,000 rows per request, so a 125,000-record file is 25 requests. 40 per 15
// minutes leaves room for that and for a retry without letting a script hammer the route.
const importsPerAccount = makeCounter(40, 15 * 60 * 1000);
const IMPORT_TIMEOUT_MS = Number(process.env.IMPORT_TIMEOUT_MS) || 5 * 60 * 1000;
function oneImportAtATime(req, res, next) {
  const uid = req.user.id;
  if (importing.has(uid)) return res.status(429).json({ success: false, error: 'An import is already running. Please wait for it to finish.' });
  if (!importsPerAccount(uid)) return res.status(429).json({ success: false, error: 'Too many imports. Please wait a few minutes and try again.' });
  importing.add(uid);
  // Bound how long one request can hold the slot and the parsed JSON. The database transaction
  // still finishes or rolls back on its own; repeating the import is safe because record_uuid
  // clashes are skipped.
  const timer = setTimeout(() => {
    if (!res.headersSent) res.status(503).json({ success: false, error: 'The import is taking too long. Check what was added before trying again.' });
  }, IMPORT_TIMEOUT_MS);
  timer.unref();
  const release = () => { clearTimeout(timer); importing.delete(uid); };
  res.on('finish', release);
  res.on('close', release);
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
      // as already-present rather than duplicated. Two rows in the upload with the same
      // record_uuid are collapsed below; look-alike rows without one are kept, because two
      // records that share a species, date and place can be separate sightings.
      const requested = r && typeof r === 'object' ? (r.record_uuid || r.requestId) : null;
      row.record_uuid = (typeof requested === 'string' && UUID_RE.test(requested))
        ? requested : crypto.randomUUID();
      return row;
    });
    // Only an identical record_uuid is a duplicate. Two records that merely look alike (same
    // species, date and place, but caught on separate occasions) are separate records, so they
    // must never be merged here: doing that once turned a 25,000-record import into 40.
    const seen = new Set();
    let skipped = 0;
    const rows = [];
    submitted.forEach(row => {
      const key = String(row.record_uuid).toLowerCase();
      if (seen.has(key)) { skipped++; return; }
      seen.add(key);
      rows.push(row);
    });
    // One database transaction for the whole request: either every new row is stored or
    // none is, so a crash or a bad row can never leave a half-saved import that the
    // browser would report as complete. Repeating the same request is safe because
    // record_uuid is unique and clashes are skipped, not duplicated.
    // A very large chunk can outrun the database's statement timeout. Rather than fail the whole
    // import, halve the chunk and save both halves: each half is still one transaction, and
    // record_uuid makes a repeat safe. This is why a 125,000-record upload no longer dies.
    const store = async batch => {
      const { data: stored, error } = await dataDb.rpc('import_records', {
        p_user_id: req.user.id,
        p_actor_id: req.user.id,
        p_rows: batch
      });
      if (!error) return Number(stored) || 0;
      const timeout = error.code === '57014' || /statement timeout/i.test(error.message || '');
      if (!timeout || batch.length <= 500) throw error;
      const half = Math.ceil(batch.length / 2);
      const first = await store(batch.slice(0, half));
      const second = await store(batch.slice(half));
      return first + second;
    };
    let saved = 0;
    if (rows.length) saved = await store(rows);
    dropLoadCache(req.user.id);
    res.json({ success: true, saved, skipped: skipped + (rows.length - saved) });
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
  console.log(`ABH (taxon-list format): ${list.length} species entries, ` +
              `${linkedEnglish} with a vernacular name, ${list.filter(e => e.code).length} with a code`);
  if (!linkedEnglish) {
    const sampleOf = f => recs.filter(f).slice(0, 2).map(r => r.raw.join(' | '));
    console.warn('ABH: no vernacular names could be linked. Sample English rows:', JSON.stringify(sampleOf(isEnglish)));
    console.warn('ABH: sample Latin rows:', JSON.stringify(sampleOf(isLatin)));
  }
  return list;
}

let abhList = [];   // [{ taxon, vernacular, code, ... }]
// Lower-case copies of the names searched on every keystroke, worked out once when the list
// loads rather than on each request. Non-enumerable so they never end up in API replies.
function indexAbh(list) {
  for (const r of list) {
    for (const field of ['taxon', 'vernacular', 'code']) {
      Object.defineProperty(r, '_' + field + 'Lower', {
        value: String(r[field] || '').toLowerCase(), enumerable: false, writable: true, configurable: true
      });
    }
  }
  return list;
}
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
      abhList = indexAbh(parseRecorderFormat(rows.slice(hi + 1), lower));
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
    abhList = indexAbh(rows.slice(hi + 1).map(r => ({
      taxon: iTaxon !== -1 ? cell(r, iTaxon) : `${cell(r, iGenus)} ${cell(r, iEpithet)}`.trim(),
      vernacular: cell(r, iVern),
      code: cell(r, iCode)
    })).filter(r => r.taxon));

    console.log(`ABH checklist loaded: ${abhList.length} taxa, ${abhList.filter(r => r.vernacular).length} with a vernacular name, ${abhList.filter(r => r.code).length} with a code`);
    if (iVern === -1) console.warn('ABH: no vernacular-name column found - set ABH_COL_VERNACULAR in .env to its exact header.');
    if (iCode === -1) console.warn('ABH: no code column found - set ABH_COL_CODE in .env to its exact header.');
  } catch (err) {
    console.error('Could not load ABH checklist:', err.message);
    abhList = [];
  }
}
loadAbhList();

// The shared taxon reference in the database is the source /api/species-search prefers, so load
// the in-memory list from it as well and keep the CSV as the fallback for a database that has
// not been seeded yet or is unreachable. Otherwise the All Records name filter (/api/taxa-match)
// and the add-record suggestions could disagree about a name when the CSV is missing or older.
async function loadTaxaFromDb() {
  try {
    const PAGE = 1000;
    const fetchAll = async (table, select) => {
      const rows = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await dataDb.from(table).select(select)
          .order('id', { ascending: true }).range(from, from + PAGE - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < PAGE) break;
      }
      return rows;
    };
    const taxa = await fetchAll('taxa', 'id,taxon_key,scientific_name,vernacular,code');
    if (!taxa.length) return;
    const names = await fetchAll('taxon_names', 'taxon_id,name,kind');
    const list = taxa.map(t => ({
      taxon: t.scientific_name,
      vernacular: t.vernacular || '',
      code: t.code || '',
      taxonId: t.taxon_key || '',
      taxonListItemKey: '',
      synonyms: []
    }));
    const byId = new Map(taxa.map((t, i) => [String(t.id), list[i]]));
    for (const n of names) {
      const row = byId.get(String(n.taxon_id));
      if (!row || !n.name) continue;
      if (n.kind === 'synonym') { if (!row.synonyms.includes(n.name)) row.synonyms.push(n.name); }
      else if (n.kind === 'vernacular' && !row.vernacular) row.vernacular = n.name;
    }
    abhList = indexAbh(list);
    console.log(`Taxon reference loaded from the database: ${abhList.length} taxa`);
  } catch (err) {
    console.warn('Taxon reference could not be loaded from the database; keeping the checklist file:', err.message);
  }
}
loadTaxaFromDb();

function searchAbh(q, limit) {
  const lq = q.toLowerCase();
  const scored = [];
  for (const r of abhList) {
    const t = r._taxonLower ?? r.taxon.toLowerCase();
    const v = r._vernacularLower ?? String(r.vernacular || '').toLowerCase();
    const c = r._codeLower ?? String(r.code || '').toLowerCase();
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

// Same lookup against the shared reference list (see supabase/migrations/20261214110000).
// Returns the same shape as searchAbh so the route does not care where a hit came from.
// Throws on a database problem: the caller falls back to the in-memory checklist.
async function searchTaxaDb(q, limit) {
  const { data, error } = await dataDb.rpc('search_taxa', { p_query: q, p_limit: limit });
  if (error) throw new Error(error.message);
  return (data || []).map(r => ({
    taxon: r.scientific_name,
    vernacular: r.vernacular || '',
    code: r.code || '',
    taxonId: r.taxon_key || '',
    taxonListItemKey: '',
    matchedSynonym: r.matched_kind === 'synonym' ? r.matched_name : '',
    matchedKind: r.matched_kind || '',
    synonyms: []
  }));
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
// Suggestions are shared reference data (checklist names and NBN's public list), never
// account data, so the finished list is kept for a few minutes. A repeated query then costs
// one auth check and nothing else.
const speciesCache = new Map();           // "group|query" -> { time, data }
const SPECIES_CACHE_MS = 10 * 60 * 1000;

app.get('/api/species-search', requireAuth, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2 || q.length > 80) return res.json([]);

  const group = GROUPS.includes(req.query.group) ? req.query.group : 'Moths';
  const cacheKey = group + '|' + q.toLowerCase();
  const cached = speciesCache.get(cacheKey);
  if (cached && Date.now() - cached.time < SPECIES_CACHE_MS) return res.json(cached.data);

  // NBN runs alongside the local checklist. When the local checklist has answers they are
  // returned without waiting for NBN; NBN's extra names are merged only if its answer is
  // already cached, otherwise the background lookup just warms that cache for next time.
  // With no local results (other groups, or a name not on the checklist) NBN is the only
  // source, so that case still waits for it.
  const nbnKey = (group !== 'Moths' ? group + '|' : '') + q.toLowerCase();
  const nbnPromise = searchNbn(q, group).catch(err => {
    console.error('NBN Atlas lookup failed (continuing with ABH only):', err.message);
    return [];
  });
  let abh = [];
  if (group === 'Moths') {
    // The reference list is the source of truth; the CSV is only a fallback for a database
    // that has not been seeded yet or is unreachable.
    try {
      abh = await searchTaxaDb(q, 20);
    } catch (err) {
      console.error('taxa search failed (using the CSV checklist):', err.message);
    }
    if (!abh.length) abh = searchAbh(q, 20);
  }
  let nbn = [];
  if (!abh.length) {
    nbn = await nbnPromise;
  } else {
    const hit = nbnCache.get(nbnKey);
    if (hit && Date.now() - hit.time < NBN_CACHE_MS) nbn = hit.data || [];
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
  // Names already covered, so the NBN list cannot add the same species under a synonym.
  const have = new Set(out.flatMap(o => [o.taxon, o.matchedSynonym]).filter(Boolean).map(n => n.toLowerCase()));
  for (const r of abhList) for (const s of r.synonyms || []) have.add(s.toLowerCase());
  for (const n of nbn) {
    if (out.length >= 20) break;
    if (have.has(n.taxon.toLowerCase())) continue;
    out.push({
      taxon: n.taxon, vernacular: n.vernacular, code: '',
      license: n.license, dataProviderName: n.dataProviderName,
      source: attributionText(n.dataProviderName)
    });
  }
  speciesCache.set(cacheKey, { time: Date.now(), data: out });
  if (speciesCache.size > 500) speciesCache.delete(speciesCache.keys().next().value);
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
    const t = r._taxonLower ?? r.taxon.toLowerCase();
    const v = r._vernacularLower ?? String(r.vernacular || '').toLowerCase();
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
  if (!/^(1|true)$/i.test(process.env.ENABLE_DATA_RETENTION || '')) {
    if (IS_PROD) console.warn('NOTE: ENABLE_DATA_RETENTION is not set, so old session and audit rows are never purged. Set ENABLE_DATA_RETENTION=1 in .env.');
    return;
  }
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