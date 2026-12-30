/**
 * scripts/lib/workflow-hygiene-wake-shield.mjs
 *
 * Iron Gate G4 runtime hygiene lock for `workers/wake-shield/wrangler.toml` &
 * `workers/wake-shield/src/*.mjs` (`<= 130 NL`, 0 third-party deps, 0 dead runtime exports):
 * enforces `compatibility_date >= "2026-12-22"`, `compatibility_flags` containing
 * `"fetch_redirect_error"`, and `[triggers] crons` containing `"17 1 * * *"`.
 */

import fs from 'node:fs';
import path from 'node:path';

const MIN_WAKE_SHIELD_COMPAT_DATE = '2026-12-22';
const REQUIRED_COMPAT_FLAG = 'fetch_redirect_error';
const REQUIRED_CRON = '17 1 * * *';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REDIRECT_ERROR_USAGE_RE = /\bredirect\s*:\s*['"]error['"]/;

function isValidCalendarDate(val) {
  if (!ISO_DATE_RE.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function stripTomlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') { if (ch === '\\') i++; else if (ch === '"') quote = null; }
    else if (quote === "'") { if (ch === "'") quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function parseTomlStringScalar(raw) {
  const s = String(raw || '').trim();
  return (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")))
    ? s.slice(1, -1).trim()
    : null;
}

function parseTomlStringArray(raw) {
  const [start, end] = [raw.indexOf('['), raw.lastIndexOf(']')];
  if (start === -1 || end <= start) return null;
  const inner = raw.slice(start + 1, end);
  const out = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '"' && ch !== "'") continue;
    let val = '';
    i++;
    while (i < inner.length && inner[i] !== ch) {
      if (ch === '"' && inner[i] === '\\' && i + 1 < inner.length) i++;
      val += inner[i++];
    }
    if (i >= inner.length) return null;
    out.push(val);
  }
  return out;
}

function parseWranglerRuntimeFields(tomlText) {
  const lines = String(tomlText || '').split('\n');
  let [section, compatDate, compatFlags, crons] = ['', null, null, null];
  for (let i = 0; i < lines.length; i++) {
    const clean = stripTomlComment(lines[i]).trim();
    if (!clean) continue;
    if (clean.startsWith('[[') && clean.endsWith(']]') && !clean.includes('=')) { section = clean; continue; }
    if (clean.startsWith('[') && clean.endsWith(']') && !clean.includes('=')) { section = clean.slice(1, -1).trim(); continue; }
    const eqIdx = clean.indexOf('=');
    if (eqIdx === -1) continue;
    const key = clean.slice(0, eqIdx).trim();
    let val = clean.slice(eqIdx + 1).trim();
    if (val.startsWith('[') && !val.includes(']')) {
      while (i + 1 < lines.length && !val.includes(']')) val += ' ' + stripTomlComment(lines[++i]).trim();
    }
    if (section === '' && key === 'compatibility_date') compatDate = parseTomlStringScalar(val);
    else if (section === '' && key === 'compatibility_flags') compatFlags = parseTomlStringArray(val);
    else if (section === 'triggers' && key === 'crons') crons = parseTomlStringArray(val);
  }
  return { compatDate, compatFlags, crons };
}

function normalizeWorkerSources(absRoot, wranglerTomlText, workerSources) {
  if (workerSources !== null && workerSources !== undefined) {
    if (Array.isArray(workerSources)) return workerSources.map((code, i) => ({ name: `worker_${i}.mjs`, code: String(code || '') }));
    if (typeof workerSources === 'object') return Object.entries(workerSources).map(([name, code]) => ({ name, code: String(code || '') }));
    return [];
  }
  if (wranglerTomlText !== null) return [];
  const srcDir = path.join(absRoot, 'workers', 'wake-shield', 'src');
  if (!fs.existsSync(srcDir)) return [];
  return fs.readdirSync(srcDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => ({ name: e.name, code: fs.readFileSync(path.join(srcDir, e.name), 'utf8') }));
}

export function verifyWakeShieldRuntimeHygiene({
  rootDir = process.cwd(), wranglerTomlText = null, workerSources = null, errors = null
} = {}) {
  const absRoot = path.resolve(rootDir);
  let tomlText = wranglerTomlText;
  if (tomlText === null) {
    const tomlPath = path.join(absRoot, 'workers', 'wake-shield', 'wrangler.toml');
    if (!fs.existsSync(tomlPath)) return { ok: true, errors: [] };
    tomlText = fs.readFileSync(tomlPath, 'utf8');
  }
  const { compatDate, compatFlags, crons } = parseWranglerRuntimeFields(tomlText);
  const sources = normalizeWorkerSources(absRoot, wranglerTomlText, workerSources);
  const redirectFiles = sources.filter((s) => REDIRECT_ERROR_USAGE_RE.test(s.code)).map((s) => s.name);
  const localErrors = [];

  if (!compatDate || !isValidCalendarDate(compatDate) || compatDate < MIN_WAKE_SHIELD_COMPAT_DATE) {
    localErrors.push(`workers/wake-shield/wrangler.toml: [Gate G4] compatibility_date must be >= "${MIN_WAKE_SHIELD_COMPAT_DATE}" (got ${compatDate ? JSON.stringify(compatDate) : 'unset'}).`);
  }
  if (!Array.isArray(compatFlags) || !compatFlags.includes(REQUIRED_COMPAT_FLAG)) {
    const srcNote = redirectFiles.length > 0 ? ` (required by redirect: 'error' in ${redirectFiles.join(', ')})` : '';
    localErrors.push(`workers/wake-shield/wrangler.toml: [Gate G4] compatibility_flags must include "${REQUIRED_COMPAT_FLAG}"${srcNote}.`);
  }
  if (!Array.isArray(crons) || !crons.includes(REQUIRED_CRON)) {
    localErrors.push(`workers/wake-shield/wrangler.toml: [Gate G4] [triggers] crons must include "${REQUIRED_CRON}".`);
  }
  if (Array.isArray(errors)) errors.push(...localErrors);
  return { ok: localErrors.length === 0, errors: localErrors };
}
