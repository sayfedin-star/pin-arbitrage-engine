#!/usr/bin/env node

/**
 * scripts/build-ui-css.mjs
 *
 * Deterministic Tailwind CSS v3.4.17 builder and zero-dependency coverage verifier
 * for the vendored `public/vendor/tailwind.css` stylesheet.
 *
 * Usage:
 *   node scripts/build-ui-css.mjs --check   # Zero-dep verification (default)
 *   node scripts/build-ui-css.mjs --build   # Recompiles via one-shot `npx --yes tailwindcss@3.4.17`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TAILWIND_VERSION = '3.4.17';
const VENDOR_CSS_REL = 'public/vendor/tailwind.css';

const NON_UTILITY_CLASSES = new Set([
  'dark',
  'light',
  'group',
  'peer',
  'active',
  'open',
  'selected',
  'disabled',
  'loading',
  'hidden-fallback',
  'lucide',
  'pae-toast',
  'pae-modal',
  'table-sticky-header',
  'grid-line',
  'scrollbar-thin',
  'cluster-performance-rollup',
  'shared-annotations-hub',
  'folderCompetitorTotals'
]);

const VARIANT_PREFIX_RE = /^(?:(?:sm|md|lg|xl|2xl|dark|light|hover|focus|focus-visible|focus-within|active|visited|disabled|enabled|checked|indeterminate|default|required|valid|invalid|in-range|out-of-range|placeholder-shown|autofill|read-only|group-hover|group-focus|peer-checked|peer-focus|peer-hover|first|last|only|odd|even|first-of-type|last-of-type|empty|motion-safe|motion-reduce|contrast-more|contrast-less|print|portrait|landscape|rtl|ltr|open|placeholder|file|marker|selection|first-line|first-letter|backdrop|before|after|aria-[a-z-]+|data-\[[^\]]+\]|supports-\[[^\]]+\]|min-\[[^\]]+\]|max-\[[^\]]+\]|\[[^\]]+\]):)+/;
const CORE_UTILITY_RE = /^(?:-?(?:p|px|py|pt|pr|pb|pl|m|mx|my|mt|mr|mb|ml|w|h|min-w|max-w|min-h|max-h|size|gap|gap-x|gap-y|space-x|space-y|inset|inset-x|inset-y|top|right|bottom|left|z|order|col-span|col-start|col-end|row-span|row-start|row-end|translate-x|translate-y|scale|scale-x|scale-y|rotate|skew-x|skew-y|indent|scroll-m|scroll-p)-|(?:flex|inline-flex|grid|inline-grid|block|inline-block|inline|hidden|table|table-auto|table-fixed|table-caption|table-cell|table-column|table-column-group|table-footer-group|table-header-group|table-row-group|table-row|contents|flow-root|list-item|truncate|border|ring|outline|rounded|shadow|blur|transition|overflow|relative|absolute|fixed|sticky|static|sr-only|not-sr-only|antialiased|subpixel-antialiased|tabular-nums|uppercase|lowercase|capitalize|normal-case|underline|overline|line-through|no-underline|italic|not-italic|shrink|grow|isolation|isolate|container|visible|invisible|collapse|resize|appearance-none|border-collapse|border-separate)(?:$|-)|items-|justify-|self-|content-|place-|grid-cols-|grid-rows-|auto-cols-|auto-rows-|text-|font-|leading-|tracking-|whitespace-|break-|hyphens-|line-clamp-|bg-|from-|via-|to-|divide-|opacity-|mix-blend-|backdrop-|duration-|ease-|delay-|animate-|cursor-|select-|pointer-events-|touch-|scroll-|snap-|overscroll-|object-|aspect-|align-|fill-|stroke-|basis-|accent-|caret-|appearance-|will-change-|origin-|decoration-|underline-offset-|list-|columns-|float-|clear-|box-)/;

function walkSourceFiles(rootDir) {
  const results = [];
  const walk = (dir, skipVendor) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        if (skipVendor && entry.name === 'vendor') continue;
        walk(fullPath, skipVendor);
      } else if (/\.(?:mjs|js|html)$/.test(entry.name)) {
        results.push(fullPath);
      }
    }
  };
  walk(path.join(rootDir, 'src', 'ui'), false);
  walk(path.join(rootDir, 'public'), true);
  return results.sort();
}

export function escapeCssSelectorToken(token) {
  let out = '';
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    const code = token.charCodeAt(i);
    if (
      (code >= 48 && code <= 57 && i > 0) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      ch === '-' ||
      ch === '_'
    ) {
      out += ch;
    } else if (code >= 48 && code <= 57 && i === 0) {
      out += `\\3${ch} `;
    } else {
      out += `\\${ch}`;
    }
  }
  return out;
}

/**
 * Parses actual `.className` selector tokens at CSS selector boundaries (ignoring
 * declaration blocks, comments, and `@keyframes` bodies) so prefix tokens like `.p-2`
 * can never false-match `.p-2\.5`.
 */
