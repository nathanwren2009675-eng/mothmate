// Chooses the light or dark look and the colour palette before the page is drawn, so there is
// no flash of the wrong one. Kept as its own small file because the page's security rules do
// not allow inline scripts.
//
// Three colour roles, as the brief asks:
//   Primary   - the header bar and the important interface elements (buttons, table heads)
//   Secondary - the main page background
//   Tertiary  - cards, panels and floating bubbles
// Everything else (inks, lines, washes, button fills) is derived from those three in OKLCH,
// which keeps a palette perceptually even instead of letting mid-tones go muddy.
//
// The look belongs to the signed-in account and lives on the server; app.js loads it and
// hands it here with mmTheme.setState(). This file keeps only a first-paint copy under the
// same account's own key so a reload does not flash the wrong colours. Two accounts in one
// browser never share it, and a signed-out page always shows the default (Match my device,
// Fern).
(function () {
  var root = document.documentElement;
  var THEME_CACHE = '.themeCache';
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  // ---------- colour maths -------------------------------------------------------------
  var clamp = function (v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; };
  function srgbToLinear(c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function linearToSrgb(c) { return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055; }
  function hexToRgb(hex) {
    var h = String(hex).replace('#', '');
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
  }
  function rgbToHex(rgb) {
    return '#' + rgb.map(function (v) {
      var n = Math.round(clamp(v, 0, 1) * 255).toString(16);
      return n.length === 1 ? '0' + n : n;
    }).join('');
  }
  // sRGB -> OKLab (Björn Ottosson's published matrices)
  function rgbToOklab(rgb) {
    var r = srgbToLinear(rgb[0]), g = srgbToLinear(rgb[1]), b = srgbToLinear(rgb[2]);
    var l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    var m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    var s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
    ];
  }
  function oklabToRgb(lab) {
    var l = lab[0] + 0.3963377774 * lab[1] + 0.2158037573 * lab[2];
    var m = lab[0] - 0.1055613458 * lab[1] - 0.0638541728 * lab[2];
    var s = lab[0] - 0.0894841775 * lab[1] - 1.2914855480 * lab[2];
    l = l * l * l; m = m * m * m; s = s * s * s;
    return [
      linearToSrgb(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
      linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
      linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)
    ];
  }
  function hexToOklch(hex) {
    var lab = rgbToOklab(hexToRgb(hex));
    var c = Math.sqrt(lab[1] * lab[1] + lab[2] * lab[2]);
    var h = Math.atan2(lab[2], lab[1]) * 180 / Math.PI;
    return { l: lab[0], c: c, h: h < 0 ? h + 360 : h };
  }
  function oklchToHex(l, c, h) {
    var rad = h * Math.PI / 180;
    // Reduce chroma rather than letting the maths push a channel out of gamut, which would clip
    // to a flat colour and make a palette band uncontrollably.
    for (var i = 0; i < 24; i++) {
      var rgb = oklabToRgb([l, c * Math.cos(rad), c * Math.sin(rad)]);
      if (rgb.every(function (v) { return v >= -0.001 && v <= 1.001; })) return rgbToHex(rgb);
      c *= 0.92;
    }
    return rgbToHex(oklabToRgb([l, 0, 0]));
  }
  function luminance(hex) {
    var rgb = hexToRgb(hex);
    return 0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2]);
  }
  function contrast(a, b) {
    var x = luminance(a), y = luminance(b);
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
  }
  // Nudge a text colour lighter or darker until it clears the target ratio against its backdrop.
  // This is how a custom palette is stopped from producing unreadable text.
  function readable(text, backdrop, target) {
    var goal = target || 4.5;
    if (contrast(text, backdrop) >= goal) return text;
    var c = hexToOklch(text);
    var bgLum = luminance(backdrop) > 0.18;
    var step = bgLum ? -0.02 : 0.02;
    var best = text;
    for (var i = 0; i < 60; i++) {
      c.l = clamp(c.l + step, 0, 1);
      best = oklchToHex(c.l, c.c, c.h);
      if (contrast(best, backdrop) >= goal) return best;
      if (c.l <= 0.01 || c.l >= 0.99) break;
    }
    return bgLum ? '#000000' : '#ffffff';
  }
  function rgba(hex, alpha) {
    var rgb = hexToRgb(hex);
    return 'rgba(' + Math.round(rgb[0] * 255) + ',' + Math.round(rgb[1] * 255) + ',' + Math.round(rgb[2] * 255) + ',' + alpha + ')';
  }

  // ---------- building from one main colour ---------------------------------------------
  // The golden angle, 360 / phi^2 (about 137.5 degrees), steps a hue round the colour wheel to a
  // place far from where it started without being a plain opposite. The main colour is kept as
  // picked (the header bar); the page background and the accent take the next two steps, pulled
  // into a pale band and a bright band so they read as a soft surface and a clear highlight.
  // A grey, black or white has no hue to step, so the result stays neutral.
  var GOLDEN_ANGLE = 137.50776405;
  function buildFromPrimary(primaryHex) {
    var hex = /^#[0-9a-f]{6}$/i;
    if (!hex.test(String(primaryHex))) return null;
    var P = hexToOklch(primaryHex);
    return {
      primary: String(primaryHex).toLowerCase(),
      secondary: oklchToHex(0.93, Math.min(P.c * 0.35, 0.05), P.h + GOLDEN_ANGLE),
      tertiary: oklchToHex(0.985, Math.min(P.c * 0.15, 0.015), P.h),
      accent: oklchToHex(0.84, Math.min(P.c * 0.9, 0.14), P.h + 2 * GOLDEN_ANGLE)
    };
  }

  // ---------- presets ------------------------------------------------------------------
  // Each preset is three seed colours in OKLCH. "Fern" is MothMate's own green, kept exactly so
  // the default look is unchanged.
  var PRESETS = {
    fern:   { label: 'Fern',   primary: '#052e15', secondary: '#9cf2bc', tertiary: '#ffffff', accent: '#dff55a',
              // The palette MothMate already shipped, kept value for value so the default look does
              // not move when the theme engine takes over.
              ramp: {
                light: { '--green-dark': '#052e15', '--green-mid': '#0a4022', '--green-main': '#0c552d',
                  '--green-light': '#10753f', '--green-bright': '#159650', '--green-pale': '#a9e3bb',
                  '--green-soft': '#267a4b', '--green-line': '#b8f0d0', '--green-wash': '#d4f8e4' },
                dark: { '--green-dark': '#d4f4e1', '--green-mid': '#caf2dc', '--green-main': '#a8e4c3',
                  '--green-light': '#6ecf93', '--green-bright': '#1fae5c', '--green-pale': '#6ecf93',
                  '--green-soft': '#a8e4c3', '--green-line': '#2e523f', '--green-wash': '#1c2920',
                  '--dark-ink': '#d4f4e1', '--dark-ink-2': '#caf2dc', '--dark-ink-3': '#a8e4c3',
                  '--dark-field': '#1c2920', '--dark-bg-2': '#15271d', '--dark-line': '#2e523f',
                  '--dark-line-2': '#254231', '--dark-line-3': '#284631', '--dark-accent-line': '#6ecf93',
                  '--dark-focus': '#6ecf99', '--dark-lock': '#adca72', '--dark-btn': '#14803f' }
              } },
    slate:  { label: 'Slate',  primary: '#1f2b3a', secondary: '#d7e2ee', tertiary: '#ffffff', accent: '#9fd0ff' },
    orchid: { label: 'Orchid', primary: '#2f1f42', secondary: '#e7dcf4', tertiary: '#ffffff', accent: '#e0b3ff' },
    ember:  { label: 'Ember',  primary: '#3d2113', secondary: '#f5e2d2', tertiary: '#ffffff', accent: '#ffc37a' },
    ocean:  { label: 'Ocean',  primary: '#042f33', secondary: '#bdeee9', tertiary: '#ffffff', accent: '#8fe3d6' },
    mono:   { label: 'Ink',    primary: '#1c1c1e', secondary: '#e6e6e8', tertiary: '#ffffff', accent: '#d8d8dc' }
  };

  var DEFAULT_PALETTE = { preset: 'fern', primary: PRESETS.fern.primary, secondary: PRESETS.fern.secondary,
    tertiary: PRESETS.fern.tertiary, accent: PRESETS.fern.accent };

  // ---------- the account's current look ----------------------------------------------
  var DEFAULT_MODE = 'auto';
  function authUserId() {
    try {
      var a = JSON.parse(localStorage.getItem('mothmate.auth') || 'null');
      return a && a.user && typeof a.user.id === 'string' ? a.user.id : '';
    } catch (e) { return ''; }
  }
  function cacheKey() {
    var id = authUserId();
    return id ? 'mothmate.u.' + id + THEME_CACHE : '';
  }
  function validPalette(raw) {
    var hex = /^#[0-9a-f]{6}$/i;
    if (!raw || typeof raw !== 'object') return DEFAULT_PALETTE;
    return {
      preset: typeof raw.preset === 'string' ? raw.preset : 'custom',
      primary: hex.test(raw.primary) ? raw.primary : DEFAULT_PALETTE.primary,
      secondary: hex.test(raw.secondary) ? raw.secondary : DEFAULT_PALETTE.secondary,
      tertiary: hex.test(raw.tertiary) ? raw.tertiary : DEFAULT_PALETTE.tertiary,
      accent: hex.test(raw.accent) ? raw.accent : DEFAULT_PALETTE.accent
    };
  }
  function validMode(v) { return v === 'light' || v === 'dark' ? v : DEFAULT_MODE; }
  function cachedState() {
    var key = cacheKey();
    if (!key) return { mode: DEFAULT_MODE, palette: DEFAULT_PALETTE };
    try {
      var raw = JSON.parse(localStorage.getItem(key) || 'null');
      if (!raw) return { mode: DEFAULT_MODE, palette: DEFAULT_PALETTE };
      return { mode: validMode(raw.mode), palette: validPalette(raw.palette) };
    } catch (e) { return { mode: DEFAULT_MODE, palette: DEFAULT_PALETTE }; }
  }
  var state = cachedState();
  function saveCache() {
    var key = cacheKey();
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(state)); } catch (e) {}
  }
  function palette() { return state.palette; }

  // ---------- turning three seeds into every colour the page uses -------------------------
  function tokens(p, dark) {
    var P = hexToOklch(p.primary), S = hexToOklch(p.secondary), T = hexToOklch(p.tertiary), A = hexToOklch(p.accent);
    var t = {};
    var at = function (seed, l, cScale, keepHue) {
      return oklchToHex(clamp(l, 0, 1), seed.c * (cScale === undefined ? 1 : cScale), keepHue === false ? 0 : seed.h);
    };
    if (!dark) {
      t['--header-bg'] = p.primary;
      t['--bg-main'] = p.secondary;
      t['--green-dark'] = readable(at(P, Math.min(0.26, P.l + 0.02), 1.05), p.tertiary, 7);   // ink on light surfaces
      t['--green-mid'] = readable(at(P, 0.34, 0.95), p.tertiary, 4.5);
      t['--green-main'] = at(P, 0.38, 1);
      t['--green-light'] = at(P, 0.47, 0.95);
      t['--green-bright'] = at(P, 0.56, 0.9);
      t['--green-pale'] = at(P, 0.82, 0.55);
      t['--green-soft'] = readable(at(P, 0.48, 0.75), p.tertiary, 4.5);
      t['--green-line'] = at(P, 0.90, 0.45);
      t['--green-wash'] = at(P, 0.95, 0.55);
      t['--lime'] = p.accent;
      t['--sheet'] = rgba(p.tertiary, 0.78);
      t['--sheet-solid'] = p.tertiary;
      t['--sheet-line'] = rgba(at(P, 0.80, 0.55), 0.55);
      t['--field'] = p.tertiary;
      t['--shadow'] = rgba(p.primary, 0.25);
      t['--on-primary'] = readable(p.tertiary === '#ffffff' ? '#ffffff' : at(T, 0.99, 0.2), p.primary, 4.5);
      t['--on-accent'] = readable(at(P, 0.22, 1), p.accent, 4.5);
      t['--accent-wash'] = at(A, 0.96, 0.5);

    } else {
      // Dark mode: surfaces are neutral grey so no theme inherits another theme's tint (a
      // black or grey palette stays grey, never green). The header, buttons, control
      // outlines, focus ring and text accents follow the palette's own hue, and grey or
      // black seeds give greys. Fern keeps its shipped green ramp below.
      var fern = p.preset === 'fern';
      var surf = function (seed, l, cScale) { return fern ? at(seed, l, cScale) : oklchToHex(clamp(l, 0, 1), 0, 0); };
      var sheet = surf(T, 0.21, 0.35);
      t['--header-bg'] = at(P, 0.20, 1.1);
      t['--bg-main'] = fern ? oklchToHex(0.23, Math.min(S.c * 0.45, 0.035), S.h) : oklchToHex(0.23, 0, 0);
      t['--green-dark'] = readable(at(P, 0.94, 0.25), sheet, 7);   // main text
      t['--green-mid'] = readable(at(P, 0.84, 0.3), sheet, 4.5);
      t['--green-main'] = at(P, 0.72, 0.7);
      t['--green-light'] = at(P, 0.76, 0.6);
      t['--green-bright'] = at(P, 0.66, 0.7);
      t['--green-pale'] = at(P, 0.44, 0.5);
      t['--green-soft'] = readable(at(P, 0.78, 0.45), sheet, 4.5);
      t['--green-line'] = at(P, 0.34, 0.4);
      t['--green-wash'] = at(P, 0.26, 0.35);
      t['--lime'] = at(A, Math.max(A.l, 0.82), 0.9);
      t['--sheet'] = rgba(sheet, 0.78);
      t['--sheet-solid'] = sheet;
      t['--sheet-line'] = rgba(surf(P, 0.38, 0.4), 0.55);
      t['--field'] = surf(T, 0.24, 0.4);
      t['--shadow'] = 'rgba(0,0,0,0.45)';
      t['--on-primary'] = readable('#ffffff', at(P, 0.20, 1.1), 4.5);
      t['--on-accent'] = readable(at(P, 0.18, 1), at(A, Math.max(A.l, 0.82), 0.9), 4.5);
      t['--dark-ink'] = readable(at(P, 0.94, 0.25), sheet, 7);
      t['--dark-ink-2'] = readable(at(P, 0.86, 0.3), sheet, 4.5);
      t['--dark-ink-3'] = readable(at(P, 0.78, 0.4), sheet, 4.5);
      t['--dark-field'] = surf(T, 0.24, 0.4);
      t['--dark-bg-2'] = surf(T, 0.18, 0.35);
      t['--dark-line'] = surf(P, 0.36, 0.4);
      t['--dark-line-2'] = surf(P, 0.31, 0.4);
      t['--dark-line-3'] = surf(P, 0.33, 0.4);
      t['--dark-accent-line'] = readable(at(P, 0.70, 0.6), sheet, 3);
      t['--dark-focus'] = readable(at(P, 0.74, 0.6), sheet, 3);
      t['--dark-lock'] = at(A, 0.80, 0.7);
      t['--dark-btn'] = at(P, 0.48, 0.9);
      t['--accent-wash'] = at(A, 0.30, 0.4);
    }
    var presetRamp = PRESETS[p.preset] && PRESETS[p.preset].ramp;
    var ramp = (p.ramp || presetRamp) && (p.ramp || presetRamp)[dark ? 'dark' : 'light'];
    if (ramp) Object.keys(ramp).forEach(function (k) { t[k] = ramp[k]; });
    // Form controls have their own pair, worked out after any preset ramp so a preset cannot leave
    // a dropdown with the wrong border or an unreadable fill.
    t['--control-bg'] = dark ? t['--dark-field'] : t['--sheet-solid'];
    t['--control-line'] = dark ? t['--dark-accent-line'] : t['--green-dark'];
    // Semantic colours keep their meaning whatever the brand hue: red is red.
    var dangerH = 27, warnH = 85, infoH = 250;
    if (!dark) {
      t['--danger'] = readable(oklchToHex(0.45, 0.16, dangerH), p.tertiary, 4.5);
      t['--danger-strong'] = oklchToHex(0.38, 0.17, dangerH);
      t['--danger-bg'] = oklchToHex(0.955, 0.03, dangerH);
      t['--danger-line'] = oklchToHex(0.75, 0.07, dangerH);
      t['--warn'] = readable(oklchToHex(0.42, 0.10, warnH), p.tertiary, 4.5);
      t['--warn-bg'] = oklchToHex(0.96, 0.05, warnH);
      t['--warn-line'] = oklchToHex(0.78, 0.10, warnH);
      t['--info'] = oklchToHex(0.42, 0.11, infoH);
      t['--info-bg'] = oklchToHex(0.96, 0.02, infoH);
    } else {
      t['--danger'] = oklchToHex(0.72, 0.13, dangerH);
      t['--danger-strong'] = oklchToHex(0.80, 0.12, dangerH);
      t['--danger-bg'] = oklchToHex(0.24, 0.05, dangerH);
      t['--danger-line'] = oklchToHex(0.38, 0.08, dangerH);
      t['--warn'] = oklchToHex(0.84, 0.10, warnH);
      t['--warn-bg'] = oklchToHex(0.25, 0.05, warnH);
      t['--warn-line'] = oklchToHex(0.42, 0.08, warnH);
      t['--info'] = oklchToHex(0.80, 0.09, infoH);
      t['--info-bg'] = oklchToHex(0.24, 0.03, infoH);
    }
    // Solid fills that carry white text. In dark mode a text colour would be far too light.
    t['--fill-strong'] = dark ? t['--dark-btn'] : t['--green-main'];
    t['--fill-soft'] = dark ? t['--dark-btn'] : t['--green-soft'];
    t['--danger-fill'] = dark ? oklchToHex(0.45, 0.14, 27) : t['--danger'];
    t['--on-fill'] = '#ffffff';
    return t;
  }

  // A report the Settings page can show: which pairings are safe and which had to be nudged.
  function audit(p, dark) {
    var t = tokens(p, dark);
    var sheet = t['--sheet-solid'];
    var checks = [
      ['Body text on a card', t['--green-dark'], sheet, 4.5],
      ['Secondary text on a card', t['--green-mid'], sheet, 4.5],
      ['Soft text on a card', t['--green-soft'], sheet, 4.5],
      ['Text on the header bar', t['--on-primary'], t['--header-bg'], 4.5],
      ['Text on an accent button', t['--on-accent'], t['--lime'], 4.5],
      ['Error text on a card', t['--danger'], sheet, 4.5]
    ];
    var worst = 21, failed = [];
    checks.forEach(function (c) {
      var ratio = Math.round(contrast(c[1], c[2]) * 100) / 100;
      if (ratio < worst) worst = ratio;
      if (ratio < c[3]) failed.push(c[0] + ' (' + ratio + ':1)');
    });
    return { worst: Math.round(worst * 100) / 100, failed: failed, ok: failed.length === 0 };
  }

  // ---------- applying it --------------------------------------------------------------
  function themePref() { return state.mode; }
  function isDark() { var p = state.mode; return p === 'dark' || (p === 'auto' && !!mq && mq.matches); }

  function apply() {
    var dark = isDark();
    var p = palette();
    var t;
    try { t = tokens(p, dark); } catch (e) { t = tokens(DEFAULT_PALETTE, dark); }
    // Set the colours before the attribute: anything that reacts to data-theme changing
    // (a stylesheet, a test, the browser painting) then never sees old colours in the new mode.
    Object.keys(t).forEach(function (k) { root.style.setProperty(k, t[k]); });
    root.style.colorScheme = dark ? 'dark' : 'light';
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', t['--header-bg']);
  }

  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
  // Signing in, out or as someone else in another tab changes which account's copy applies.
  // Go back to the defaults rather than keep showing colours that are not ours.
  window.addEventListener('storage', function (e) {
    if (e.key === 'mothmate.auth' || (e.key && e.key.indexOf('mothmate.u.') === 0 && e.key.slice(-THEME_CACHE.length) === THEME_CACHE)) {
      state = cachedState();
      apply();
    }
  });

  window.mmTheme = {
    get: themePref,
    isDark: isDark,
    apply: apply,
    presets: PRESETS,
    palette: palette,
    // The account's saved look, from the server or from the settings controls.
    setState: function (next) {
      next = next || {};
      state = { mode: validMode(next.mode), palette: validPalette(next.palette) };
      saveCache();
      apply();
    },
    setMode: function (v) {
      state = { mode: validMode(v), palette: state.palette };
      saveCache();
      apply();
    },
    audit: function () { return audit(palette(), isDark()); },
    // Fills the other three roles from one main colour (null if it is not a six-digit hex).
    buildFromPrimary: buildFromPrimary,
    // Exposed so the Settings page can preview a colour while it is being picked.
    preview: function (next) { var t = tokens(next, isDark()); Object.keys(t).forEach(function (k) { root.style.setProperty(k, t[k]); }); },
    // Colour maths, used by the checks in test/ so they test the same code the page uses.
    _math: { contrast: contrast, hexToOklch: hexToOklch, oklchToHex: oklchToHex, readable: readable, tokens: tokens, audit: audit, buildFromPrimary: buildFromPrimary }
  };
})();
