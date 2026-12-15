/**
 * src/core/pinterest/pin-metrics.mjs
 *
 * Leaf module for Pinterest Pin URL sanitization, domain normalization,
 * profile username extraction, metric ceiling constants (10M+ sentinel), and numeric parsing.
 */

import { CANONICAL_FINGERPRINT } from './client.mjs';
import { toSafePrimitiveString } from '../../domain/normalizers.mjs';
import { normalizeCleanDomain } from '../../domain/pin-intelligence-domain.mjs';

const safeNum = (v) => (typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN));

export const PIDGETS_ZERO_COOKIE_HEADERS = {
  'User-Agent': CANONICAL_FINGERPRINT.USER_AGENT,
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9'
};

const RESERVED_PINTEREST_PROFILE_SLUGS = new Set([
  'pin', 'pins', 'ideas', 'search', 'today', 'explore', 'business',
  'about', 'settings', 'login', 'logout', 'signup', 'resource', '_', 'categories'
]);

export function extractUsernameFromProfileUrl(profileUrl, explicitUsername = '') {
  const cleanExplicit = toSafePrimitiveString(explicitUsername).replace(/^@+/, '').trim().toLowerCase();
  if (cleanExplicit && !RESERVED_PINTEREST_PROFILE_SLUGS.has(cleanExplicit)) {
    return cleanExplicit;
  }
  const rawUrl = toSafePrimitiveString(profileUrl).trim();
  if (!rawUrl) return '';
  try {
    const pathname = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
      ? new URL(rawUrl).pathname
      : rawUrl;
    const firstSeg = pathname.split('/').filter(Boolean)[0] || '';
    const cleanSeg = firstSeg.replace(/^@+/, '').trim().toLowerCase();
    if (cleanSeg && /^[a-z0-9_.-]{2,64}$/i.test(cleanSeg) && !RESERVED_PINTEREST_PROFILE_SLUGS.has(cleanSeg)) {
      return cleanSeg;
    }
  } catch (_) {}
  return '';
}

export const PINTEREST_CLAMP_VALUE = 10000000; // 10 Million exact public clamp
const MAX_METRIC_CAP = PINTEREST_CLAMP_VALUE;
export const PINTEREST_CEILING_VALUE = 10000001; // 10M+ unauthenticated ceiling sentinel

/**
 * Returns true ONLY for exact ten-million clamp sentinels (`10,000,000`, `10,000,001`, or `"10M+"`).
 * Strictly false for genuine sub-10M readings (`< 10,000,000`) and uncapped figures (`> 10,000,001`).
 */
export function isPinterestClampSentinel(val) {
  if (val === null || val === undefined || val === '') return false;
  if (typeof val === 'string') {
    const trimmed = val.trim().toLowerCase().replace(/,/g, '');
    if (trimmed === '10m+' || trimmed === '10.0m+' || trimmed === '10000000+' || trimmed === '10000001+') return true;
  }
  const n = safeNum(val);
  return Number.isFinite(n) && (n === PINTEREST_CLAMP_VALUE || n === PINTEREST_CEILING_VALUE);
}

/**
 * Normalizes a Pinterest reach/views metric against transient 0 drops and exact
 * `10,000,000` / `10,000,001` (`"10M+"`) public clamp sentinels using ordered
 * newest-to-oldest historical baselines.
 *
 * - Case A (incoming is exact clamp sentinel): preserves first stored uncapped `> 10,000,001`
 *   reading while BREAKING immediately on any genuine sub-10M reading (`0 < value < 10,000,000`)
 *   so an ancient pre-drop `> 10M` peak is never resurrected; falls back to `10,000,001`.
 * - Case B (incoming is genuine sub-10M `0 < incoming < 10,000,000`): updates down immediately.
 * - Case C (incoming is fresh uncapped `> 10,000,001`): persists fresh uncapped figure.
 *
 * @param {number|string|null|undefined} rawValue
 * @param {...(number|string|null|undefined)} baselines
 * @returns {number}
 */
export function normalizeCeilingMetric(rawValue, ...baselines) {
  const resolveFromBaselines = (startIdx = 0) => {
    for (let i = startIdx; i < baselines.length; i++) {
      const b = baselines[i];
      if (isPinterestClampSentinel(b)) continue;
      const prev = safeNum(b || 0);
      if (!Number.isFinite(prev) || prev <= 0) continue;
      if (prev < PINTEREST_CLAMP_VALUE) break;
      if (prev > PINTEREST_CEILING_VALUE) return prev;
    }
    return PINTEREST_CEILING_VALUE;
  };

  if (isPinterestClampSentinel(rawValue)) {
    return resolveFromBaselines(0);
  }

  const raw = safeNum(rawValue || 0);
  const validRaw = Number.isFinite(raw) ? raw : 0;
  if (validRaw > 0) return validRaw;

  for (let i = 0; i < baselines.length; i++) {
    const b = baselines[i];
    if (isPinterestClampSentinel(b)) return resolveFromBaselines(i + 1);
    const prev = safeNum(b || 0);
    if (Number.isFinite(prev) && prev > 0) return prev;
  }
  return 0;
}

/**
 * Computes a reach/views delta while suppressing false spikes/drops caused by exact
 * `10,000,000` / `10,000,001` (`"10M+"`) clamp sentinels, while preserving true signed
 * deltas for authentic sub-10M drops (Case B) and uncapped `> 10,000,001` changes (Case C).
 *
 * @param {number|string|null|undefined} currentValue
 * @param {number|string|null|undefined} baselineValue
 * @param {number|string|null|undefined} [rawValue=currentValue]
 * @returns {number}
 */
