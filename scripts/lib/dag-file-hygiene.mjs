/**
 * scripts/lib/dag-file-hygiene.mjs
 *
 * Permanent universal `< 500 LOC` (498-line ceiling: `newlines <= 498` / `splitLines <= 499`),
 * `0-CRLF` (`0x0d`), and `0-BOM` (`0xEF 0xBB 0xBF`) hygiene inspector for `scripts/check-module-dag.mjs`:
 *   - First-party `.mjs` / `.js` files across `src/**`, `scripts/**`, `public/**`
 *     (excluding `public/vendor/**`), ALL `workers/**` (including `workers/wake-shield/**`),
 *     `tests/**`, AND operational shell scripts (`scripts/*.sh` and nested `.sh` under `scripts/`):
 *     enforces strictly `< 500 LOC` under BOTH `\n` count and `split('\n').length`,
 *     `0` `\r` bytes, and `0` UTF-8 BOMs (zero code/shell LOC exemptions).
 *   - Vendored assets (`public/vendor/**`), CI workflows/actions (`.github/**`),
 *     immutable SQL migrations (`scripts/migrations/*.sql`),
 *     `package.json`, and `eslint.config.mjs`:
 *     enforces `0` `\r` bytes and `0` UTF-8 BOMs (without LOC limit).
 */

import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { parseModuleInfo } from './dag-ast-hygiene.mjs';

const MAX_FIRST_PARTY_LOC = 500;
const MAX_WAKE_SHIELD_SRC_LOC = 400;
const WAVE4_MAX_PROD_NEWLINES = 418;
const WAVE4_MAX_TEST_NEWLINES = 490;
const SHELL_EXT_RE = /\.sh$/i;
const GITHUB_CONFIG_EXT_RE = /\.(?:yml|yaml|sh|sql)$/i;
const SCRIPT_CRLF_ONLY_EXT_RE = /\.(?:yml|yaml|sql)$/i;

function walkCodeFiles(dir, results, { skipDirNames = new Set() } = {}) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || skipDirNames.has(entry.name)) {
        continue;
      }
      walkCodeFiles(fullPath, results, { skipDirNames });
    } else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) {
      results.push(path.resolve(fullPath));
    }
  }
}

function walkAllFiles(dir, results, { extRegex = null } = {}) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walkAllFiles(fullPath, results, { extRegex });
    } else if (entry.isFile() && (!extRegex || extRegex.test(entry.name))) {
      results.push(path.resolve(fullPath));
    }
  }
}

function isExcludedFromLocGate(relPosix) {
  return relPosix.startsWith('public/vendor/');
}

function inspectBufferHygiene(
  filePath,
  absRoot,
  { checkLoc, maxProdNewlines = null, maxTestNewlines = null, enforceWave4Caps = false } = {}
) {
  const rel = path.relative(absRoot, filePath).replace(/\\/g, '/');
  const rawBuf = fs.readFileSync(filePath);
  const hasCrlf = rawBuf.includes(0x0d);
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;

  let locViolation = null;
  let newlineCount = null;
  let splitLineCount = null;
  if (checkLoc) {
    const text = rawBuf.toString('utf8');
    newlineCount = 0;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) newlineCount++;
    }
    splitLineCount = text.split('\n').length;
    const isWakeShieldSrc = rel.startsWith('workers/wake-shield/src/') && rel.endsWith('.mjs');
    const isTestFile = rel.startsWith('tests/');
    const hasCustomCaps = Boolean(enforceWave4Caps || maxProdNewlines !== null || maxTestNewlines !== null);

    if (hasCustomCaps) {
      const resolvedProdCap = Number.isInteger(maxProdNewlines) && maxProdNewlines > 0
        ? maxProdNewlines
        : (enforceWave4Caps ? WAVE4_MAX_PROD_NEWLINES : MAX_FIRST_PARTY_LOC);
      const resolvedTestCap = Number.isInteger(maxTestNewlines) && maxTestNewlines > 0
        ? maxTestNewlines
        : (enforceWave4Caps ? WAVE4_MAX_TEST_NEWLINES : MAX_FIRST_PARTY_LOC);
      const cap = isWakeShieldSrc
        ? Math.min(MAX_WAKE_SHIELD_SRC_LOC - 1, resolvedProdCap)
        : (isTestFile ? resolvedTestCap : resolvedProdCap);
      if (newlineCount > cap) {
        locViolation = `${rel} (newlines=${newlineCount} > ${cap})`;
      }
    } else {
      const locLimit = isWakeShieldSrc ? MAX_WAKE_SHIELD_SRC_LOC : MAX_FIRST_PARTY_LOC;
      if (newlineCount >= locLimit || splitLineCount >= locLimit) {
        locViolation = `${rel} (newlines=${newlineCount}, splitLines=${splitLineCount} >= ${locLimit})`;
      }
    }
  }

  return { rel, hasCrlf, hasBom, locViolation, newlineCount, splitLineCount };
}

