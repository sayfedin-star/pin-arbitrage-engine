/**
 * src/modules/domains/domain-velocity-sentinel.mjs
 *
 * Layer-3 pure leaf helper (`< 120 LOC`, 0 SCCs) centralizing:
 * - Zero-DDL negative sentinel (`-1`) <-> `null` normalization for `domain_intelligence_rollup` velocity columns
 * - Independent cumulative Saves (`saves_filter`) + Daily Velocity (`velocity_filter`) normalization
 *   with transparent backward compatibility for legacy `saves_filter=vel_5|vel_20` tokens
 * - Authentic resolved-to-resolved `Ex-<Network>` monetization transition sanitization
 */

const SAVES_PRESET_MIN_MAP = Object.freeze({
  ge_500: 500,
  ge_1k: 1000,
  ge_5k: 5000,
  ge_10k: 10000,
  ge_50k: 50000,
  ge_100k: 100000,
  ge_500k: 500000
});

const VALID_SAVES_FILTERS = new Set(['all', ...Object.keys(SAVES_PRESET_MIN_MAP)]);

const VELOCITY_PRESET_MIN_MAP = Object.freeze({
  vel_5: 5,
  ge_5: 5,
  '5': 5,
  vel_20: 20,
  ge_20: 20,
  '20': 20,
  vel_50: 50,
  ge_50: 50,
  '50': 50,
  vel_100: 100,
  ge_100: 100,
  '100': 100
});

const STRICT_NON_NEG_NUM_RE = /^\d+(?:\.\d+)?$/;
const MAX_THRESHOLD_VALUE = 1_000_000_000_000;

function makeBadRequestError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'BAD_REQUEST';
  return err;
}

function parseStrictNonNegNumber(raw, fieldName, { strict = true } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'boolean' || typeof raw === 'object') {
    if (strict) throw makeBadRequestError(`Invalid ${fieldName}: non-negative number required.`);
    return null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  if (!STRICT_NON_NEG_NUM_RE.test(str)) {
    if (strict) throw makeBadRequestError(`Invalid ${fieldName}: must be a non-negative number.`);
    return null;
  }
  const num = Number(str);
  if (!Number.isFinite(num) || num < 0 || num > MAX_THRESHOLD_VALUE) {
    if (strict) throw makeBadRequestError(`Invalid ${fieldName}: out-of-range numeric threshold.`);
    return null;
  }
  return num;
}

const VELOCITY_FILTER_ALIAS_MAP = Object.freeze({
  all: 'all',
  vel_5: 'vel_5',
  ge_5: 'vel_5',
  '5': 'vel_5',
  vel_20: 'vel_20',
  ge_20: 'vel_20',
  '20': 'vel_20',
  vel_50: 'vel_50',
  ge_50: 'vel_50',
  '50': 'vel_50',
  vel_100: 'vel_100',
  ge_100: 'vel_100',
  '100': 'vel_100'
});

const LEGACY_SAVES_VELOCITY_TOKENS = Object.freeze({
  vel_5: 'vel_5',
  vel_20: 'vel_20',
  vel_50: 'vel_50',
  vel_100: 'vel_100'
});

const NON_RESOLVED_AD_STATUSES = new Set([
  '',
  'unchecked',
  'pending',
  'failed',
  'protected',
  'organic_unlinked',
  'unmonetized',
  'affiliate_only',
  'unknown',
  'none',
  'error'
]);

function isResolvedAdNetwork(rawNetwork) {
  const clean = String(rawNetwork || '').trim().toLowerCase();
  return Boolean(clean && !NON_RESOLVED_AD_STATUSES.has(clean));
}

/**
 * Normalizes a persisted rollup or live domain velocity value:
 * - Any `null`, `undefined`, `''`, `NaN`, or negative sentinel (`< 0`, e.g. `-1`) -> `null`
 * - Measured `0` or positive finite number -> numeric value
 */
