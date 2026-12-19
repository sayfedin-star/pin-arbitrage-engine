#!/usr/bin/env node

/**
 * scripts/build-ui-css.mjs
 *
 * Deterministic Tailwind CSS v3.4.17 + SVG icon sprite builder and zero-dependency
 * coverage verifier for `public/vendor/tailwind.css` and `public/vendor/pae-icons.svg`.
 *
 * Usage:
 *   node scripts/build-ui-css.mjs --check        # Zero-dep verification (default)
 *   node scripts/build-ui-css.mjs --build        # Recompiles Tailwind CSS + rebuilds SVG sprite
 *   node scripts/build-ui-css.mjs --build-icons  # Rebuilds SVG icon sprite only
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  escapeCssSelectorToken,
  extractCompiledClassSelectors,
  extractUiClassCandidates,
  isLikelyTailwindUtility
} from './lib/ui-css-selectors.mjs';
import {
  VENDOR_ICON_SPRITE_REL,
  buildVendorIconSprite,
  verifyVendorIconSprite
} from './lib/ui-icon-sprite.mjs';

const TAILWIND_VERSION = '3.4.17';
const VENDOR_CSS_REL = 'public/vendor/tailwind.css';

export { escapeCssSelectorToken, extractCompiledClassSelectors, verifyVendorIconSprite };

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
    buildVendorIconSprite(process.cwd());
  } else if (args.has('--build-icons')) {
    buildVendorIconSprite(process.cwd());
  }
  const cssReport = verifyVendorTailwindCoverage(process.cwd());
  const iconReport = verifyVendorIconSprite(process.cwd());
  if (cssReport.ok && iconReport.ok) {
    console.log(
      `[UI ASSETS OK] ${VENDOR_CSS_REL} (${cssReport.byteLength}B, ${cssReport.checkedUtilities} utilities) + ${VENDOR_ICON_SPRITE_REL} (${iconReport.byteLength}B, ${iconReport.symbolCount} symbols, ${iconReport.usedIconsCount} used, 0 legacy lucide, LF-only, 0 BOM).`
    );
    process.exit(0);
  }
  if (!cssReport.ok) {
    console.error('[TAILWIND CSS CHECK FAILED]', JSON.stringify(cssReport, null, 2));
  }
  if (!iconReport.ok) {
    console.error('[SVG ICON SPRITE CHECK FAILED]', JSON.stringify(iconReport, null, 2));
  }
  process.exit(1);
}