export function inspectRepositoryFileHygiene(
  rootDir,
  { maxProdNewlines = null, maxTestNewlines = null, enforceWave4Caps = false } = {}
) {
  const absRoot = path.resolve(rootDir);
  const firstPartyFiles = [];

  walkCodeFiles(path.join(absRoot, 'src'), firstPartyFiles);
  walkCodeFiles(path.join(absRoot, 'scripts'), firstPartyFiles);
  walkAllFiles(path.join(absRoot, 'scripts'), firstPartyFiles, { extRegex: SHELL_EXT_RE });
  walkCodeFiles(path.join(absRoot, 'public'), firstPartyFiles, { skipDirNames: new Set(['vendor']) });
  walkCodeFiles(path.join(absRoot, 'workers'), firstPartyFiles);
  walkCodeFiles(path.join(absRoot, '.github', 'actions'), firstPartyFiles);
  walkAllFiles(path.join(absRoot, '.github', 'actions'), firstPartyFiles, { extRegex: SHELL_EXT_RE });
  walkCodeFiles(path.join(absRoot, 'tests'), firstPartyFiles);

  const uniqueFirstParty = [...new Set(firstPartyFiles)]
    .filter((f) => !isExcludedFromLocGate(path.relative(absRoot, f).replace(/\\/g, '/')))
    .sort();
  const firstPartySet = new Set(uniqueFirstParty);

  const crlfOnlyFiles = [];
  walkAllFiles(path.join(absRoot, 'public', 'vendor'), crlfOnlyFiles);
  walkAllFiles(path.join(absRoot, '.github'), crlfOnlyFiles, { extRegex: GITHUB_CONFIG_EXT_RE });
  walkAllFiles(path.join(absRoot, 'scripts'), crlfOnlyFiles, { extRegex: SCRIPT_CRLF_ONLY_EXT_RE });
  for (const rootFile of ['package.json', 'eslint.config.mjs']) {
    const full = path.resolve(absRoot, rootFile);
    if (fs.existsSync(full)) crlfOnlyFiles.push(full);
  }
  const uniqueCrlfOnly = [...new Set(crlfOnlyFiles)].filter((f) => !firstPartySet.has(f)).sort();

  const locViolations = [];
  const crlfViolations = [];
  const bomViolations = [];
  const firstPartyLineCounts = {};

  for (const fp of uniqueFirstParty) {
    const res = inspectBufferHygiene(fp, absRoot, {
      checkLoc: true,
      maxProdNewlines,
      maxTestNewlines,
      enforceWave4Caps
    });
    firstPartyLineCounts[res.rel] = { newlines: res.newlineCount, splitLines: res.splitLineCount };
    if (res.locViolation) locViolations.push(res.locViolation);
    if (res.hasCrlf) crlfViolations.push(res.rel);
    if (res.hasBom) bomViolations.push(res.rel);
  }

  for (const vf of uniqueCrlfOnly) {
    const res = inspectBufferHygiene(vf, absRoot, { checkLoc: false });
    if (res.hasCrlf) crlfViolations.push(res.rel);
    if (res.hasBom) bomViolations.push(res.rel);
  }

  return {
    scannedHygieneFiles: uniqueFirstParty.length + uniqueCrlfOnly.length,
    scannedFirstPartyFiles: uniqueFirstParty.length,
    scannedVendorFiles: uniqueCrlfOnly.length,
    firstPartyLineCounts,
    locViolations,
    crlfViolations,
    bomViolations
  };
}