export function extractCompiledClassSelectors(cssText) {
  const stripped = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = new Set();
  const stack = [];
  let i = 0;
  const len = stripped.length;
  let headerStart = 0;

  const collectFromSelectorHeader = (header) => {
    let idx = 0;
    while (idx < header.length) {
      if (header[idx] !== '.') {
        idx++;
        continue;
      }
      const prev = idx > 0 ? header[idx - 1] : '';
      if (prev >= '0' && prev <= '9') {
        idx++;
        continue;
      }
      idx++;
      let tok = '';
      while (idx < header.length) {
        const ch = header[idx];
        if (ch === '\\') {
          if (idx + 1 < header.length) {
            const next = header[idx + 1];
            if (/[0-9a-fA-F]/.test(next)) {
              let hexEnd = idx + 1;
              while (hexEnd < header.length && hexEnd - idx <= 6 && /[0-9a-fA-F]/.test(header[hexEnd])) {
                hexEnd++;
              }
              if (hexEnd < header.length && header[hexEnd] === ' ') hexEnd++;
              tok += header.slice(idx, hexEnd);
              idx = hexEnd;
              continue;
            }
            tok += `\\${next}`;
            idx += 2;
            continue;
          }
          break;
        }
        if (/[\s,{}:>+~[\].()]/.test(ch)) break;
        tok += ch;
        idx++;
      }
      if (tok) selectors.add(tok);
    }
  };

  while (i < len) {
    const ch = stripped[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len && stripped[i] !== q) {
        if (stripped[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '{') {
      const header = stripped.slice(headerStart, i).trim();
      const top = stack[stack.length - 1] || 'root';
      if (top === 'skip' || top === 'decl') {
        stack.push(top);
      } else if (header.startsWith('@keyframes') || header.startsWith('@-webkit-keyframes')) {
        stack.push('skip');
      } else if (header.startsWith('@media') || header.startsWith('@supports') || header.startsWith('@layer') || header.startsWith('@container')) {
        stack.push('at-block');
      } else if (header.startsWith('@')) {
        stack.push('decl');
      } else {
        collectFromSelectorHeader(header);
        stack.push('decl');
      }
      headerStart = i + 1;
      i++;
      continue;
    }
    if (ch === '}') {
      stack.pop();
      headerStart = i + 1;
      i++;
      continue;
    }
    if (ch === ';' && (stack.length === 0 || stack[stack.length - 1] === 'at-block')) {
      headerStart = i + 1;
    }
    i++;
  }

  return selectors;
}

function addTokensFromClassString(str, candidates) {
  for (const raw of String(str || '').split(/\s+/)) {
    const tok = raw.trim().replace(/^[,;]+|[,;]+$/g, '');
    if (!tok || tok.includes('${') || tok.includes('{{')) continue;
    if (/^[a-z0-9_:/[\]().%#!'-]+$/i.test(tok)) {
      candidates.add(tok);
    }
  }
}

function addQuotedTokensFromExpr(expr, candidates) {
  const quoteRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
  let m;
  while ((m = quoteRe.exec(expr)) !== null) {
    const lit = m[1] !== undefined ? m[1] : m[2];
    if (lit && !lit.includes('${') && !lit.startsWith('/') && !lit.startsWith('http')) {
      addTokensFromClassString(lit, candidates);
    }
  }
}

function extractUiClassCandidates(rootDir) {
  const candidates = new Set();
  const files = walkSourceFiles(rootDir);

  const staticClassAttrRe = /(?<![:\w-])class\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const boundClassAttrRe = /(?::class|x-bind:class)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const transitionAttrRe = /x-transition(?::[a-z-]+)?\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const domClassAssignRe = /\.className\s*=\s*(?:'([^']*)'|"([^"]*)")/g;
  const classListCallRe = /\.classList\.(?:add|remove|toggle)\(([^)]+)\)/g;
  const jsUtilityStringRe = /(?:return|[?:,])\s*(?:'([^'\n]+)'|"([^"\n]+)")/g;

  for (const filePath of files) {
    const txt = fs.readFileSync(filePath, 'utf8');

    for (const re of [staticClassAttrRe, transitionAttrRe]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const rawVal = m[1] !== undefined ? m[1] : m[2];
        if (!rawVal) continue;
        if (rawVal.includes('${')) {
          const withoutExpr = rawVal.replace(/\$\{[\s\S]*?\}/g, ' ');
          addTokensFromClassString(withoutExpr, candidates);
          const exprRe = /\$\{([\s\S]*?)\}/g;
          let em;
          while ((em = exprRe.exec(rawVal)) !== null) {
            addQuotedTokensFromExpr(em[1], candidates);
          }
        } else {
          addTokensFromClassString(rawVal, candidates);
        }
      }
    }

    boundClassAttrRe.lastIndex = 0;
    let bm;
    while ((bm = boundClassAttrRe.exec(txt)) !== null) {
      const expr = bm[1] !== undefined ? bm[1] : bm[2];
      if (expr) addQuotedTokensFromExpr(expr, candidates);
    }

    domClassAssignRe.lastIndex = 0;
    let dm;
    while ((dm = domClassAssignRe.exec(txt)) !== null) {
      const val = dm[1] !== undefined ? dm[1] : dm[2];
      if (val) addTokensFromClassString(val, candidates);
    }

    classListCallRe.lastIndex = 0;
    let cm;
    while ((cm = classListCallRe.exec(txt)) !== null) {
      addQuotedTokensFromExpr(cm[1], candidates);
    }

    jsUtilityStringRe.lastIndex = 0;
    let jm;
    while ((jm = jsUtilityStringRe.exec(txt)) !== null) {
      const str = jm[1] !== undefined ? jm[1] : jm[2];
      if (!str || !/\s/.test(str) || /[<>{}=;]/.test(str) || str.startsWith('http')) continue;
      const parts = str.trim().split(/\s+/);
      if (parts.length >= 2 && parts.every((p) => isLikelyTailwindUtility(p) || NON_UTILITY_CLASSES.has(p))) {
        for (const p of parts) candidates.add(p);
      }
    }
  }
  return [...candidates].sort();
}