export function sanitizeCeilingDelta(currentValue, baselineValue, rawValue = currentValue) {
  if (isPinterestClampSentinel(rawValue) || isPinterestClampSentinel(currentValue) || isPinterestClampSentinel(baselineValue)) {
    return 0;
  }
  const curr = safeNum(currentValue || 0);
  const base = safeNum(baselineValue || 0);
  if (!Number.isFinite(curr) || !Number.isFinite(base) || curr <= 0 || base <= 0) return 0;
  return curr - base;
}

/**
 * Suppresses a persisted delta that sits at or originated from exact `10,000,000` / `10,000,001`
 * clamp sentinels while preserving authentic uncapped `> 10,000,001` deltas.
 *
 * @param {number|string|null|undefined} metricValue
 * @param {number|string|null|undefined} deltaValue
 * @returns {number}
 */
export function sanitizeStoredCeilingDelta(metricValue, deltaValue) {
  const metric = safeNum(metricValue || 0);
  const delta = safeNum(deltaValue || 0);
  if (!Number.isFinite(metric) || !Number.isFinite(delta)) return 0;
  if (isPinterestClampSentinel(metric) || isPinterestClampSentinel(metric - delta)) {
    return 0;
  }
  return delta;
}

/**
 * Strict 6-digit hex color validator (`#rrggbb`). Expands 3-digit `#rgb` to `#rrggbb`.
 * Rejects CSS injection payloads, named colors, `rgb()`, and 4/8-digit hex strings.
 */
export function sanitizeHexColor(rawColor, fallback = '#888888') {
  const safeFallback = (typeof fallback === 'string' && /^#[0-9a-fA-F]{6}$/.test(fallback.trim()))
    ? fallback.trim()
    : '#888888';
  if (!rawColor || typeof rawColor !== 'string') return safeFallback;
  const s = rawColor.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return safeFallback;
}

export { sanitizeDestinationUrl, sanitizeHttpUrl } from '../../domain/wire-sanitizer.mjs';

/**
 * Normalizes domains into clean root domains without www.
 * Thin preset alias delegating to canonical `normalizeCleanDomain` SSOT.
 */
export function normalizeDomain(rawDomain, rawUrl = '') {
  return normalizeCleanDomain(rawDomain, {
    fallbackUrl: rawUrl && typeof rawUrl === 'string' && !/^https?:\/\//i.test(rawUrl) ? `https://${rawUrl}` : rawUrl,
    defaultFallback: 'uploaded by user'
  });
}

/**
 * Safe string trimmer removing null bytes and control chars.
 */
export function safeString(val) {
  if (val === null || val === undefined) return '';
  let str = '';
  if (typeof val === 'string') str = val;
  else if (typeof val === 'number' || typeof val === 'boolean') str = String(val);
  else if (typeof val === 'object') {
    if (typeof val.text === 'string') str = val.text;
    else if (typeof val.title === 'string') str = val.title;
    else if (typeof val.name === 'string') str = val.name;
    else if (typeof val.description === 'string') str = val.description;
  }
  if (!str) return '';
  return str.replace(/[\u0000\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim();
}

/**
 * Robust numeric parser with 10M+ ceiling protection and NaN immunity.
 *
 * @param {any} val
 * @param {number|null} [fallback=0]
 * @param {object} [options]
 * @param {number} [options.cap=10000000]
 * @param {boolean} [options.preserveCeiling=false]
 * @returns {number|null}
 */
export function parseCleanMetric(val, fallback = 0, options = {}) {
  const { cap = MAX_METRIC_CAP, preserveCeiling = false } = options;
  if (val === null || val === undefined) return fallback;
  if (Array.isArray(val) || typeof val === 'boolean') return fallback;

  if (typeof val === 'number') {
    if (isNaN(val) || !isFinite(val)) return fallback;
    const rounded = Math.max(0, Math.round(val));
    if (preserveCeiling && (rounded === MAX_METRIC_CAP || rounded === PINTEREST_CEILING_VALUE)) {
      return PINTEREST_CEILING_VALUE;
    }
    return cap ? Math.min(cap, rounded) : rounded;
  }

  if (typeof val === 'object') {
    if (typeof val.count === 'number' || typeof val.count === 'string') return parseCleanMetric(val.count, fallback, options);
    if (typeof val.value === 'number' || typeof val.value === 'string') return parseCleanMetric(val.value, fallback, options);
    return fallback;
  }

  let s = toSafePrimitiveString(val).replace(/,/g, '').trim().toLowerCase();
  if (!s || s === 'nan' || s === 'infinity' || s === '-infinity') return fallback;

  // Handle 10M+ ceiling notation
  const hasTrailingPlus = s.endsWith('+');
  if (hasTrailingPlus) {
    s = s.slice(0, -1).trim();
  }

  if (s.endsWith('m')) {
    const num = parseFloat(s.slice(0, -1));
    if (isNaN(num) || !isFinite(num)) return fallback;
    const computed = Math.max(0, Math.round(num * 1000000));
    if (preserveCeiling && computed === MAX_METRIC_CAP) {
      return PINTEREST_CEILING_VALUE;
    }
    return cap ? Math.min(cap, computed) : computed;
  }

  if (s.endsWith('k')) {
    const num = parseFloat(s.slice(0, -1));
    if (isNaN(num) || !isFinite(num)) return fallback;
    const computed = Math.max(0, Math.round(num * 1000));
    return cap ? Math.min(cap, computed) : computed;
  }

  const num = Number(s);
  if (isNaN(num) || !isFinite(num)) return fallback;
  const rounded = Math.max(0, Math.round(num));
  if (preserveCeiling && (rounded === PINTEREST_CEILING_VALUE || rounded === MAX_METRIC_CAP)) {
    return PINTEREST_CEILING_VALUE;
  }
  return cap ? Math.min(cap, rounded) : rounded;
}
