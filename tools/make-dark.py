#!/usr/bin/env python3
"""Builds the dark-theme stylesheet from the light one.

  python3 tools/make-dark.py public/index.html public/dark.css
  python3 tools/make-dark.py public/privacy.html public/dark-legal.css

It reads the page's <style> block and writes, for every rule that sets a colour, a matching rule that only applies
when <html data-theme="dark">. The light styles are never touched. Re-run it whenever the colours in index.html change.
"""
import re, sys, colorsys

TOKEN = re.compile(r'#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|var\(--[\w-]+\)')
FG = {'color', 'caret-color', 'text-decoration-color', 'fill', 'stroke', '-webkit-text-fill-color'}
BG = {'background', 'background-color', 'background-image'}
KEEP_ACCENT = {'#dff55a', '#bfe05a'}          # the lime highlight stays lime (its dark text must stay dark)
LIME_RING = 'rgba(223,245,90,0.55)'

LIGHT_TO_TOKEN = {
    '#d4f8e4': 'var(--green-wash)',
    '#b8f0d0': 'var(--green-line)',
    '#70d4a0': 'var(--green-line)',
    '#1b6b42': 'var(--green-soft)',
    '#0a4022': 'var(--green-mid)',
    '#309060': 'var(--green-light)',
    '#0c6633': 'var(--green-light)',
    '#557061': 'var(--green-soft)',
    '#7fd9a5': 'var(--green-bright)',
    '#bdeccf': 'var(--green-line)',
    '#e6f9ee': 'var(--green-wash)',
    '#eafbf1': 'var(--green-wash)',
    '#c8f2d8': 'var(--green-wash)',
    '#d8f3e4': 'var(--green-wash)',
    '#cdeedb': 'var(--green-wash)',
    '#eef3e2': 'var(--green-wash)',
    '#e8eee8': 'var(--green-wash)',
    '#f0fcd0': 'var(--accent-wash)',
    '#f4fbd3': 'var(--accent-wash)',
    '#b3261e': 'var(--danger)',
    '#b00020': 'var(--danger)',
    '#8f1d17': 'var(--danger-strong)',
    '#7a1d1d': 'var(--danger-strong)',
    '#c75a5a': 'var(--danger)',
    '#e0a29d': 'var(--danger-line)',
    '#fff4d6': 'var(--warn-bg)',
    '#fcf2d8': 'var(--warn-bg)',
    '#e0b84a': 'var(--warn-line)',
    '#806010': 'var(--warn)',
    '#5c4300': 'var(--warn)',
    '#3d2f00': 'var(--warn)',
    '#d8edfc': 'var(--info-bg)',
    '#206090': 'var(--info)',
    '#819187': 'var(--green-soft)',
    '#5b6b63': 'var(--green-soft)',
    '#031f0e': 'var(--green-dark)',
    '#a8e4c3': 'var(--dark-ink-3)',
    '#2c6b48': 'var(--dark-line)',
    '#0d3a24': 'var(--dark-bg-2)',
    '#adca72': 'var(--dark-lock)',
    '#9cf2bc': 'var(--bg-main)',
    'rgba(255,255,255,0.7)': 'var(--sheet)',
    'rgba(255,255,255,0.75)': 'var(--sheet)',
    'rgba(255,255,255,0.8)': 'var(--sheet)',
    'rgba(255,255,255,0.85)': 'var(--sheet)',
    'rgba(255,255,255,0.65)': 'var(--sheet)',
    'rgba(255,255,255,0.78)': 'var(--sheet)',
    'rgba(255,255,255,0.55)': 'var(--sheet)',
    'rgba(112,212,160,0.18)': 'var(--green-wash)',
    'rgba(5,46,21,0.12)': 'var(--dark-line-2)',
    'rgba(255,240,238,0.9)': 'var(--danger-bg)',
    'rgba(255,240,238,0.8)': 'var(--danger-bg)',
    '#7a9a3a': 'var(--dark-lock)',
}