function isLikelyTailwindUtility(token) {
  if (!token || NON_UTILITY_CLASSES.has(token)) return false;
  if (/^(?:pae-|custom-|tab-|nav-|badge-|modal-|card-|btn-|chip-|pill-|icon-|status-|metric-|sparkline|skeleton|scrollbar)/i.test(token)) {
    return false;
  }
  if (/^(?:group|peer)(?:\/[a-z0-9_-]+)?$/i.test(token)) return false;
  const withoutVariants = token.replace(VARIANT_PREFIX_RE, '');
  const hasVariant = withoutVariants !== token;
  const core = withoutVariants.replace(/^!/, '');
  if (!core) return false;
  if (NON_UTILITY_CLASSES.has(core)) return false;
  if (CORE_UTILITY_RE.test(core)) return true;
  if (hasVariant && /^\[[^:]+:[^\]]+\]$/.test(core)) return true;
  return false;
}

export function verifyVendorTailwindCoverage(rootDir = process.cwd()) {
  const absRoot = path.resolve(rootDir);
  const cssPath = path.join(absRoot, VENDOR_CSS_REL);
  if (!fs.existsSync(cssPath)) {
    return {
      ok: false,
      error: `Missing vendored Tailwind stylesheet: ${VENDOR_CSS_REL}`,
      byteLength: 0,
      checkedUtilities: 0,
      compiledSelectorsCount: 0,
      missingUtilities: []
    };
  }
  const rawBuf = fs.readFileSync(cssPath);
  const hasCR = rawBuf.includes(0x0d);
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  const cssText = rawBuf.toString('utf8');

  const hasGeist = cssText.includes('Geist');
  const hasJetBrainsMono = cssText.includes('JetBrains Mono');
  const hasDarkSelector = cssText.includes('.dark ');
  const compiledSelectors = extractCompiledClassSelectors(cssText);

  const candidates = extractUiClassCandidates(absRoot).filter(isLikelyTailwindUtility);
  const missingUtilities = [];
  for (const tok of candidates) {
    const escaped = escapeCssSelectorToken(tok);
    if (!compiledSelectors.has(escaped)) {
      missingUtilities.push(tok);
    }
  }

  const ok =
    rawBuf.length > 10_000 &&
    !hasCR &&
    !hasBom &&
    hasGeist &&
    hasJetBrainsMono &&
    hasDarkSelector &&
    missingUtilities.length === 0;

  return {
    ok,
    byteLength: rawBuf.length,
    hasCR,
    hasBom,
    hasGeist,
    hasJetBrainsMono,
    hasDarkSelector,
    checkedUtilities: candidates.length,
    compiledSelectorsCount: compiledSelectors.size,
    missingUtilities
  };
}

