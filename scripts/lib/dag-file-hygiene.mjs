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
import path from 'node:path';

const MAX_FIRST_PARTY_LOC = 500;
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

function inspectBufferHygiene(filePath, absRoot, { checkLoc }) {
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
    if (newlineCount >= MAX_FIRST_PARTY_LOC || splitLineCount >= MAX_FIRST_PARTY_LOC) {
      locViolation = `${rel} (newlines=${newlineCount}, splitLines=${splitLineCount} >= ${MAX_FIRST_PARTY_LOC})`;
    }
  }

  return { rel, hasCrlf, hasBom, locViolation, newlineCount, splitLineCount };
}

export function inspectRepositoryFileHygiene(rootDir) {
  const absRoot = path.resolve(rootDir);
  const firstPartyFiles = [];

  walkCodeFiles(path.join(absRoot, 'src'), firstPartyFiles);
  walkCodeFiles(path.join(absRoot, 'scripts'), firstPartyFiles);
  walkAllFiles(path.join(absRoot, 'scripts'), firstPartyFiles, { extRegex: SHELL_EXT_RE });
  walkCodeFiles(path.join(absRoot, 'public'), firstPartyFiles, { skipDirNames: new Set(['vendor']) });
  walkCodeFiles(path.join(absRoot, 'workers'), firstPartyFiles);
  walkCodeFiles(path.join(absRoot, 'tests'), firstPartyFiles);

  const uniqueFirstParty = [...new Set(firstPartyFiles)]
    .filter((f) => !isExcludedFromLocGate(path.relative(absRoot, f).replace(/\\/g, '/')))
    .sort();

  const crlfOnlyFiles = [];
  walkAllFiles(path.join(absRoot, 'public', 'vendor'), crlfOnlyFiles);
  walkAllFiles(path.join(absRoot, '.github'), crlfOnlyFiles, { extRegex: GITHUB_CONFIG_EXT_RE });
  walkAllFiles(path.join(absRoot, 'scripts'), crlfOnlyFiles, { extRegex: SCRIPT_CRLF_ONLY_EXT_RE });
  for (const rootFile of ['package.json', 'eslint.config.mjs']) {
    const full = path.resolve(absRoot, rootFile);
    if (fs.existsSync(full)) crlfOnlyFiles.push(full);
  }
  const uniqueCrlfOnly = [...new Set(crlfOnlyFiles)].sort();

  const locViolations = [];
  const crlfViolations = [];
  const bomViolations = [];
  const firstPartyLineCounts = {};

  for (const fp of uniqueFirstParty) {
    const res = inspectBufferHygiene(fp, absRoot, { checkLoc: true });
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