function collectAstImportSpecifiers(ast) {
  const staticSpecs = [];
  const dynamicSpecs = [];
  for (const node of (ast?.body || [])) {
    if (
      (node.type === 'ImportDeclaration' ||
        node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration') &&
      node.source?.type === 'Literal' &&
      typeof node.source.value === 'string'
    ) {
      staticSpecs.push(node.source.value);
    }
  }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'ImportExpression') {
      const lit = node.source?.type === 'Literal' && typeof node.source.value === 'string'
        ? node.source.value
        : '<non-literal>';
      dynamicSpecs.push(lit);
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) {
        for (const child of val) {
          if (child && typeof child === 'object' && child.type) walk(child);
        }
      } else if (val && typeof val === 'object' && val.type) {
        walk(val);
      }
    }
  };
  walk(ast);
  return { staticSpecs, dynamicSpecs };
}

/**
 * Computes the transitive ECMAScript module import closure rooted at `entryFilePath`
 * and reports any bare third-party package specifiers, `node_modules` escapes,
 * dynamic third-party imports, or missing relative imports.
 */
export function inspectStaticImportClosure(entryFilePath, rootDir = process.cwd(), { parsedByFile = null } = {}) {
  const absRoot = path.resolve(rootDir);
  const absEntry = path.resolve(absRoot, entryFilePath);
  const visited = new Set();
  const visitedFiles = [];
  const builtinSpecifiers = new Set();
  const bareThirdPartySpecifiers = [];
  const dynamicThirdPartySpecifiers = [];
  const missingRelativeImports = [];

  const visitFile = (fp) => {
    const resolvedFile = path.resolve(fp);
    if (visited.has(resolvedFile)) return;
    visited.add(resolvedFile);
    const rel = path.relative(absRoot, resolvedFile).replace(/\\/g, '/');
    visitedFiles.push(rel);
    const info = parsedByFile?.get(resolvedFile) || parseModuleInfo(resolvedFile);
    const { staticSpecs, dynamicSpecs } = collectAstImportSpecifiers(info.ast);
    const dir = path.dirname(resolvedFile);

    const inspectSpecifier = (spec, isDynamic) => {
      const targetList = isDynamic ? dynamicThirdPartySpecifiers : bareThirdPartySpecifiers;
      if (spec.startsWith('.')) {
        const target = path.resolve(dir, spec);
        if (/(?:^|\/)node_modules(?:\/|$)/i.test(target.replace(/\\/g, '/'))) {
          targetList.push({ from: rel, specifier: spec });
          return;
        }
        if (!fs.existsSync(target)) {
          missingRelativeImports.push(`${rel} -> ${spec}`);
          return;
        }
        visitFile(target);
        return;
      }
      if (isBuiltin(spec)) {
        builtinSpecifiers.add(spec);
        return;
      }
      targetList.push({ from: rel, specifier: spec });
    };

    for (const spec of staticSpecs) inspectSpecifier(spec, false);
    for (const spec of dynamicSpecs) inspectSpecifier(spec, true);
  };

  visitFile(absEntry);
  return {
    entry: path.relative(absRoot, absEntry).replace(/\\/g, '/'),
    visitedFiles,
    builtinSpecifiers: [...builtinSpecifiers].sort(),
    bareThirdPartySpecifiers,
    dynamicThirdPartySpecifiers,
    missingRelativeImports,
    ok:
      bareThirdPartySpecifiers.length === 0 &&
      dynamicThirdPartySpecifiers.length === 0 &&
      missingRelativeImports.length === 0
  };
}