DARK_TO_TOKEN = {
    '#122117': 'var(--bg-main)',
    '#d4f4e1': 'var(--dark-ink)',
    '#caf2dc': 'var(--dark-ink-2)',
    '#a8e4c3': 'var(--dark-ink-3)',
    '#1c2920': 'var(--dark-field)',
    '#15271d': 'var(--dark-bg-2)',
    '#2e523f': 'var(--dark-line)',
    '#254231': 'var(--dark-line-2)',
    '#284631': 'var(--dark-line-3)',
    '#203126': 'var(--dark-line-2)',
    '#6ecf93': 'var(--dark-accent-line)',
    '#6ecf99': 'var(--dark-focus)',
    '#6ecf9a': 'var(--dark-focus)',
    '#adca72': 'var(--dark-lock)',
    '#14803f': 'var(--dark-btn)',
    '#116d35': 'var(--dark-btn)',
    '#1fae5c': 'var(--green-bright)',
    '#e3938f': 'var(--danger)',
    '#492b29': 'var(--danger-line)',
    'rgba(20,40,28,0.78)': 'var(--sheet)',
    'rgba(20,40,28,0.8)': 'var(--sheet)',
    'rgba(20,40,28,0.75)': 'var(--sheet)',
    'rgba(20,40,28,0.7)': 'var(--sheet)',
    'rgba(20,40,28,0.55)': 'var(--sheet)',
    'rgba(46,82,63,0.55)': 'var(--sheet-line)',
}

def norm_colour(text):
    return re.sub(r'\s+', '', text.lower())

LIGHT_MAP = {norm_colour(k): v for k, v in LIGHT_TO_TOKEN.items()}
DARK_MAP = {norm_colour(k): v for k, v in DARK_TO_TOKEN.items()}

EXTRA = """
/* Dark-mode fills and outlines that the light rules set with one fixed colour. Every colour
   below is a palette token, so each theme gets its own dark version instead of Fern's green. */
html[data-theme="dark"] .btn-primary, html[data-theme="dark"] .import-btn { background: var(--dark-btn); border-color: var(--dark-btn); color: var(--on-fill); }
html[data-theme="dark"] .btn-primary:hover, html[data-theme="dark"] .import-btn:hover { background: var(--dark-btn); filter: brightness(1.12); }
html[data-theme="dark"] .lock-btn.on { background: var(--dark-btn); border-color: var(--dark-accent-line); color: var(--on-fill); }
html[data-theme="dark"] .auth-tabs button.active { background: var(--dark-btn); color: var(--on-fill); }
html[data-theme="dark"] .mc-col.now .mc-bar { background: var(--green-bright); }
html[data-theme="dark"] .toast-success { background: var(--dark-btn); }
html[data-theme="dark"] .seg[aria-pressed="true"],
html[data-theme="dark"] .map-mode button.active { color: var(--on-fill); }
html[data-theme="dark"] .toast button { background: rgba(0,0,0,0.3); }
/* The chevron is an SVG image, so it cannot take a CSS variable; a neutral light grey sits well on every dark field. */
html[data-theme="dark"] select { background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' fill='none' stroke='%23cfcfcf' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1 1.5l5 5 5-5'/%3E%3C/svg%3E"); }
html[data-theme="dark"] :focus-visible { outline-color: var(--dark-accent-line); }
html[data-theme="dark"] #pageAdd .field input,
html[data-theme="dark"] #pageAdd .field textarea,
html[data-theme="dark"] #pageAdd .field select { border-color: var(--dark-accent-line); }
html[data-theme="dark"] .field input:not(.locked),
html[data-theme="dark"] .field textarea:not(.locked),
html[data-theme="dark"] .record-filter-grid input { border-color: var(--dark-accent-line); }
html[data-theme="dark"] .field input[data-list] {
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' fill='none' stroke='%23cfcfcf' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M1 1.5l5 5 5-5'/%3E%3C/svg%3E");
  background-repeat: no-repeat;
  background-position: right 14px center;
}
/* Boxes that have no colour of their own (the sign-in form) use the palette's dark field and
   ink, not the browser's grey. :where() keeps this at the lowest priority so every specific
   rule above still wins. */
:where(html[data-theme="dark"]) :where(input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]), textarea, select) { background-color: var(--dark-field); color: var(--dark-ink); border-color: var(--dark-line); }
:where(html[data-theme="dark"]) :where(input, textarea)::placeholder { color: var(--dark-ink-3); }
""" if 'btn-primary' in open(sys.argv[1], newline='').read() else ''

