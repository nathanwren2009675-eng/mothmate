// Takes screenshots of every screen in light and dark, and lists text with too little contrast.
// usage: CHROME_PATH=... node test/shots.js [outdir]
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const PUB = path.join(__dirname, '..', 'public'), OUT = process.argv[2] || '/tmp/shots';
fs.mkdirSync(OUT, { recursive: true });
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const sites = ['Back garden, Ware', 'Allotment', 'Minsmere'];
const db = Array.from({ length: 14 }, (_, i) => ({ id: i + 1, code: '73.' + (100 + i), taxon: ['Noctua pronuba', 'Agrotis exclamationis', 'Xestia c-nigrum', 'Autographa gamma'][i % 4], common: ['Large Yellow Underwing', "Heart and Dart", 'Setaceous Hebrew Character', 'Silver Y'][i % 4], location: sites[i % 3], grid_reference: 'TL 3 1', vice_county: 'Hertfordshire', quantity: (i % 5) + 1, stage: 'Adult', status: 'Not recorded', sex: 'Not Recorded', date: `2025-0${(i % 9) + 1}-1${i % 9}`, recorder: 'A Recorder', determiner: 'A Recorder', method: 'MV light trap', reference: '', comment: i % 3 ? '' : 'Came to light at 23:10', source: '', record_group: i === 5 ? 'Plants' : 'Moths' }));
const fern = { preset: 'fern', primary: '#052e15', secondary: '#9cf2bc', tertiary: '#ffffff', accent: '#dff55a' };
let shotTheme = 'light';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const json = (o, c = 200) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/api/load') return json(db);
  if (u.pathname === '/api/themes') return json({ themes: [], active: { mode: shotTheme, preset: 'fern', themeId: null } });
  if (u.pathname.startsWith('/api/')) return json({}, 404);
  let p = u.pathname === '/' ? '/index.html' : u.pathname; if (p === '/privacy' || p === '/terms') p += '.html';
  const f = path.join(PUB, p); if (!f.startsWith(PUB) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'text/plain', 'Cache-Control': 'no-cache' }); res.end(fs.readFileSync(f));
});
const scan = () => {   // contrast of every piece of visible text against the colour behind it
  const parse = s => { const m = s.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number); return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1]; };
  const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(c[0]) + .7152 * f(c[1]) + .0722 * f(c[2]); };
  const over = (top, bot) => [top[0] * top[3] + bot[0] * (1 - top[3]), top[1] * top[3] + bot[1] * (1 - top[3]), top[2] * top[3] + bot[2] * (1 - top[3]), 1];
  const bgOf = el => { const stack = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c[3] > 0) { stack.push(c); if (c[3] >= 1) break; } } let b = [255, 255, 255, 1]; if (getComputedStyle(document.documentElement).colorScheme.includes('dark')) b = [20, 20, 20, 1]; for (const c of stack.reverse()) b = over(c, b); return b; };
  const bad = [];
  for (const el of document.querySelectorAll('body *')) {
    const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
    if (el.matches('input[type=checkbox],input[type=radio],input[type=file]')) continue;
    const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) || (el.matches('input,textarea,select') && (el.value || el.placeholder));
    if (!own) continue; const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2 || el.closest('[hidden]')) continue;
    let fg = parse(cs.color); if (el.matches('input,textarea') && !el.value && el.placeholder) fg = parse(getComputedStyle(el, '::placeholder').color) || fg;
    if (!fg) continue; const bg = bgOf(el); fg = over(fg, bg);
    const L1 = lum(fg) + .05, L2 = lum(bg) + .05, ratio = Math.max(L1, L2) / Math.min(L1, L2);
    const big = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.66 && +cs.fontWeight >= 700);
    if (ratio < (big ? 3 : 4.5)) bad.push({ el: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : ''), text: (el.textContent || el.placeholder || '').trim().slice(0, 28), ratio: +ratio.toFixed(2), fg: cs.color, bg: `rgb(${bg.slice(0, 3).map(Math.round)})` });
  }
  return bad;
};
(async () => {
  await new Promise(r => server.listen(0, r)); const base = 'http://localhost:' + server.address().port;
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const auth = { access_token: 'a', refresh_token: 'r', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: 'u1', email: 'me@example.com', username: 'me', role: 'admin' } };
  const report = {};
  for (const theme of ['light', 'dark']) {
    shotTheme = theme;
    for (const signedIn of [false, true]) {
      // Signed in: the account's own first-paint copy plus the server answer. Signed out:
      // the page shows the default (Match my device, Fern), so a dark device gives dark.
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: signedIn ? 'light' : theme });
      await ctx.addInitScript(([a, t, si, pal]) => {
        try {
          if (!si) return;
          localStorage.setItem('mothmate.auth', JSON.stringify(a));
          localStorage.setItem('mothmate.u.' + a.user.id + '.themeCache', JSON.stringify({ mode: t, palette: pal }));
        } catch {}
      }, [auth, theme, signedIn, fern]);
      const page = await ctx.newPage(); await page.goto(base + '/'); await page.waitForTimeout(500);
      const shots = signedIn ? [['dashboard', '#btnDashboard'], ['add', '#btnAdd'], ['all', '#btnAll'], ['import', '#btnImport'], ['admin', '#btnAdmin'], ['settings', '#btnSettings'], ['lists', '#btnManagePresets'], ['species', '#btnSpecies']] : [['signin', null]];
      for (const [name, btn] of shots) {
        if (btn) {
          if (btn === '#btnSettings' || btn === '#btnAdmin' || btn === '#btnManagePresets' || btn === '#btnSpecies') await page.click('#btnMenuToggle');
          await page.click(btn); await page.waitForTimeout(350);
        }
        await page.screenshot({ path: `${OUT}/${theme}-${name}.png`, fullPage: true });
        report[`${theme}/${name}`] = await page.evaluate(scan);
      }
      if (signedIn) {
        await page.click('#btnAll'); await page.locator('.row-del').first().click(); await page.waitForSelector('#confirmOk'); await page.waitForTimeout(250);
        await page.screenshot({ path: `${OUT}/${theme}-modal.png` }); report[`${theme}/modal`] = await page.evaluate(scan); await page.click('#confirmCancel');
        await page.evaluate(() => { toast('3 records deleted.', { actionLabel: 'Undo', onAction() {}, timeout: 0 }); toast('Could not save: network down', { type: 'error', timeout: 0 }); toast('Records restored.', { type: 'success', timeout: 0 }); });
        await page.waitForTimeout(300); await page.screenshot({ path: `${OUT}/${theme}-toasts.png` }); report[`${theme}/toasts`] = await page.evaluate(scan);
        await page.click('#btnAdd'); await page.locator('.lock-btn').nth(2).click(); await page.locator('.lock-btn').nth(5).click(); await page.waitForTimeout(250); await page.screenshot({ path: `${OUT}/${theme}-locked.png` }); report[`${theme}/locked`] = await page.evaluate(scan);
        await page.locator('input[name="taxon"]').first().focus(); await page.keyboard.type('noc'); await page.waitForTimeout(500);
        await page.screenshot({ path: `${OUT}/${theme}-suggest.png` });
      }
      await ctx.close();
    }
    const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
    await ctx.addInitScript(([a, t, pal]) => {
      try {
        localStorage.setItem('mothmate.auth', JSON.stringify(a));
        localStorage.setItem('mothmate.u.' + a.user.id + '.themeCache', JSON.stringify({ mode: t, palette: pal }));
      } catch {}
    }, [auth, theme, fern]);
    const page = await ctx.newPage(); await page.goto(base + '/privacy'); await page.screenshot({ path: `${OUT}/${theme}-privacy.png` }); report[`${theme}/privacy`] = await page.evaluate(scan); await ctx.close();
  }
  await browser.close(); server.close();
  let contrastFailures = 0;
  for (const k of Object.keys(report)) {
    const rows = report[k]; console.log(`${k}: ${rows.length} low-contrast text items`);
    contrastFailures += rows.length;
  }
  fs.writeFileSync(OUT + '/contrast.json', JSON.stringify(report, null, 1));
  if (contrastFailures) process.exitCode = 1;
})().catch(e => { console.error('CRASH', e); process.exit(1); });
