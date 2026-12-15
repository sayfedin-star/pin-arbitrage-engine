/**
 * tests/97-track1-theme-cascade-contrast.test.mjs
 *
 * Track 1 — Global Light & Dark Theme Cascade Architecture Regression Suite:
 *   1. `<head>` inline `<style>` before vendored `tailwind.css` across all 10 SSR shells.
 *   2. Exact W3C specificity `(0,1,0)` / `(0,2,0)`, 0 `:where()`, 0 `.dark .pae-*`,
 *      explicit `color-scheme: light|dark`, and 0 shorthand `background:` across shared primitives.
 *   3. Real cascade simulation against vendored `tailwind.css` (preflight, utilities, ghost hover,
 *      colored hover overrides, active sidebar nav hover, and composite color modifiers).
 *   4. Campaigns & Keywords root `<body>` parity, Rising Pins mutually exclusive watchlist toggle,
 *      and opaque modal/popover/slide-over drawer surfaces in both themes.
 *   5. Mathematical WCAG 2.1 AA (`>= 4.5:1`) contrast verification across light & dark palette tokens.
 *
 * Zero filesystem reads (`node:fs` strictly absent).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { renderSharedDocumentHead } from '../src/ui/shared-head.mjs';
import { getVendorAsset } from '../src/ui/vendor-assets.mjs';
import { getLoginPageHtml } from '../src/ui/login/index.mjs';
import { getRadarPageHtml } from '../src/ui/radar/index.mjs';
import { getCampaignFoldersPageHtml } from '../src/ui/folders/index.mjs';
import { getKeywordsPageHtml } from '../src/ui/keywords/index.mjs';
import { getDashboardHtml } from '../src/ui/dashboard/index.mjs';
import { getDomainsPageHtml } from '../src/ui/domains/index.mjs';
import { getNewbornPageHtml } from '../src/ui/newborn/index.mjs';
import { getPinDetailPageHtml } from '../src/ui/pin-details/index.mjs';
import { getSettingsPageHtml } from '../src/ui/settings/index.mjs';
import { getWatchlistPageHtml } from '../src/ui/watchlist/index.mjs';
import { renderAppSidebar } from '../src/ui/app-sidebar.mjs';
import { renderCommandPaletteModalHtml } from '../src/ui/app-sidebar-palette-modal.mjs';
import { getFoldersModalsHtml } from '../src/ui/folders/folders-modals.mjs';
import { getKeywordsIntakeModalHtml } from '../src/ui/keywords/keywords-intake-modal.mjs';
import { getKeywordDrawersAndModalsHtml } from '../src/ui/keywords-drawers.mjs';
import { getNewbornSettingsAndModalsHtml } from '../src/ui/newborn/newborn-settings-and-modals.mjs';
import { renderCreatorVisualFeedModal } from '../src/ui/shared/creator-visual-feed-modal.mjs';

function extractStyleCss(html) {
  const m = String(html || '').match(/<style\b[^>]*>([\s\S]*?)<\/style>/i);
  assert.ok(m, 'Rendered HTML must contain an inline <style> block');
  return m[1];
}

function parseTopLevelCssRules(cssText) {
  const clean = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  for (let i = 0, len = clean.length; i < len;) {
    while (i < len && /[\s;]/.test(clean[i])) i++;
    if (i >= len) break;
    const headerStart = i;
    while (i < len && clean[i] !== '{' && clean[i] !== ';') i++;
    if (i >= len || clean[i] === ';') { i++; continue; }
    const selectorText = clean.slice(headerStart, i).trim();
    let depth = 1;
    const bodyStart = ++i;
    while (i < len && depth > 0) {
      if (clean[i] === '{') depth++;
      else if (clean[i] === '}') depth--;
      i++;
    }
    if (!selectorText.startsWith('@')) {
      rules.push({ selectorText, body: clean.slice(bodyStart, i - 1).trim() });
    }
  }
  return rules;
}

function parseDeclarations(body) {
  const decls = [];
  for (const raw of String(body || '').split(';')) {
    const idx = raw.indexOf(':');
    if (idx === -1) continue;
    const prop = raw.slice(0, idx).trim().toLowerCase();
    const value = raw.slice(idx + 1).trim();
    if (prop) decls.push({ prop, value });
  }
  return decls;
}

function splitTopLevelSelectors(selectorText) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      const s = selectorText.slice(start, i).trim();
      if (s) parts.push(s);
      start = i + 1;
    }
  }
  const tail = selectorText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function compareSpec(s1, s2) {
  return (s1[0] - s2[0]) || (s1[1] - s2[1]) || (s1[2] - s2[2]);
}

function computeSelectorSpecificity(rawSel) {
  const sel = String(rawSel || '').trim();
  let a = 0;
  let b = 0;
  let c = 0;
  let i = 0;
  const len = sel.length;
  const readIdent = () => {
    let out = '';
    while (i < len) {
      const ch = sel[i];
      if (ch === '\\' && i + 1 < len) { out += sel.slice(i, i + 2); i += 2; continue; }
      if (/[\s>+~,:.[#()]/.test(ch)) break;
      out += ch;
      i++;
    }
    return out;
  };
  const readParens = () => {
    const start = ++i;
    let depth = 1;
    while (i < len && depth > 0) {
      if (sel[i] === '\\') { i += 2; continue; }
      if (sel[i] === '(') depth++;
      else if (sel[i] === ')') depth--;
      i++;
    }
    return sel.slice(start, i - 1);
  };
  while (i < len) {
    const ch = sel[i];
    if (/[\s>+~|*]/.test(ch)) { i++; continue; }
    if (ch === '#') { i++; readIdent(); a++; continue; }
    if (ch === '.') { i++; readIdent(); b++; continue; }
    if (ch === '[') {
      i++;
      while (i < len && sel[i] !== ']') i += sel[i] === '\\' ? 2 : 1;
      i++;
      b++;
      continue;
    }
    if (ch === ':') {
      const isPseudoEl = sel[i + 1] === ':';
      i += isPseudoEl ? 2 : 1;
      const name = readIdent().toLowerCase();
      if (sel[i] === '(') {
        const inner = readParens();
        if (name === 'where') continue;
        if (name === 'is' || name === 'not' || name === 'has') {
          let best = [0, 0, 0];
          for (const sub of splitTopLevelSelectors(inner)) {
            const sp = computeSelectorSpecificity(sub);
            if (compareSpec(sp, best) > 0) best = sp;
          }
          a += best[0]; b += best[1]; c += best[2];
          continue;
        }
        b++;
        continue;
      }
      if (isPseudoEl || name === 'before' || name === 'after' || name === 'first-line' || name === 'first-letter') c++;
      else b++;
      continue;
    }
    if (readIdent()) c++;
    else i++;
  }
  return [a, b, c];
}

function selectorMatchesState(selector, { tag, classes, dark = false, hover = false }) {
  const s = selector.trim();
  if (s.includes('::') || s.includes(':focus')) return false;
  if (s === '*') return true;
  let rest = s;
  const darkSuffix = rest.match(/:is\(\.dark \*\)$/);
  if (darkSuffix) {
    if (!dark) return false;
    rest = rest.slice(0, -darkSuffix[0].length);
  }
  if (rest.startsWith('.dark ')) {
    if (!dark) return false;
    rest = rest.slice(6).trim();
  }
  if (/[\s>+~]/.test(rest)) return false;
  if (rest.endsWith(':hover')) {
    if (!hover) return false;
    rest = rest.slice(0, -6);
  }
  const whereIdx = rest.indexOf(':where(');
  if (whereIdx !== -1) return rest.slice(0, whereIdx) === tag && tag === 'input' && classes.includes('__type_button__');
  if (/(?<!\\):/.test(rest)) return false;
  if (rest.startsWith('.')) return classes.includes(rest.slice(1).replace(/\\(.)/g, '$1'));
  return rest.toLowerCase() === tag.toLowerCase();
}

function resolveCascadeProperty(entries, propName, state) {
  const wanted = propName.toLowerCase();
  let winner = null;
  for (const entry of entries) {
    if (!selectorMatchesState(entry.selector, state)) continue;
    for (const d of entry.decls) {
      if (d.prop !== wanted) continue;
      if (!winner || compareSpec(entry.specificity, winner.specificity) > 0 || (compareSpec(entry.specificity, winner.specificity) === 0 && entry.order >= winner.order)) {
        winner = { value: d.value, selector: entry.selector, specificity: entry.specificity, order: entry.order };
      }
    }
  }
  return winner;
}

function parseColor(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('#')) {
    let h = s.slice(1);
    if (h.length === 3) h = h.split('').map((x) => x + x).join('');
    return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: 1 };
  }
  const m = s.match(/^rgb\(\s*(\d+)\s+(\d+)\s+(\d+)\s*(?:\/\s*([0-9.]+%?))?\s*\)$/);
  assert.ok(m, `Unsupported color syntax in palette test: ${raw}`);
  const a = m[4] === undefined ? 1 : (m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]));
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
}

function compositeOver(fg, bg) {
  const a = fg.a;
  return { r: Math.round(fg.r * a + bg.r * (1 - a)), g: Math.round(fg.g * a + bg.g * (1 - a)), b: Math.round(fg.b * a + bg.b * (1 - a)), a: 1 };
}

function contrastRatio(fgRaw, bgRaw, underBgRaw = null) {
  const rawBg = parseColor(bgRaw);
  const bg = rawBg.a < 1 ? compositeOver(rawBg, parseColor(underBgRaw)) : rawBg;
  const rawFg = parseColor(fgRaw);
  const fg = rawFg.a < 1 ? compositeOver(rawFg, bg) : rawFg;
  const lum = (rgb) => {
    const lin = (v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
  };
  const l1 = lum(fg);
  const l2 = lum(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractThemeVars(rules, targetSelector) {
  const vars = {};
  let colorScheme = null;
  for (const r of rules) {
    if (r.selectorText.trim() !== targetSelector) continue;
    for (const d of parseDeclarations(r.body)) {
      if (d.prop.startsWith('--')) vars[d.prop] = d.value;
      if (d.prop === 'color-scheme') colorScheme = d.value;
    }
  }
  return { vars, colorScheme };
}

describe('97. Track 1 — Global Light & Dark Theme Cascade Architecture, Specificity & WCAG AA Contrast', () => {
  it('1. emits the inline theme-token & composite <style> block BEFORE vendored tailwind.css across all 10 SSR shells (including /login)', () => {
    const pages = [
      ['shared-head', renderSharedDocumentHead({ title: 'Cascade Check' })],
      ['login', getLoginPageHtml()],
      ['radar', getRadarPageHtml()],
      ['folders', getCampaignFoldersPageHtml()],
      ['keywords', getKeywordsPageHtml()],
      ['dashboard', getDashboardHtml()],
      ['domains', getDomainsPageHtml()],
      ['newborn', getNewbornPageHtml()],
      ['pin-details', getPinDetailPageHtml('1098245059167667976')],
      ['settings', getSettingsPageHtml()],
      ['watchlist', getWatchlistPageHtml()]
    ];
    for (const [name, html] of pages) {
      const headHtml = html.includes('</head>') ? html.slice(0, html.indexOf('</head>')) : html;
      const styleIdx = headHtml.indexOf('<style>');
      const styleCloseIdx = headHtml.indexOf('</style>');
      const twLink = headHtml.match(/<link\b[^>]*rel="stylesheet"[^>]*tailwind\.css[^>]*>/i);
      assert.ok(styleIdx !== -1 && styleCloseIdx > styleIdx, `${name} must emit inline <style> in <head>`);
      assert.ok(twLink, `${name} must emit vendored tailwind.css <link> in <head>`);
      assert.ok(styleCloseIdx < twLink.index, `${name} must emit <style> BEFORE tailwind.css <link>`);
    }
  });

  it('2. removes all :where() wrappers, enforces (0,1,0)/(0,2,0) specificity, scopes light/dark via custom properties, declares native color-scheme, and bans shorthand background:', () => {
    const styleCss = extractStyleCss(renderSharedDocumentHead({ title: 'Specificity Audit' }));
    assert.equal(styleCss.includes(':where('), false, 'PAE_COMPOSITE_CSS must contain zero :where() wrappers');

    const rules = parseTopLevelCssRules(styleCss);
    const rootTheme = extractThemeVars(rules, ':root');
    const darkTheme = extractThemeVars(rules, '.dark');
    assert.equal(rootTheme.colorScheme, 'light', ':root must declare explicit color-scheme: light');
    assert.equal(darkTheme.colorScheme, 'dark', '.dark must declare explicit color-scheme: dark');
    assert.ok(Object.keys(rootTheme.vars).length >= 14, ':root must define all palette custom properties');
    assert.deepEqual(Object.keys(darkTheme.vars).sort(), Object.keys(rootTheme.vars).sort());

    for (const r of rules) {
      for (const d of parseDeclarations(r.body)) {
        assert.notEqual(d.prop, 'background', `Shorthand background: is forbidden in shared <style> ("${r.selectorText}")`);
      }
    }

    const paeRules = rules.filter((r) => /\.pae-/.test(r.selectorText));
    assert.equal(paeRules.length, 20, 'PAE_COMPOSITE_CSS must contain exactly 20 shared composite primitive rules');

    let bgColorDecls = 0;
    for (const r of paeRules) {
      assert.equal(/\.dark\s+\.pae-/.test(r.selectorText), false, `Two-class dark composite rule forbidden ("${r.selectorText}")`);
      if (parseDeclarations(r.body).some((d) => d.prop === 'background-color')) bgColorDecls++;
      for (const sel of splitTopLevelSelectors(r.selectorText)) {
        const expected = (sel.includes(':hover') || sel.includes(':focus-visible')) ? [0, 2, 0] : [0, 1, 0];
        assert.deepEqual(computeSelectorSpecificity(sel), expected, `Selector "${sel}" specificity must be (${expected.join(',')})`);
      }
    }
    assert.equal(bgColorDecls, 13, 'All 13 composite primitive backgrounds must declare explicit background-color:');
  });

  it('3. resolves the exact cascade hierarchy against real vendored tailwind.css (preflight, utilities, ghost hover, colored hover, and active sidebar hover)', () => {
    const sharedCss = extractStyleCss(renderSharedDocumentHead({ title: 'Cascade Sim' }));
    const tailwindCss = getVendorAsset('tailwind.css').buf.toString('utf8');
    const entries = [];
    let order = 0;
    for (const cssSource of [sharedCss, tailwindCss]) {
      for (const rule of parseTopLevelCssRules(cssSource)) {
        const decls = parseDeclarations(rule.body);
        if (!decls.length) continue;
        for (const sel of splitTopLevelSelectors(rule.selectorText)) {
          entries.push({ selector: sel, specificity: computeSelectorSpecificity(sel), decls, order: order++ });
        }
      }
    }

    // 3a. Base primitives (0,1,0) beat Tailwind preflight button/input resets (0,0,1)
    assert.equal(resolveCascadeProperty(entries, 'background-color', { tag: 'button', classes: ['pae-btn-pri'] })?.value, 'var(--p-p)');
    assert.equal(resolveCascadeProperty(entries, 'background-color', { tag: 'button', classes: ['pae-btn'] })?.value, 'var(--p-s)');
    assert.equal(resolveCascadeProperty(entries, 'background-color', { tag: 'input', classes: ['pae-input'] })?.value, 'var(--p-ib)');

    // 3b & 3c. Explicit light utilities (0,1,0 later order) & dark utilities (0,2,0 higher specificity) override base primitives
    const lightUtil = resolveCascadeProperty(entries, 'background-color', { tag: 'input', classes: ['pae-input', 'bg-slate-50', 'dark:bg-slate-950'], dark: false });
    assert.equal(lightUtil?.selector, '.bg-slate-50');
    assert.deepEqual(lightUtil?.specificity, [0, 1, 0]);
    const darkUtil = resolveCascadeProperty(entries, 'background-color', { tag: 'input', classes: ['pae-input', 'bg-slate-50', 'dark:bg-slate-950'], dark: true });
    assert.equal(darkUtil?.selector, '.dark\\:bg-slate-950:is(.dark *)');
    assert.deepEqual(darkUtil?.specificity, [0, 2, 0]);

    // 3d. Transparent ghost icon buttons rest transparent (0,1,0 later order) & regain hover surface (0,2,0 > 0,1,0)
    const ghostClasses = ['pae-icon-btn', 'border-transparent', 'bg-transparent'];
    for (const dark of [false, true]) {
      assert.equal(resolveCascadeProperty(entries, 'background-color', { tag: 'button', classes: ghostClasses, dark, hover: false })?.value, 'transparent');
      const hoverRes = resolveCascadeProperty(entries, 'background-color', { tag: 'button', classes: ghostClasses, dark, hover: true });
      assert.equal(hoverRes?.selector, '.pae-icon-btn:hover');
      assert.equal(hoverRes?.value, 'var(--p-h)');
    }

    // 3e. Explicit colored hover utilities win cleanly in light (0,2,0 later order) and dark (0,3,0 higher specificity)
    const coloredClasses = ['pae-icon-btn', 'bg-transparent', 'hover:bg-rose-50', 'dark:hover:bg-rose-950/60'];
    const lightColored = resolveCascadeProperty(entries, 'background-color', { tag: 'button', classes: coloredClasses, dark: false, hover: true });
    assert.equal(lightColored?.selector, '.hover\\:bg-rose-50:hover');
    assert.deepEqual(lightColored?.specificity, [0, 2, 0]);
    const darkColored = resolveCascadeProperty(entries, 'background-color', { tag: 'button', classes: coloredClasses, dark: true, hover: true });
    assert.equal(darkColored?.selector, '.dark\\:hover\\:bg-rose-950\\/60:hover:is(.dark *)');
    assert.deepEqual(darkColored?.specificity, [0, 3, 0]);

    // 3f. Active sidebar nav link retains crisp hover contrast in both light and dark modes
    const sidebarHtml = renderAppSidebar({ activeNav: 'radar' });
    const activeLinkTag = sidebarHtml.match(/<a\b[^>]*data-nav-key="radar"[^>]*>/i)?.[0] || '';
    const activeNavClasses = (activeLinkTag.match(/(?<![:\w-])class="([^"]+)"/)?.[1] || '').trim().split(/\s+/);
    assert.equal(resolveCascadeProperty(entries, 'background-color', { tag: 'a', classes: activeNavClasses, dark: false, hover: true })?.selector, '.hover\\:bg-slate-800:hover');
    assert.equal(resolveCascadeProperty(entries, 'color', { tag: 'a', classes: activeNavClasses, dark: false, hover: true })?.selector, '.hover\\:text-white:hover');
    assert.equal(resolveCascadeProperty(entries, 'background-color', { tag: 'a', classes: activeNavClasses, dark: true, hover: true })?.selector, '.dark\\:hover\\:bg-white:hover:is(.dark *)');
    assert.equal(resolveCascadeProperty(entries, 'color', { tag: 'a', classes: activeNavClasses, dark: true, hover: true })?.selector, '.dark\\:hover\\:text-slate-900:hover:is(.dark *)');

    // 3g. Composite color modifiers (.pae-text, .pae-muted) override base color at rest while :hover still wins
    assert.equal(resolveCascadeProperty(entries, 'color', { tag: 'div', classes: ['pae-badge', 'pae-text'] })?.value, 'var(--p-t)');
    assert.equal(resolveCascadeProperty(entries, 'color', { tag: 'button', classes: ['pae-btn', 'pae-muted'], hover: false })?.value, 'var(--p-m)');
    assert.equal(resolveCascadeProperty(entries, 'color', { tag: 'button', classes: ['pae-btn', 'pae-muted'], hover: true })?.value, 'var(--p-t)');
  });

  it('4. enforces all 10 studios root <body> canvas parity, Rising Pins mutually exclusive watchlist toggle, and opaque overlay surfaces', () => {
    const allTenStudios = [
      ['dashboard', getDashboardHtml()],
      ['domains', getDomainsPageHtml()],
      ['folders', getCampaignFoldersPageHtml()],
      ['keywords', getKeywordsPageHtml()],
      ['login', getLoginPageHtml()],
      ['newborn', getNewbornPageHtml()],
      ['pin-details', getPinDetailPageHtml('1098245059167667976')],
      ['radar', getRadarPageHtml()],
      ['settings', getSettingsPageHtml()],
      ['watchlist', getWatchlistPageHtml()]
    ];
    for (const [label, html] of allTenStudios) {
      const bodyTag = html.match(/<body\b[^>]*>/i)?.[0] || '';
      const bodyCls = new Set((bodyTag.match(/(?<![:\w-])class="([^"]+)"/i)?.[1] || '').trim().split(/\s+/));
      assert.equal(bodyCls.has('pae-surface'), false, `${label} <body> must NOT carry pae-surface`);
      assert.equal(bodyCls.has('bg-slate-50'), true, `${label} <body> must declare "bg-slate-50"`);
      assert.equal(bodyCls.has('dark:bg-slate-950'), true, `${label} <body> must declare "dark:bg-slate-950"`);
      const hasThemeText = bodyCls.has('pae-text') || (bodyCls.has('text-slate-900') && bodyCls.has('dark:text-slate-100'));
      assert.equal(hasThemeText, true, `${label} <body> must declare theme foreground text (text-slate-900 + dark:text-slate-100 or pae-text)`);
    }

    const wlBtnTag = getRadarPageHtml().match(/<button\b[^>]*@click="toggleWatchlist\('pin',[^"]*"[^>]*>/i)?.[0] || '';
    assert.ok(wlBtnTag, 'Rising Pins studio must render pin watchlist toggle button');
    const staticCls = wlBtnTag.match(/(?<![:\w-])class="([^"]+)"/)?.[1] || '';
    const boundCls = wlBtnTag.match(/:class="([^"]+)"/)?.[1] || '';
    assert.equal(/\bpae-btn\b/.test(staticCls), false, 'Rising Pins watchlist toggle must not carry static pae-btn');
    assert.equal(/bg-slate-900|dark:bg-slate-100/.test(boundCls), false, 'Rising Pins watchlist toggle must not stack conflicting bg utilities');
    assert.match(boundCls, /isWatched\('pin',\s*p\.pin_id\)\s*\?\s*'pae-btn-pri'\s*:\s*'pae-btn'/);
    assert.match(wlBtnTag, /:aria-pressed="isWatched\('pin',\s*p\.pin_id\)\s*\?\s*'true'\s*:\s*'false'"/);

    for (const [label, frag, pattern] of [
      ['app-sidebar workspace popover', renderAppSidebar({ activeNav: 'radar' }), /class="[^"]*\bpae-surface\b[^"]*z-50/],
      ['command palette dialog', renderCommandPaletteModalHtml(), /class="[^"]*\bpae-card\b[^"]*"[^>]*role="dialog"/],
      ['folders modals', getFoldersModalsHtml(), /class="[^"]*\bpae-card\b[^"]*"[^>]*role="dialog"/],
      ['keywords intake modal', getKeywordsIntakeModalHtml(), /class="[^"]*\bkw-s\b[^"]*"[^>]*role="dialog"/],
      ['keywords dossier drawer & lens', getKeywordDrawersAndModalsHtml(), /class="[^"]*\bkw-s\b[^"]*"[^>]*role="dialog"/],
      ['newborn slide-over & modals', getNewbornSettingsAndModalsHtml(), /<aside[^>]*class="[^"]*\bpae-surface\b[^"]*"/],
      ['creator visual feed modal', renderCreatorVisualFeedModal(), /class="[^"]*\bpae-card\b[^"]*"[^>]*role="dialog"/]
    ]) {
      assert.match(frag, pattern, `${label} must render an opaque surface container`);
    }
  });

  it('5. verifies WCAG 2.1 AA (>= 4.5:1) mathematical contrast across light & dark palette tokens and studio canvases', () => {
    const rules = parseTopLevelCssRules(extractStyleCss(renderSharedDocumentHead({ title: 'Contrast Audit' })));
    const { vars: light } = extractThemeVars(rules, ':root');
    const { vars: dark } = extractThemeVars(rules, '.dark');

    assert.equal(parseColor(light['--p-s']).a, 1);
    assert.equal(parseColor(dark['--p-s']).a, 1);
    assert.equal(parseColor(light['--p-ib']).a, 1);
    assert.equal(parseColor(dark['--p-ib']).a, 1);

    const pairs = [
      ['light --p-t on --p-s', light['--p-t'], light['--p-s'], null],
      ['light --p-t on --p-w', light['--p-t'], light['--p-w'], null],
      ['light --p-t on --p-h', light['--p-t'], light['--p-h'], null],
      ['light --p-t on --p-nh', light['--p-t'], light['--p-nh'], null],
      ['light --p-t on --p-ib', light['--p-t'], light['--p-ib'], null],
      ['light --p-t2 on --p-s', light['--p-t2'], light['--p-s'], null],
      ['light --p-t2 on --p-h', light['--p-t2'], light['--p-h'], null],
      ['light --p-t3 on --p-s', light['--p-t3'], light['--p-s'], null],
      ['light --p-m on --p-s', light['--p-m'], light['--p-s'], null],
      ['light --p-m on --p-w', light['--p-m'], light['--p-w'], null],
      ['light --p-pf on --p-p', light['--p-pf'], light['--p-p'], null],
      ['light --p-pf on --p-ph', light['--p-pf'], light['--p-ph'], null],
      ['light canvas #0f172a on #f8fafc', '#0f172a', '#f8fafc', null],
      ['dark --p-t on --p-s', dark['--p-t'], dark['--p-s'], null],
      ['dark --p-t on --p-w over --p-s', dark['--p-t'], dark['--p-w'], dark['--p-s']],
      ['dark --p-t on --p-h', dark['--p-t'], dark['--p-h'], null],
      ['dark --p-t on --p-nh over --p-s', dark['--p-t'], dark['--p-nh'], dark['--p-s']],
      ['dark --p-t on --p-ib', dark['--p-t'], dark['--p-ib'], null],
      ['dark --p-t2 on --p-s', dark['--p-t2'], dark['--p-s'], null],
      ['dark --p-t2 on --p-h', dark['--p-t2'], dark['--p-h'], null],
      ['dark --p-t3 on --p-s', dark['--p-t3'], dark['--p-s'], null],
      ['dark --p-m on --p-s', dark['--p-m'], dark['--p-s'], null],
      ['dark --p-m on --p-w over --p-s', dark['--p-m'], dark['--p-w'], dark['--p-s']],
      ['dark --p-m on --p-h', dark['--p-m'], dark['--p-h'], null],
      ['dark --p-pf on --p-p', dark['--p-pf'], dark['--p-p'], null],
      ['dark --p-pf on --p-ph', dark['--p-pf'], dark['--p-ph'], null],
      ['dark canvas #f1f5f9 on #020617', '#f1f5f9', '#020617', null]
    ];
    for (const [label, fg, bg, under] of pairs) {
      const ratio = contrastRatio(fg, bg, under);
      assert.ok(ratio >= 4.5, `WCAG AA failure for ${label}: ${ratio.toFixed(2)}:1 < 4.5:1`);
    }
  });
});