function buildVendorTailwindCss(rootDir = process.cwd()) {
  const absRoot = path.resolve(rootDir);
  const outPath = path.join(absRoot, VENDOR_CSS_REL);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pae-tw-build-'));
  try {
    const uiGlob = path.join(absRoot, 'src', 'ui', '**', '*.{mjs,js,html}').replace(/\\/g, '/');
    const shellRootGlob = path.join(absRoot, 'public', 'pae-shell.js').replace(/\\/g, '/');
    const shellSubGlob = path.join(absRoot, 'public', 'shell', '**', '*.js').replace(/\\/g, '/');

    const configPath = path.join(tmpDir, 'tailwind.config.cjs');
    const inputPath = path.join(tmpDir, 'input.css');

    const configSrc = [
      'module.exports = {',
      "  darkMode: 'class',",
      '  content: [',
      `    ${JSON.stringify(uiGlob)},`,
      `    ${JSON.stringify(shellRootGlob)},`,
      `    ${JSON.stringify(shellSubGlob)}`,
      '  ],',
      '  theme: {',
      '    extend: {',
      '      fontFamily: {',
      "        sans: ['Geist', 'system-ui', '-apple-system', 'sans-serif'],",
      "        mono: ['JetBrains Mono', 'monospace']",
      '      },',
      '      spacing: {',
      "        '0.2': '0.05rem',",
      "        '0.25': '0.0625rem'",
      '      },',
      '      boxShadow: {',
      "        '2xs': '0 1px rgb(0 0 0 / 0.05)',",
      "        xs: '0 1px 2px 0 rgb(0 0 0 / 0.05)'",
      '      },',
      '      backdropBlur: {',
      "        xs: '2px'",
      '      }',
      '    }',
      '  },',
      '  plugins: []',
      '};',
      ''
    ].join('\n');

    fs.writeFileSync(configPath, configSrc, 'utf8');
    fs.writeFileSync(inputPath, '@tailwind base;\n@tailwind components;\n@tailwind utilities;\n', 'utf8');

    const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    execFileSync(
      npxBin,
      ['--yes', `tailwindcss@${TAILWIND_VERSION}`, '-c', configPath, '-i', inputPath, '-o', outPath, '--minify'],
      { cwd: absRoot, stdio: 'inherit', shell: process.platform === 'win32' }
    );

    const raw = fs.readFileSync(outPath, 'utf8');
    const normalized = `${raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd()}\n`;
    fs.writeFileSync(outPath, normalized, 'utf8');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--build')) {
    buildVendorTailwindCss(process.cwd());
  }
  const report = verifyVendorTailwindCoverage(process.cwd());
  if (report.ok) {
    console.log(
      `✅ [TAILWIND CSS OK] ${VENDOR_CSS_REL} (${report.byteLength} bytes, ${report.checkedUtilities} UI utilities verified against ${report.compiledSelectorsCount} compiled selectors, 0 missing, LF-only, 0 BOM).`
    );
    process.exit(0);
  }
  console.error('❌ [TAILWIND CSS CHECK FAILED]', JSON.stringify(report, null, 2));
  process.exit(1);
}