export function normalizeRollupVelocity(rawValue) {
  if (rawValue === null || rawValue === undefined || rawValue === '' || typeof rawValue === 'boolean') {
    return null;
  }
  const n = Number(rawValue);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Normalizes independent cumulative `savesFilter` and `velocityFilter` tokens.
 * Legacy tokens (`vel_5`, `vel_20`) passed via `savesFilter` normalize transparently to
 * `savesFilter = 'all'` + matching `velocityFilter`, UNLESS an explicit non-`'all'`
 * `velocityFilter` overrides it.
 */
export function normalizeSavesAndVelocityFilters(rawSavesFilter = 'all', rawVelocityFilter = 'all') {
  const cleanRawSaves = String(rawSavesFilter || 'all').trim().toLowerCase();
  const cleanRawVel = String(rawVelocityFilter || 'all').trim().toLowerCase();
  const explicitVelocity = VELOCITY_FILTER_ALIAS_MAP[cleanRawVel] || 'all';

  if (Object.hasOwn(LEGACY_SAVES_VELOCITY_TOKENS, cleanRawSaves)) {
    return {
      savesFilter: 'all',
      velocityFilter: explicitVelocity !== 'all' ? explicitVelocity : LEGACY_SAVES_VELOCITY_TOKENS[cleanRawSaves]
    };
  }

  return {
    savesFilter: VALID_SAVES_FILTERS.has(cleanRawSaves) ? cleanRawSaves : 'all',
    velocityFilter: explicitVelocity
  };
}

/**
 * Resolves free-form numeric `minSaves` / `minVelocity` thresholds alongside legacy
 * `saves_filter` / `velocity_filter` preset tokens. When `strict: true` (HTTP routes),
 * rejects negative or malformed non-numeric values with HTTP 400 (`err.status = 400`).
 */
export function parseNumericThresholdFilters({
  minSaves = null,
  minVelocity = null,
  savesFilter = 'all',
  velocityFilter = 'all',
  strict = true
} = {}) {
  const explicitSaves = parseStrictNonNegNumber(minSaves, 'min_saves', { strict });
  const explicitVel = parseStrictNonNegNumber(minVelocity, 'min_velocity', { strict });

  let legacySavesMin = null;
  let legacyVelFromSaves = null;
  let normSavesFilter = 'all';
  if (savesFilter !== null && savesFilter !== undefined && savesFilter !== '') {
    const cleanSaves = String(savesFilter).trim().toLowerCase();
    if (cleanSaves && cleanSaves !== 'all') {
      if (Object.hasOwn(SAVES_PRESET_MIN_MAP, cleanSaves)) {
        legacySavesMin = SAVES_PRESET_MIN_MAP[cleanSaves];
        normSavesFilter = cleanSaves;
      } else if (Object.hasOwn(LEGACY_SAVES_VELOCITY_TOKENS, cleanSaves)) {
        legacyVelFromSaves = VELOCITY_PRESET_MIN_MAP[LEGACY_SAVES_VELOCITY_TOKENS[cleanSaves]];
      } else {
        legacySavesMin = parseStrictNonNegNumber(cleanSaves, 'saves_filter', { strict });
      }
    }
  }

  let legacyVelMin = null;
  let normVelocityFilter = 'all';
  if (velocityFilter !== null && velocityFilter !== undefined && velocityFilter !== '') {
    const cleanVel = String(velocityFilter).trim().toLowerCase();
    if (cleanVel && cleanVel !== 'all') {
      if (Object.hasOwn(VELOCITY_PRESET_MIN_MAP, cleanVel)) {
        legacyVelMin = VELOCITY_PRESET_MIN_MAP[cleanVel];
        normVelocityFilter = VELOCITY_FILTER_ALIAS_MAP[cleanVel] || 'all';
      } else {
        legacyVelMin = parseStrictNonNegNumber(cleanVel, 'velocity_filter', { strict });
      }
    }
  }

  const resolvedMinSaves = explicitSaves !== null ? explicitSaves : legacySavesMin;
  const resolvedMinVelocity = explicitVel !== null
    ? explicitVel
    : (legacyVelMin !== null ? legacyVelMin : legacyVelFromSaves);

  return {
    minSaves: resolvedMinSaves,
    minVelocity: resolvedMinVelocity,
    savesFilter: explicitSaves !== null ? 'all' : normSavesFilter,
    velocityFilter: explicitVel !== null
      ? 'all'
      : (normVelocityFilter !== 'all' ? normVelocityFilter : (legacyVelFromSaves !== null ? LEGACY_SAVES_VELOCITY_TOKENS[String(savesFilter || '').trim().toLowerCase()] || 'all' : 'all'))
  };
}

/**
 * Enforces authentic `Ex-<Network>` transition semantics:
 * returns `{ previous_ad_network, ad_switched_at }` ONLY when BOTH current and previous
 * networks are distinct resolved ad networks; otherwise nullifies both fields cleanly.
 */
export function sanitizeAuthenticAdSwitch(currentNetwork, previousNetwork, switchedAt = null) {
  const cur = String(currentNetwork || '').trim().toLowerCase();
  const prev = String(previousNetwork || '').trim().toLowerCase();
  if (!isResolvedAdNetwork(cur) || !isResolvedAdNetwork(prev) || cur === prev) {
    return { previous_ad_network: null, ad_switched_at: null };
  }
  return {
    previous_ad_network: prev,
    ad_switched_at: switchedAt || null
  };
}