def parse_color(tok):
    t = tok.strip().lower()
    if t.startswith('#'):
        h = t[1:]
        if len(h) in (3, 4): h = ''.join(c * 2 for c in h)
        r, g, b = (int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)); a = int(h[6:8], 16) / 255 if len(h) == 8 else 1.0
        return r, g, b, a
    m = re.match(r'rgba?\(([^)]*)\)', t)
    if m:
        p = [x for x in re.split(r'[,\s/]+', m.group(1).strip()) if x]
        a = float(p[3]) if len(p) > 3 else 1.0
        return int(float(p[0])) / 255, int(float(p[1])) / 255, int(float(p[2])) / 255, a
    return None

def fmt(r, g, b, a):
    R, G, B = (max(0, min(255, round(x * 255))) for x in (r, g, b))
    return f'#{R:02x}{G:02x}{B:02x}' if a >= 0.999 else f'rgba({R},{G},{B},{round(a, 2)})'

def hls(c): return colorsys.rgb_to_hls(c[0], c[1], c[2])

def map_color(role, c):
    r, g, b, a = c
    h, l, s = hls(c)
    grey = s < 0.05                      # white, grey or black: keep it neutral, never tint it green
    if role == 'bg':
        if (r, g, b) == (1, 1, 1) and a < 1:                       # a see-through white sheet
            return (*colorsys.hls_to_rgb(0, 0.07 + (l - 0.60) * 0.16, 0), a) if a >= 0.5 else c
        if l >= 0.60:
            nl = 0.07 + (l - 0.60) * 0.16
            return (*colorsys.hls_to_rgb(h, nl, 0 if grey else min(s, 0.45) * 0.65), a)
        return c
    if role == 'fg':
        if l <= 0.55:
            nl = 0.95 - l * 0.55
            return (*colorsys.hls_to_rgb(h, nl, 0 if grey else min(s, 0.6)), a)
        return c
    if role == 'bd':
        if fmt(*c) in KEEP_ACCENT: return c
        if grey and l >= 0.85: return c                            # a pale border on the dark header stays pale
        if l >= 0.55:
            nl = 0.16 + (1 - l) * 0.25
            return (*colorsys.hls_to_rgb(h, nl, 0 if grey else min(s, 0.4) * 0.7), a)
        nl = 0.62
        return (*colorsys.hls_to_rgb(h, nl, 0 if grey else min(s, 0.5)), a)
    return c

def role_of(prop):
    if prop in FG: return 'fg'
    if prop in BG: return 'bg'
    if prop == 'outline' or prop.startswith('border') or prop.startswith('outline'): return 'bd'
    if prop in ('box-shadow',): return 'sh'
    return None

def split_top(s, sep):
    out, depth, cur = [], 0, ''
    for ch in s:
        if ch == '(': depth += 1
        if ch == ')': depth -= 1
        if ch == sep and depth == 0: out.append(cur); cur = ''
        else: cur += ch
    if cur.strip(): out.append(cur)
    return out

def parse_blocks(css):
    """-> list of (media or None, selector, body). Skips @keyframes / @font-face."""
    css = re.sub(r'/\*.*?\*/', '', css, flags=re.S)
    out, i, n = [], 0, len(css)
    def read_block(i):
        depth, j = 1, i
        while depth and j < n:
            depth += css[j] == '{'; depth -= css[j] == '}'; j += 1
        return css[i:j - 1], j
    while i < n:
        k = css.find('{', i)
        if k < 0: break
        head = css[i:k].strip(); inner, j = read_block(k + 1)
        if head.startswith('@media'):
            for m2, sel, body in parse_blocks(inner): out.append((head, sel, body))
        elif head.startswith('@'):
            pass
        else:
            out.append((None, head, inner))
        i = j
    return out

def build(path):
    html = open(path, newline='').read().replace('\r\n', '\n')
    css = html[html.index('<style>') + 7: html.index('</style>')]
    blocks = parse_blocks(css)
    root = {}
    for _, sel, body in blocks:
        if sel.strip() == ':root':
            for d in split_top(body, ';'):
                if ':' in d:
                    k, v = d.split(':', 1); c = parse_color(v.strip()) if TOKEN.fullmatch(v.strip()) else None
                    if k.strip().startswith('--') and c: root[k.strip()] = c
    def resolve(tok):
        if tok.startswith('var('):
            return root.get(re.match(r'var\((--[\w-]+)', tok).group(1))
        return parse_color(tok)
    out = ['/* GENERATED by tools/make-dark.py from the colours in the page. Do not edit by hand; re-run the tool. */',
           'html[data-theme="dark"] { color-scheme: dark; }']
    for media, sel, body in blocks:
        if sel.strip().startswith(':root') or sel.strip().startswith('html'): continue
        if sel.strip() == '.logo': continue   # the cream disc holds fixed cream artwork, so it stays cream in dark mode too
        decls = []
        for d in split_top(body, ';'):
            if ':' not in d: continue
            p, v = d.split(':', 1); decls.append((p.strip().lower(), v.strip()))
        accent = dark_brand_bg = False
        for p, v in decls:
            if role_of(p) == 'bg':
                for tok in TOKEN.findall(v):
                    c = resolve(tok)
                    if c and c[3] > 0.5:
                        if fmt(*c) in KEEP_ACCENT: accent = True
                        elif hls(c)[1] < 0.35: dark_brand_bg = True
        new = []
        for p, v in decls:
            role = role_of(p)
            if not role or not TOKEN.search(v): continue
            if role == 'sh':
                nv = re.sub(r'rgba\(\s*5\s*,\s*46\s*,\s*21\s*,\s*[\d.]+\)', LIME_RING, v) if re.search(r'0 0 0 \d+px', v) else v
                if nv != v: new.append(f'{p}: {nv}')
                continue
            if accent and role in ('fg', 'bd'): continue
            changed = [False]
            def sub(m):
                tok = m.group(0)
                # The header colour is a dark bar, so it works as a background in both themes.
                # As text or an outline it would be near-black on a dark page, so swap it for
                # the dark theme's ink or accent line instead.
                if tok == 'var(--header-bg)' and role == 'fg': changed[0] = True; return 'var(--dark-ink)'
                if tok == 'var(--header-bg)' and role == 'bd': changed[0] = True; return 'var(--dark-accent-line)'
                # Any other variable already has the right value in both themes: theme.js sets
                # the dark set from the chosen palette, so leave it alone.
                if tok.startswith('var('): return tok
                key = norm_colour(tok)
                # White washes are sheets only when they are backgrounds; as text or a border on
                # the dark header they should stay white.
                if key in LIGHT_MAP and (role == 'bg' or not key.startswith('rgba(255,255,255')):
                    changed[0] = True; return LIGHT_MAP[key]
                c = resolve(tok)
                if not c: return tok
                if dark_brand_bg and role == 'bd' and hls(c)[1] < 0.55: return tok
                nc = map_color(role, c)
                if fmt(*nc) == fmt(*c): return tok
                changed[0] = True
                lit = fmt(*nc)
                return DARK_MAP.get(norm_colour(lit), lit)
            nv = TOKEN.sub(sub, v)
            if changed[0]: new.append(f'{p}: {nv}')
        if not new: continue
        sels = ',\n'.join('html[data-theme="dark"] ' + s.strip() for s in split_top(sel, ',') if s.strip())
        rule = f'{sels} {{ ' + '; '.join(new) + '; }'
        out.append(f'{media} {{\n{rule}\n}}' if media else rule)
    out.append(EXTRA)
    text = '\n'.join(out) + '\n'
    # Map any literal that merely repeats a theme token onto that token, so a custom palette
    # reaches every rule instead of leaving the original colours behind.
    for table in (LIGHT_TO_TOKEN, DARK_TO_TOKEN):
        for literal, token in table.items():
            tail = r'(?![0-9a-fA-F])' if literal.startswith('#') else r'(?![0-9.])'
            text = re.sub(re.escape(literal) + tail, token, text, flags=re.I)
    return text

if __name__ == '__main__':
    open(sys.argv[2], 'w').write(build(sys.argv[1]))
    print('wrote', sys.argv[2])
